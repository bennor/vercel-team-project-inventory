import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Vercel } from "@vercel/sdk";

export const DEFAULT_API_BASE = "https://api.vercel.com";
export const PAGE_LIMIT = 100;
const MAX_RETRIES = 4;

export interface VercelApiContext {
  vercel: Vercel;
  apiBase: string;
  token: string;
}

export interface RawFetchResult<T> {
  status: number;
  data: T | null;
  errorText: string;
}

export function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractStatusCode(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const record = err as Record<string, unknown>;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (typeof record.status === "number") return record.status;
  if (record.rawResponse && typeof record.rawResponse === "object") {
    const raw = record.rawResponse as Record<string, unknown>;
    if (typeof raw.status === "number") return raw.status;
  }
  return null;
}

export function isSdkValidationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "ResponseValidationError" || name === "SDKValidationError";
}

export function extractErrorMessage(err: unknown): string {
  if (
    err &&
    typeof err === "object" &&
    "pretty" in err &&
    typeof (err as { pretty?: unknown }).pretty === "function"
  ) {
    return String((err as { pretty: () => string }).pretty());
  }
  const status = extractStatusCode(err);
  if (
    err &&
    typeof err === "object" &&
    "body" in err &&
    typeof (err as { body?: unknown }).body === "string"
  ) {
    try {
      const parsed = JSON.parse((err as { body: string }).body) as {
        error?: { code?: string; message?: string };
      };
      if (parsed.error?.message) {
        return `HTTP ${status ?? "?"} ${parsed.error.code ?? "error"}: ${parsed.error.message}`;
      }
    } catch {
      // Fall through to raw error message
    }
  }
  if (err instanceof Error) return err.message.replace(/\s+/g, " ").trim();
  return String(err).replace(/\s+/g, " ").trim();
}

function resolveTokenFromCli(): string | null {
  const candidates = [
    join(homedir(), "Library", "Application Support", "com.vercel.cli", "auth.json"),
    join(homedir(), ".local", "share", "com.vercel.cli", "auth.json"),
    join(homedir(), ".config", "com.vercel.cli", "auth.json"),
  ];
  const authPath = candidates.find((candidate) => existsSync(candidate));
  if (!authPath) return null;

  const readAuth = (): { token?: string; expiresAt?: number } => {
    try {
      return JSON.parse(readFileSync(authPath, "utf8")) as {
        token?: string;
        expiresAt?: number;
      };
    } catch {
      return {};
    }
  };

  let auth = readAuth();
  const nowSec = Math.floor(Date.now() / 1000);
  const needsRefresh =
    !auth.token || (typeof auth.expiresAt === "number" && auth.expiresAt <= nowSec + 60);

  if (needsRefresh) {
    try {
      log("Refreshing Vercel CLI OAuth token via `vercel whoami`...");
      execFileSync("vercel", ["whoami"], { stdio: "ignore" });
      auth = readAuth();
    } catch {
      // Fall through cleanly
    }
  }

  return auth.token?.trim() || null;
}

export function resolveToken(): string {
  const token = process.env.VERCEL_TOKEN?.trim() || resolveTokenFromCli();
  if (!token) {
    throw new Error(
      "VERCEL_TOKEN is not set and no Vercel CLI auth.json token was found. Run `vercel login` or export VERCEL_TOKEN."
    );
  }
  return token;
}

export function createVercelContext(): VercelApiContext {
  const token = resolveToken();
  const apiBase = process.env.VERCEL_API_BASE || DEFAULT_API_BASE;
  const vercel = new Vercel({ bearerToken: token, serverURL: apiBase });
  return { vercel, apiBase, token };
}

export async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const status = extractStatusCode(err);
      const retryable = status === 429 || (status !== null && status >= 500);
      if (!retryable || attempt === MAX_RETRIES) {
        throw err;
      }
      const delayMs = 600 * 2 ** attempt;
      log(`  [retry ${attempt + 1}/${MAX_RETRIES}] ${label} (HTTP ${status}), waiting ${delayMs}ms`);
      await sleep(delayMs);
    }
  }
  throw new Error(`Exhausted retries for ${label}`);
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function rawVercelFetch<T>(
  ctx: Pick<VercelApiContext, "apiBase" | "token">,
  method: "GET" | "POST" | "PATCH",
  path: string,
  options: { params?: Record<string, string | number | undefined>; body?: unknown } = {}
): Promise<RawFetchResult<T>> {
  const url = new URL(path, ctx.apiBase.endsWith("/") ? ctx.apiBase : `${ctx.apiBase}/`);
  for (const [key, value] of Object.entries(options.params ?? {})) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.token}`,
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    let parsed: T | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = null;
      }
    }

    if (response.ok) {
      return { status: response.status, data: parsed, errorText: "" };
    }

    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < MAX_RETRIES) {
      const retryAfterSec = Number(response.headers.get("retry-after"));
      const delayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : 600 * 2 ** attempt;
      await sleep(delayMs);
      continue;
    }

    return { status: response.status, data: parsed, errorText: text.slice(0, 300) };
  }

  return { status: 0, data: null, errorText: "Exhausted retries" };
}

/**
 * Runs an @vercel/sdk call first and falls back to rawVercelFetch if the SDK
 * throws a Zod response validation error (for read-only calls where strict SDK
 * response schemas can lag behind live API changes).
 */
export async function sdkOrRaw<T>(
  label: string,
  sdkCall: () => Promise<T>,
  rawFallback: () => Promise<RawFetchResult<T>>
): Promise<T> {
  try {
    return await withRetry(label, sdkCall);
  } catch (err) {
    if (!isSdkValidationError(err)) {
      throw err;
    }
    const raw = await rawFallback();
    if (raw.status >= 200 && raw.status < 300 && raw.data !== null) {
      return raw.data;
    }
    throw new Error(`${label} raw fallback failed (HTTP ${raw.status}): ${raw.errorText}`);
  }
}
