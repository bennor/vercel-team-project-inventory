#!/usr/bin/env node

/**
 * Vercel Team Project Posture — Plan & Apply
 *
 * Two modes:
 *   plan   Inspect all projects on a Vercel team, evaluate pause + Deployment
 *          Protection heuristics, and emit a human-editable YAML plan file
 *          (plus a terminal summary table).
 *   apply  Read a YAML plan file, compare it against live team state, prompt
 *          for explicit confirmation, and apply pause/unpause and Deployment
 *          Protection changes.
 *
 * Requirements:
 *   - Node.js 22.18+ / 24+ (native TypeScript execution, no build step)
 *   - pnpm install (@vercel/sdk, yaml)
 *
 * Usage:
 *   node team-project-inventory.ts plan --slug my-team --out plan.yaml
 *   node team-project-inventory.ts plan --team-id team_xxx --allow-public marketing-site --out team-plan.yaml
 *   node team-project-inventory.ts apply team-plan.yaml
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Vercel } from "@vercel/sdk";
import YAML from "yaml";

const DEFAULT_API_BASE = "https://api.vercel.com";
const PAGE_LIMIT = 100;
const MAX_RETRIES = 4;

const INTERNAL_DOMAIN_RE =
  /(^|[.-])(dev|develop|development|staging|stage|stg|test|testing|qa|uat|preview|internal|intranet|poc|sandbox|demo|local|beta|alpha|canary)([.-]|$)/i;

type CommandMode = "plan" | "apply";
type PlanPolicy = "strict" | "domain";
type PlanOutputFormat = "yaml" | "table" | "csv" | "json";
type AccessStatus = "available" | "observability_plus_required" | "skipped" | "error";
type DesiredState = "active" | "paused" | "unchanged";
type DesiredProtection = "all" | "standard" | "unchanged";

interface CliOptions {
  mode: CommandMode;
  planFile: string;
  teamId: string;
  slug: string;
  outPath: string;
  format: PlanOutputFormat;
  policy: PlanPolicy;
  allowPublic: string[];
  keepActive: string[];
  staleDays: number;
  deployDays: number;
  maxDeployments: number;
  accessDays: number;
  concurrency: number;
  skipAccess: boolean;
  skipStorage: boolean;
  skipProjectDetails: boolean;
  dryRun: boolean;
  yes: boolean;
  help: boolean;
}

interface PersonRef {
  uid: string;
  email: string;
  username: string;
  name: string;
  teamRole: string;
}

interface RoleGrant {
  uid: string;
  label: string;
  source: string;
}

interface AccessStats {
  lastAccessAt: string | null;
  requestsInWindow: number;
}

interface LastCommitInfo {
  at: string | null;
  sha: string | null;
  author: string | null;
  ref: string | null;
  message: string | null;
}

interface PlanProjectEntry {
  id: string;
  name: string;
  state: DesiredState;
  protection: DesiredProtection;
  owner_or_last_committer: string;
  creator: string;
  creator_source: "project.creator" | "audit-event" | "earliest-deployment" | "unknown";
  project_admins: string[];
  project_developers: string[];
  access_groups: string[];
  last_commit: LastCommitInfo;
  last_deployment: {
    at: string | null;
    deployer: string;
    state: string;
    target: string;
  };
  most_frequent_deployer: string;
  most_frequent_deployer_count: number;
  deployments_sampled: number;
  last_access_at: string | null;
  requests_in_window: number | null;
  has_public_url: boolean;
  has_custom_domain: boolean;
  currently_publicly_accessible: boolean;
  custom_domains: string[];
  production_aliases: string[];
  git_repo: string;
  framework: string;
  created_at: string | null;
  updated_at: string | null;
  firewall_enabled: boolean | null;
  attack_mode_enabled: boolean | null;
  bot_id_enabled: boolean | null;
  connected_storage: string[];
  current: {
    state: "active" | "paused";
    protection: string;
    sso_protection: string;
    password_protection: string;
    trusted_ips_mode: string;
    trusted_ips_count: number;
    options_allowlist_count: number;
    protection_bypass_count: number;
  };
  proposed: {
    state: DesiredState;
    protection: DesiredProtection;
    action: string;
    reason: string;
    review_notes: string[];
  };
}

interface PlanDocument {
  version: 1;
  generated_at: string;
  team: {
    id: string;
    slug: string;
    name: string;
    plan: string;
  };
  heuristics: {
    policy: PlanPolicy;
    stale_days: number;
    access_days: number;
    last_access_status: AccessStatus;
    deploy_lookback_days: number;
    max_deployments_per_project: number;
    allow_public: string[];
    keep_active: string[];
  };
  team_access: {
    owners: string[];
    implicit_members: string[];
  };
  summary: {
    total_projects: number;
    to_pause: number;
    to_unpause: number;
    to_lock_all: number;
    to_set_standard: number;
    unchanged: number;
    needs_review: number;
  };
  warnings: string[];
  projects: PlanProjectEntry[];
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

function printHelp(): void {
  console.log(`Usage:
  node team-project-inventory.ts plan [options]
  node team-project-inventory.ts apply <plan.yaml> [options]

Modes:
  plan                    Inspect team projects, evaluate pause + protection heuristics,
                          and generate a YAML plan file (plus summary table).
  apply <plan.yaml>       Read a YAML plan file, diff against live Vercel state,
                          confirm interactively, and apply changes.

Plan options:
  --team-id <id>          Vercel Team ID (or set VERCEL_TEAM_ID)
  --slug <slug>           Vercel Team slug (or set VERCEL_TEAM_SLUG)
  --out <path>            Output file path (default: ./<team-slug>-plan.yaml; use - for stdout)
  --format <fmt>          Output format: yaml | table | csv | json (default: yaml)
  --policy <mode>         Lockdown default heuristic: strict | domain (default: strict)
                            strict: all projects -> protection: all unless in --allow-public
                            domain: projects with non-internal custom domains (and staying active)
                                    -> protection: standard; everything else -> all
  --allow-public <a,b>    Comma-separated project names kept active with Standard Protection
  --keep-active <a,b>     Comma-separated project names never recommended for pause
  --stale-days <n>        Inactivity threshold in days to recommend pausing (default: 90)
  --deploy-days <n>       Lookback window in days for most frequent deployer (default: 90; 0 = all)
  --max-deployments <n>   Max deployments scanned per project (default: 200)
  --access-days <n>       Observability Plus lookback window in days (default: 30, max: 35)
  --concurrency <n>       Concurrent per-project API requests (default: 6)
  --skip-access           Skip POST /v2/observability/query last-access lookup
  --skip-storage          Skip GET /v1/storage/stores lookup
  --skip-project-details  Skip per-project /v9/projects/{id} and /domains calls (faster)

Apply options:
  --team-id <id>          Override team ID from plan file
  --dry-run               Show live diff without prompting or mutating
  --yes                   Skip interactive confirmation prompt

Environment:
  VERCEL_TOKEN            Optional if logged in via Vercel CLI (auto-reads & refreshes auth.json)
  VERCEL_TEAM_ID          Optional. Overrides default Team ID.
  VERCEL_TEAM_SLUG        Optional. Overrides team slug.
  VERCEL_API_BASE         Optional. API base URL (default: ${DEFAULT_API_BASE}).
`);
}

function parseNonNegInt(flag: string, raw: string | undefined, allowZero = false): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} requires a non-negative integer`);
  }
  const value = Number(raw);
  if (!allowZero && value < 1) {
    throw new Error(`${flag} must be >= 1`);
  }
  return value;
}

function parseCsvList(raw: string | undefined, flag: string): string[] {
  if (raw === undefined) throw new Error(`${flag} requires a comma-separated list`);
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    mode: "plan",
    planFile: "",
    teamId: process.env.VERCEL_TEAM_ID ?? "",
    slug: process.env.VERCEL_TEAM_SLUG ?? "",
    outPath: "",
    format: "yaml",
    policy: "strict",
    allowPublic: [],
    keepActive: [],
    staleDays: 90,
    deployDays: 90,
    maxDeployments: 200,
    accessDays: 30,
    concurrency: 6,
    skipAccess: false,
    skipStorage: false,
    skipProjectDetails: false,
    dryRun: false,
    yes: false,
    help: false,
  };

  let idx = 0;
  if (argv[0] === "plan" || argv[0] === "apply") {
    opts.mode = argv[0];
    idx = 1;
  } else if (argv[0] === "commit") {
    opts.mode = "apply";
    idx = 1;
  }

  for (let i = idx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-") && opts.mode === "apply" && !opts.planFile) {
      opts.planFile = arg;
      continue;
    }

    switch (arg) {
      case "--team-id": {
        const value = argv[++i];
        if (!value) throw new Error("--team-id requires a value");
        opts.teamId = value;
        opts.slug = "";
        break;
      }
      case "--slug": {
        const value = argv[++i];
        if (!value) throw new Error("--slug requires a value");
        opts.slug = value;
        opts.teamId = "";
        break;
      }
      case "--out": {
        const value = argv[++i];
        if (!value) throw new Error("--out requires a file path (or - for stdout)");
        opts.outPath = value;
        break;
      }
      case "--format": {
        const value = argv[++i];
        if (value !== "yaml" && value !== "table" && value !== "csv" && value !== "json") {
          throw new Error("--format must be one of: yaml, table, csv, json");
        }
        opts.format = value;
        break;
      }
      case "--policy": {
        const value = argv[++i];
        if (value !== "strict" && value !== "domain") {
          throw new Error("--policy must be one of: strict, domain");
        }
        opts.policy = value;
        break;
      }
      case "--allow-public":
        opts.allowPublic = parseCsvList(argv[++i], "--allow-public");
        break;
      case "--keep-active":
        opts.keepActive = parseCsvList(argv[++i], "--keep-active");
        break;
      case "--stale-days":
        opts.staleDays = parseNonNegInt("--stale-days", argv[++i]);
        break;
      case "--deploy-days":
        opts.deployDays = parseNonNegInt("--deploy-days", argv[++i], true);
        break;
      case "--max-deployments":
        opts.maxDeployments = parseNonNegInt("--max-deployments", argv[++i]);
        break;
      case "--access-days":
        opts.accessDays = Math.min(parseNonNegInt("--access-days", argv[++i]), 35);
        break;
      case "--concurrency":
        opts.concurrency = parseNonNegInt("--concurrency", argv[++i]);
        break;
      case "--skip-access":
        opts.skipAccess = true;
        break;
      case "--skip-storage":
        opts.skipStorage = true;
        break;
      case "--skip-project-details":
        opts.skipProjectDetails = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--yes":
      case "-y":
        opts.yes = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

// ---------------------------------------------------------------------------
// Utility, auth & retry helpers
// ---------------------------------------------------------------------------

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractStatusCode(err: unknown): number | null {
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

function isSdkValidationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "ResponseValidationError" || name === "SDKValidationError";
}

function extractErrorMessage(err: unknown): string {
  if (
    err &&
    typeof err === "object" &&
    "pretty" in err &&
    typeof (err as { pretty?: unknown }).pretty === "function"
  ) {
    return String((err as { pretty: () => string }).pretty());
  }
  const status = extractStatusCode(err);
  if (err && typeof err === "object" && "body" in err && typeof (err as { body?: unknown }).body === "string") {
    try {
      const parsed = JSON.parse((err as { body: string }).body) as {
        error?: { code?: string; message?: string };
      };
      if (parsed.error?.message) {
        return `HTTP ${status ?? "?"} ${parsed.error.code ?? "error"}: ${parsed.error.message}`;
      }
    } catch {
      // Fall through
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
  const authPath = candidates.find((p) => existsSync(p));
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

function resolveToken(): string {
  const token = process.env.VERCEL_TOKEN?.trim() || resolveTokenFromCli();
  if (!token) {
    throw new Error(
      "VERCEL_TOKEN is not set and no Vercel CLI auth.json token was found. Run `vercel login` or export VERCEL_TOKEN."
    );
  }
  return token;
}

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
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

async function mapWithConcurrency<T, R>(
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

  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

async function rawVercelFetch<T>(
  apiBase: string,
  token: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  options: { params?: Record<string, string | number | undefined>; body?: unknown } = {}
): Promise<{ status: number; data: T | null; errorText: string }> {
  const url = new URL(path, apiBase.endsWith("/") ? apiBase : `${apiBase}/`);
  for (const [key, value] of Object.entries(options.params ?? {})) {
    if (value !== undefined && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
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

async function sdkOrRaw<T>(
  label: string,
  sdkCall: () => Promise<T>,
  rawFallback: () => Promise<{ status: number; data: T | null; errorText: string }>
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

function toIso(ts: number | string | null | undefined): string | null {
  if (ts === null || ts === undefined) return null;
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function formatPerson(person: Partial<PersonRef> | null | undefined): string {
  if (!person) return "unknown";
  if (person.name && person.email) return `${person.name} <${person.email}>`;
  if (person.email) return person.email;
  if (person.username) return person.username;
  if (person.uid) return person.uid;
  return "unknown";
}

function normalizeSsoProtection(ssoType: string | null | undefined): string {
  switch (ssoType) {
    case "all":
      return "all";
    case "all_except_custom_domains":
      return "standard";
    case "preview":
      return "preview";
    case "prod_deployment_urls_and_all_previews":
      return "prod_urls_and_previews";
    default:
      return "unprotected";
  }
}

function desiredProtectionToSsoType(target: "all" | "standard"): "all" | "all_except_custom_domains" {
  return target === "all" ? "all" : "all_except_custom_domains";
}

function describeAction(
  currentState: "active" | "paused",
  proposedState: DesiredState,
  currentProtection: string,
  proposedProtection: DesiredProtection
): string {
  const actions: string[] = [];
  if (proposedState !== "unchanged" && proposedState !== currentState) {
    actions.push(proposedState === "paused" ? "pause" : "unpause");
  }
  if (proposedProtection !== "unchanged" && proposedProtection !== currentProtection) {
    actions.push(`protection -> ${proposedProtection}`);
  }
  return actions.length > 0 ? actions.join(" + ") : "no-op";
}

// ---------------------------------------------------------------------------
// Data collectors (SDK-first with Zod-drift fallback)
// ---------------------------------------------------------------------------

async function resolveTeam(
  vercel: Vercel,
  apiBase: string,
  token: string,
  opts: { teamId: string; slug: string },
  warnings: string[]
): Promise<{ teamId: string; teamSlug: string; teamName: string; teamPlan: string }> {
  interface RawTeam {
    id?: string;
    slug?: string;
    name?: string | null;
    billing?: { plan?: string | null } | null;
  }

  if (opts.teamId) {
    try {
      const team = await sdkOrRaw<RawTeam>(
        "teams.getTeam",
        () => vercel.teams.getTeam({ teamId: opts.teamId }) as unknown as Promise<RawTeam>,
        () =>
          rawVercelFetch<RawTeam>(apiBase, token, "GET", `/v2/teams/${encodeURIComponent(opts.teamId)}`)
      );
      return {
        teamId: team.id ?? opts.teamId,
        teamSlug: team.slug ?? opts.teamId,
        teamName: team.name ?? team.slug ?? opts.teamId,
        teamPlan: team.billing?.plan ?? "unknown",
      };
    } catch (err) {
      warnings.push(
        `Team metadata lookup via teams.getTeam failed; continuing with --team-id ${opts.teamId}: ${extractErrorMessage(err)}`
      );
      return { teamId: opts.teamId, teamSlug: opts.teamId, teamName: opts.teamId, teamPlan: "unknown" };
    }
  }

  if (opts.slug) {
    const teamsResp = await sdkOrRaw<{ teams?: RawTeam[] }>(
      "teams.getTeams",
      () => vercel.teams.getTeams({ limit: PAGE_LIMIT }) as unknown as Promise<{ teams?: RawTeam[] }>,
      () => rawVercelFetch<{ teams?: RawTeam[] }>(apiBase, token, "GET", "/v2/teams", { params: { limit: PAGE_LIMIT } })
    );
    const match = (teamsResp.teams ?? []).find(
      (t) => t.slug?.toLowerCase() === opts.slug.toLowerCase()
    );
    if (!match || !match.id) {
      throw new Error(`Team slug "${opts.slug}" not found for this token`);
    }
    return {
      teamId: match.id,
      teamSlug: match.slug ?? opts.slug,
      teamName: match.name ?? match.slug ?? opts.slug,
      teamPlan: match.billing?.plan ?? "unknown",
    };
  }

  throw new Error("Either --team-id or --slug (or VERCEL_TEAM_ID) must be provided");
}

async function fetchAllTeamMembers(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string
): Promise<Map<string, PersonRef>> {
  const byUid = new Map<string, PersonRef>();
  let until: number | undefined;
  const seen = new Set<number>();

  interface TeamMembersResp {
    members?: Array<{ uid: string; email?: string; username?: string; name?: string; role?: string }>;
    pagination?: { next?: number | null };
  }

  while (true) {
    const resp = await sdkOrRaw<TeamMembersResp>(
      "teams.getTeamMembers",
      () =>
        vercel.teams.getTeamMembers({
          teamId,
          limit: PAGE_LIMIT,
          until,
        }) as unknown as Promise<TeamMembersResp>,
      () =>
        rawVercelFetch<TeamMembersResp>(
          apiBase,
          token,
          "GET",
          `/v3/teams/${encodeURIComponent(teamId)}/members`,
          { params: { limit: PAGE_LIMIT, until } }
        )
    );
    for (const member of resp.members ?? []) {
      byUid.set(member.uid, {
        uid: member.uid,
        email: member.email ?? "",
        username: member.username ?? "",
        name: member.name ?? "",
        teamRole: member.role ?? "",
      });
    }
    const next = resp.pagination?.next ?? null;
    if (next === null || seen.has(next)) break;
    seen.add(next);
    until = next;
  }

  return byUid;
}

type SdkProjectListItem = Record<string, unknown>;

async function fetchAllProjects(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string
): Promise<SdkProjectListItem[]> {
  const byId = new Map<string, SdkProjectListItem>();
  let until: number | undefined;
  const seen = new Set<number>();

  interface ProjectsListResp {
    projects?: SdkProjectListItem[];
    pagination?: { next?: number | string | null };
  }

  while (true) {
    const resp = await sdkOrRaw<ProjectsListResp | SdkProjectListItem[]>(
      "projects.getProjects",
      () =>
        vercel.projects.getProjects({
          teamId,
          limit: String(PAGE_LIMIT),
          until,
        }) as unknown as Promise<ProjectsListResp | SdkProjectListItem[]>,
      () =>
        rawVercelFetch<ProjectsListResp>(apiBase, token, "GET", "/v10/projects", {
          params: { teamId, limit: PAGE_LIMIT, until },
        })
    );

    const list = Array.isArray(resp) ? resp : (resp.projects ?? []);
    for (const project of list) {
      if (typeof project.id === "string") {
        byId.set(project.id, project);
      }
    }

    const nextRaw = Array.isArray(resp) ? null : (resp.pagination?.next ?? null);
    const next = nextRaw === null || nextRaw === undefined ? null : Number(nextRaw);
    if (next === null || !Number.isFinite(next) || seen.has(next)) break;
    seen.add(next);
    until = next;
  }

  return [...byId.values()].sort((a, b) =>
    String(a.name ?? "").localeCompare(String(b.name ?? ""))
  );
}

interface AccessGroupGrantsByProject {
  admins: Map<string, RoleGrant[]>;
  developers: Map<string, RoleGrant[]>;
  groupSummaries: Map<string, string[]>;
}

async function fetchAccessGroupGrants(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string,
  teamMembers: Map<string, PersonRef>,
  warnings: string[]
): Promise<AccessGroupGrantsByProject> {
  const admins = new Map<string, RoleGrant[]>();
  const developers = new Map<string, RoleGrant[]>();
  const groupSummaries = new Map<string, string[]>();

  try {
    const groups: Array<{ accessGroupId: string; name: string }> = [];
    let next: string | undefined;
    const seen = new Set<string>();

    while (true) {
      const resp = await withRetry("accessGroups.listAccessGroups", () =>
        vercel.accessGroups.listAccessGroups({ teamId, limit: PAGE_LIMIT, next })
      );

      let batch: Array<{ accessGroupId?: string; id?: string; name?: string }> = [];
      let nextCursor: string | null = null;

      if ("accessGroups" in resp && Array.isArray(resp.accessGroups)) {
        batch = resp.accessGroups;
        nextCursor = "pagination" in resp ? (resp.pagination?.next ?? null) : null;
      } else {
        const raw = await rawVercelFetch<{
          accessGroups?: Array<{ accessGroupId?: string; id?: string; name?: string }>;
          pagination?: { next?: string | null };
        }>(apiBase, token, "GET", "/v1/access-groups", {
          params: { teamId, limit: PAGE_LIMIT, next },
        });
        if (raw.status >= 200 && raw.status < 300 && Array.isArray(raw.data?.accessGroups)) {
          batch = raw.data.accessGroups;
          nextCursor = raw.data.pagination?.next ?? null;
        }
      }

      for (const ag of batch) {
        const id = ag.accessGroupId ?? ag.id;
        if (id) groups.push({ accessGroupId: id, name: ag.name ?? id });
      }
      if (!nextCursor || seen.has(nextCursor)) break;
      seen.add(nextCursor);
      next = nextCursor;
    }

    for (const group of groups) {
      const agProjects: Array<{ projectId: string; role: string }> = [];
      let pNext: string | undefined;
      const pSeen = new Set<string>();
      while (true) {
        const resp = await withRetry(`listAccessGroupProjects(${group.name})`, () =>
          vercel.accessGroups.listAccessGroupProjects({
            teamId,
            idOrName: group.accessGroupId,
            limit: PAGE_LIMIT,
            next: pNext,
          })
        );
        for (const p of resp.projects ?? []) {
          agProjects.push({ projectId: p.projectId, role: p.role });
        }
        const cursor = resp.pagination?.next ?? null;
        if (!cursor || pSeen.has(cursor)) break;
        pSeen.add(cursor);
        pNext = cursor;
      }

      if (agProjects.length === 0) continue;

      const agMembers: Array<{ uid: string; label: string }> = [];
      let mNext: string | undefined;
      const mSeen = new Set<string>();
      while (true) {
        const resp = await withRetry(`listAccessGroupMembers(${group.name})`, () =>
          vercel.accessGroups.listAccessGroupMembers({
            teamId,
            idOrName: group.accessGroupId,
            limit: PAGE_LIMIT,
            next: mNext,
          })
        );
        for (const m of resp.members ?? []) {
          const fallback = teamMembers.get(m.uid);
          agMembers.push({
            uid: m.uid,
            label: formatPerson({
              uid: m.uid,
              email: m.email || fallback?.email,
              username: m.username || fallback?.username,
              name: m.name || fallback?.name,
            }),
          });
        }
        const cursor = resp.pagination?.next ?? null;
        if (!cursor || mSeen.has(cursor)) break;
        mSeen.add(cursor);
        mNext = cursor;
      }

      for (const proj of agProjects) {
        const summaryList = groupSummaries.get(proj.projectId) ?? [];
        summaryList.push(`${group.name}:${proj.role}(${agMembers.length})`);
        groupSummaries.set(proj.projectId, summaryList);

        if (proj.role === "ADMIN" || proj.role === "PROJECT_DEVELOPER") {
          const targetMap = proj.role === "ADMIN" ? admins : developers;
          const list = targetMap.get(proj.projectId) ?? [];
          for (const m of agMembers) {
            list.push({ uid: m.uid, label: m.label, source: `access-group:${group.name}` });
          }
          targetMap.set(proj.projectId, list);
        }
      }
    }
  } catch (err) {
    warnings.push(`Access groups lookup failed: ${extractErrorMessage(err)}`);
  }

  return { admins, developers, groupSummaries };
}

async function fetchProjectCreationEvents(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string,
  teamMembers: Map<string, PersonRef>,
  warnings: string[]
): Promise<Map<string, string>> {
  const byProjectIdOrName = new Map<string, string>();
  try {
    let until: string | undefined;
    const seen = new Set<string>();
    let pages = 0;

    interface EventsResp {
      events?: Array<Record<string, unknown>>;
    }

    while (pages < 10) {
      const resp = await sdkOrRaw<EventsResp>(
        "user.listUserEvents(project-created)",
        () =>
          vercel.user.listUserEvents({
            teamId,
            types: "project-created",
            withPayload: "true",
            limit: PAGE_LIMIT,
            until,
          }) as unknown as Promise<EventsResp>,
        () =>
          rawVercelFetch<EventsResp>(apiBase, token, "GET", "/v3/events", {
            params: {
              teamId,
              types: "project-created",
              withPayload: "true",
              limit: PAGE_LIMIT,
              until,
            },
          })
      );

      const events = resp.events ?? [];
      if (events.length === 0) break;

      let oldestTs: number | null = null;
      for (const event of events) {
        const payload = event.payload as Record<string, unknown> | undefined;
        const principalId =
          typeof event.principalId === "string"
            ? event.principalId
            : typeof event.userId === "string"
              ? event.userId
              : "";
        const userObj = event.user as { username?: string; email?: string; uid?: string } | undefined;
        const person = principalId ? teamMembers.get(principalId) : undefined;
        const label = formatPerson(
          person ?? {
            uid: principalId || userObj?.uid || "",
            email: userObj?.email ?? "",
            username: userObj?.username ?? "",
          }
        );

        const projObj = payload?.project as Record<string, unknown> | undefined;
        const projId =
          typeof payload?.projectId === "string"
            ? payload.projectId
            : typeof projObj?.id === "string"
              ? projObj.id
              : "";
        const projName =
          typeof payload?.projectName === "string"
            ? payload.projectName
            : typeof projObj?.name === "string"
              ? projObj.name
              : "";

        if (projId && !byProjectIdOrName.has(projId)) byProjectIdOrName.set(projId, label);
        if (projName && !byProjectIdOrName.has(projName)) byProjectIdOrName.set(projName, label);

        const created = event.createdAt;
        if (typeof created === "number" && (oldestTs === null || created < oldestTs)) {
          oldestTs = created;
        }
      }

      if (events.length < PAGE_LIMIT || oldestTs === null) break;
      const nextCursor = String(oldestTs - 1);
      if (seen.has(nextCursor)) break;
      seen.add(nextCursor);
      until = nextCursor;
      pages += 1;
    }
  } catch (err) {
    warnings.push(`Audit events (project-created) fallback skipped: ${extractErrorMessage(err)}`);
  }

  return byProjectIdOrName;
}

async function fetchStorageByProject(
  apiBase: string,
  token: string,
  teamId: string,
  warnings: string[]
): Promise<Map<string, string[]>> {
  const byProject = new Map<string, string[]>();

  interface StorageStore {
    name?: string;
    type?: string;
    status?: string;
    projectsMetadata?: Array<{ projectId?: string }>;
  }

  const res = await rawVercelFetch<{ stores?: StorageStore[] }>(
    apiBase,
    token,
    "GET",
    "/v1/storage/stores",
    { params: { teamId, limit: PAGE_LIMIT } }
  );

  if (res.status < 200 || res.status >= 300) {
    warnings.push(`Storage lookup failed (HTTP ${res.status}): ${res.errorText}`);
    return byProject;
  }

  for (const store of res.data?.stores ?? []) {
    if (store.status === "uninstalled") continue;
    const label = `${store.name ?? "unnamed"} (${store.type ?? "store"})`;
    for (const meta of store.projectsMetadata ?? []) {
      if (!meta.projectId) continue;
      const list = byProject.get(meta.projectId) ?? [];
      if (!list.includes(label)) list.push(label);
      byProject.set(meta.projectId, list);
    }
  }

  return byProject;
}

async function fetchLastAccessByProject(
  apiBase: string,
  token: string,
  teamId: string,
  accessDays: number,
  warnings: string[]
): Promise<{ status: AccessStatus; byProject: Map<string, AccessStats> }> {
  const byProject = new Map<string, AccessStats>();
  const end = new Date();
  const start = new Date(end.getTime() - accessDays * 24 * 60 * 60 * 1000);

  interface ObsResponse {
    data?: Array<Record<string, unknown>>;
    error?: { code?: string; message?: string };
  }

  const res = await rawVercelFetch<ObsResponse>(
    apiBase,
    token,
    "POST",
    "/v2/observability/query",
    {
      params: { teamId },
      body: {
        metric: "vercel.request.count",
        scope: { type: "owner", ownerId: teamId },
        groupBy: ["project_id"],
        granularity: { days: 1 },
        limit: 500,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
      },
    }
  );

  if (res.status === 402) {
    warnings.push(
      "Last access unavailable: Observability Plus is not enabled on this team (HTTP 402)."
    );
    return { status: "observability_plus_required", byProject };
  }

  if (res.status < 200 || res.status >= 300) {
    warnings.push(`Last access query failed (HTTP ${res.status}): ${res.errorText}`);
    return { status: "error", byProject };
  }

  for (const row of res.data?.data ?? []) {
    const projectId =
      typeof row.project_id === "string"
        ? row.project_id
        : typeof row.projectId === "string"
          ? row.projectId
          : "";
    if (!projectId) continue;

    let count = 0;
    for (const [key, value] of Object.entries(row)) {
      if (key === "timestamp" || key === "project_id" || key === "projectId") continue;
      if (typeof value === "number" && Number.isFinite(value)) {
        count = value;
        break;
      }
    }
    if (count <= 0) continue;

    const tsRaw = row.timestamp;
    const tsIso =
      typeof tsRaw === "string" || typeof tsRaw === "number" ? toIso(tsRaw) : null;

    const prev = byProject.get(projectId) ?? { lastAccessAt: null, requestsInWindow: 0 };
    prev.requestsInWindow += count;
    if (tsIso && (!prev.lastAccessAt || tsIso > prev.lastAccessAt)) {
      prev.lastAccessAt = tsIso;
    }
    byProject.set(projectId, prev);
  }

  return { status: "available", byProject };
}

function formatDeploymentCreator(
  creator: Record<string, unknown> | null | undefined,
  teamMembers: Map<string, PersonRef>
): string {
  if (!creator) return "unknown";
  const uid = typeof creator.uid === "string" ? creator.uid : "";
  const member = uid ? teamMembers.get(uid) : undefined;
  if (member) return formatPerson(member);

  const email = typeof creator.email === "string" ? creator.email : "";
  const username = typeof creator.username === "string" ? creator.username : "";
  const githubLogin = typeof creator.githubLogin === "string" ? creator.githubLogin : "";
  const gitlabLogin = typeof creator.gitlabLogin === "string" ? creator.gitlabLogin : "";
  const name = typeof creator.name === "string" ? creator.name : "";

  if (email) return email;
  if (username) return username;
  if (githubLogin) return `github:${githubLogin}`;
  if (gitlabLogin) return `gitlab:${gitlabLogin}`;
  if (name) return name;
  if (uid) return uid;
  return "unknown";
}

function extractLastCommit(
  dep: {
    createdAt?: number;
    created?: number;
    meta?: Record<string, unknown>;
    gitSource?: Record<string, unknown>;
  } | null
): LastCommitInfo {
  if (!dep) {
    return { at: null, sha: null, author: null, ref: null, message: null };
  }
  const m = dep.meta ?? {};
  const g = dep.gitSource ?? {};
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;

  const shaFull =
    str(m.githubCommitSha) ??
    str(m.gitlabCommitSha) ??
    str(m.bitbucketCommitSha) ??
    str(m.gitCommitSha) ??
    str(g.sha);

  const authorName =
    str(m.githubCommitAuthorName) ??
    str(m.gitlabCommitAuthorName) ??
    str(m.bitbucketCommitAuthorName) ??
    str(m.gitCommitAuthorName);
  const authorEmailOrLogin =
    str(m.gitCommitAuthorEmail) ??
    str(m.githubCommitAuthorLogin) ??
    str(m.gitlabCommitAuthorLogin);

  const author =
    authorName &&
    authorEmailOrLogin &&
    authorName.toLowerCase() !== authorEmailOrLogin.toLowerCase()
      ? `${authorName} <${authorEmailOrLogin}>`
      : authorName ?? authorEmailOrLogin ?? null;

  const ref =
    str(m.githubCommitRef) ??
    str(m.gitlabCommitRef) ??
    str(m.bitbucketCommitRef) ??
    str(m.gitCommitRef) ??
    str(g.ref);

  const rawMsg =
    str(m.githubCommitMessage) ??
    str(m.gitlabCommitMessage) ??
    str(m.bitbucketCommitMessage) ??
    str(m.gitCommitMessage);
  const message = rawMsg ? rawMsg.split(/\r?\n/, 1)[0].slice(0, 120) : null;

  return {
    at: toIso(dep.createdAt ?? dep.created),
    sha: shaFull ? shaFull.slice(0, 12) : null,
    author,
    ref,
    message,
  };
}

async function fetchProjectDeploymentsSummary(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string,
  projectId: string,
  deployDays: number,
  maxDeployments: number,
  teamMembers: Map<string, PersonRef>
): Promise<{
  lastDeploymentAt: string | null;
  lastDeploymentState: string;
  lastDeploymentTarget: string;
  lastDeployer: string;
  lastCommit: LastCommitInfo;
  mostFrequentDeployer: string;
  mostFrequentDeployerCount: number;
  deploymentsSampled: number;
  earliestSampledCreator: string | null;
}> {
  const since =
    deployDays > 0 ? Date.now() - deployDays * 24 * 60 * 60 * 1000 : undefined;

  interface DeploymentSummary {
    createdAt?: number;
    created?: number;
    state?: string;
    readyState?: string;
    target?: string | null;
    creator?: Record<string, unknown>;
    meta?: Record<string, unknown>;
    gitSource?: Record<string, unknown>;
  }

  interface DeploymentsResp {
    deployments?: DeploymentSummary[];
    pagination?: { next?: number | null };
  }

  const collected: DeploymentSummary[] = [];
  let until: number | undefined;
  const seen = new Set<number>();

  while (collected.length < maxDeployments) {
    const remaining = maxDeployments - collected.length;
    const limit = Math.min(PAGE_LIMIT, remaining);
    const resp = await sdkOrRaw<DeploymentsResp>(
      `deployments.getDeployments(${projectId})`,
      () =>
        vercel.deployments.getDeployments({
          teamId,
          projectId,
          limit,
          since,
          until,
        }) as unknown as Promise<DeploymentsResp>,
      () =>
        rawVercelFetch<DeploymentsResp>(apiBase, token, "GET", "/v7/deployments", {
          params: { teamId, projectId, limit, since, until },
        })
    );

    const batch = resp.deployments ?? [];
    if (batch.length === 0) break;
    collected.push(...batch);

    const next = resp.pagination?.next ?? null;
    if (next === null || seen.has(next)) break;
    seen.add(next);
    until = next;
  }

  if (collected.length === 0 && since !== undefined) {
    const latestResp = await sdkOrRaw<DeploymentsResp>(
      `deployments.getDeployments(${projectId}, latest)`,
      () =>
        vercel.deployments.getDeployments({ teamId, projectId, limit: 1 }) as unknown as Promise<DeploymentsResp>,
      () =>
        rawVercelFetch<DeploymentsResp>(apiBase, token, "GET", "/v7/deployments", {
          params: { teamId, projectId, limit: 1 },
        })
    );
    collected.push(...(latestResp.deployments ?? []));
  }

  if (collected.length === 0) {
    return {
      lastDeploymentAt: null,
      lastDeploymentState: "none",
      lastDeploymentTarget: "none",
      lastDeployer: "none",
      lastCommit: extractLastCommit(null),
      mostFrequentDeployer: "none",
      mostFrequentDeployerCount: 0,
      deploymentsSampled: 0,
      earliestSampledCreator: null,
    };
  }

  const latest = collected[0];
  const counts = new Map<string, number>();
  for (const dep of collected) {
    const label = formatDeploymentCreator(dep.creator, teamMembers);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  let topDeployer = "unknown";
  let topCount = 0;
  for (const [deployer, count] of counts.entries()) {
    if (count > topCount) {
      topDeployer = deployer;
      topCount = count;
    }
  }

  const earliest = collected[collected.length - 1];
  return {
    lastDeploymentAt: toIso(latest.createdAt ?? latest.created),
    lastDeploymentState: latest.state ?? latest.readyState ?? "unknown",
    lastDeploymentTarget: latest.target ?? "preview",
    lastDeployer: formatDeploymentCreator(latest.creator, teamMembers),
    lastCommit: extractLastCommit(latest),
    mostFrequentDeployer: topDeployer,
    mostFrequentDeployerCount: topCount,
    deploymentsSampled: collected.length,
    earliestSampledCreator: formatDeploymentCreator(earliest.creator, teamMembers),
  };
}

async function fetchDirectProjectMembers(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string,
  projectId: string
): Promise<{ admins: RoleGrant[]; developers: RoleGrant[] }> {
  const admins: RoleGrant[] = [];
  const developers: RoleGrant[] = [];
  let until: number | undefined;
  const seen = new Set<number>();

  interface ProjectMemberItem {
    uid: string;
    role?: string;
    computedProjectRole?: string;
    email?: string;
    username?: string;
    name?: string;
  }

  while (true) {
    const resp = await withRetry(`projectMembers.getProjectMembers(${projectId})`, () =>
      vercel.projectMembers.getProjectMembers({
        teamId,
        idOrName: projectId,
        limit: PAGE_LIMIT,
        until,
      })
    );

    let members: ProjectMemberItem[] = [];
    let next: number | null = null;

    if ("members" in resp && Array.isArray(resp.members)) {
      members = resp.members;
      next = "pagination" in resp ? (resp.pagination?.next ?? null) : null;
    } else {
      const raw = await rawVercelFetch<{
        members?: ProjectMemberItem[];
        pagination?: { next?: number | null };
      }>(apiBase, token, "GET", `/v1/projects/${encodeURIComponent(projectId)}/members`, {
        params: { teamId, limit: PAGE_LIMIT, until },
      });
      if (raw.status >= 200 && raw.status < 300 && Array.isArray(raw.data?.members)) {
        members = raw.data.members;
        next = raw.data.pagination?.next ?? null;
      }
    }

    for (const m of members) {
      const effectiveRole = m.computedProjectRole ?? m.role;
      const grant: RoleGrant = {
        uid: m.uid,
        label: formatPerson({
          uid: m.uid,
          email: m.email,
          username: m.username,
          name: m.name,
        }),
        source: "direct",
      };
      if (effectiveRole === "ADMIN") admins.push(grant);
      else if (effectiveRole === "PROJECT_DEVELOPER") developers.push(grant);
    }

    if (next === null || seen.has(next)) break;
    seen.add(next);
    until = next;
  }

  return { admins, developers };
}

function dedupeGrants(grants: RoleGrant[]): string[] {
  const byKey = new Map<string, string>();
  for (const g of grants) {
    const key = g.uid || g.label;
    if (!byKey.has(key)) byKey.set(key, g.label);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

function resolveProjectCreator(
  project: SdkProjectListItem,
  teamMembers: Map<string, PersonRef>,
  creationEvents: Map<string, string>,
  earliestDeployer: string | null
): { creator: string; creatorSource: PlanProjectEntry["creator_source"] } {
  const rawCreator = project.creator as Record<string, unknown> | undefined;
  if (rawCreator && typeof rawCreator === "object") {
    const type = rawCreator.type;
    if (type === "user") {
      const userObj = rawCreator.user as { id?: string } | undefined;
      const uid = userObj?.id ?? "";
      const member = uid ? teamMembers.get(uid) : undefined;
      return {
        creator: member ? formatPerson(member) : uid || "unknown",
        creatorSource: "project.creator",
      };
    }
    if (type === "app") {
      const app = rawCreator.app as { id?: string; clientId?: string } | undefined;
      return {
        creator: `app:${app?.clientId ?? app?.id ?? "unknown"}`,
        creatorSource: "project.creator",
      };
    }
    if (type === "integration") {
      const integ = rawCreator.integration as { integrationId?: string } | undefined;
      return {
        creator: `integration:${integ?.integrationId ?? "unknown"}`,
        creatorSource: "project.creator",
      };
    }
    if (type === "system") {
      return { creator: "system", creatorSource: "project.creator" };
    }
  }

  const projectId = String(project.id ?? "");
  const projectName = String(project.name ?? "");
  const fromEvent = creationEvents.get(projectId) ?? creationEvents.get(projectName);
  if (fromEvent) return { creator: fromEvent, creatorSource: "audit-event" };

  if (earliestDeployer && earliestDeployer !== "none" && earliestDeployer !== "unknown") {
    return { creator: earliestDeployer, creatorSource: "earliest-deployment" };
  }

  return { creator: "unknown", creatorSource: "unknown" };
}

function formatGitRepo(link: Record<string, unknown> | null | undefined): string {
  if (!link) return "";
  const type = typeof link.type === "string" ? link.type : "";
  const org =
    typeof link.org === "string"
      ? link.org
      : typeof link.owner === "string"
        ? link.owner
        : typeof link.gitNamespace === "string"
          ? link.gitNamespace
          : "";
  const repo =
    typeof link.repo === "string"
      ? link.repo
      : typeof link.slug === "string"
        ? link.slug
        : "";
  if (org && repo) return `${type ? `${type}:` : ""}${org}/${repo}`;
  if (repo) return `${type ? `${type}:` : ""}${repo}`;
  return "";
}

// ---------------------------------------------------------------------------
// Heuristics engine
// ---------------------------------------------------------------------------

function evaluateHeuristics(
  entry: Omit<PlanProjectEntry, "proposed" | "state" | "protection">,
  opts: CliOptions,
  accessStatus: AccessStatus,
  allowPublicSet: Set<string>,
  keepActiveSet: Set<string>
): PlanProjectEntry["proposed"] {
  const nameLower = entry.name.toLowerCase();
  const isAllowPublic = allowPublicSet.has(nameLower);
  const isKeepActive = isAllowPublic || keepActiveSet.has(nameLower);
  const nowMs = Date.now();
  const staleCutoffMs = nowMs - opts.staleDays * 24 * 60 * 60 * 1000;

  const lastDeployMs = entry.last_deployment.at ? Date.parse(entry.last_deployment.at) : null;
  const createdMs = entry.created_at ? Date.parse(entry.created_at) : null;
  const isStaleDeploy =
    lastDeployMs !== null
      ? lastDeployMs < staleCutoffMs
      : createdMs !== null
        ? createdMs < staleCutoffMs
        : true;

  const hasRecentTraffic =
    accessStatus === "available" ? (entry.requests_in_window ?? 0) > 0 : null;

  const nonInternalCustomDomains = entry.custom_domains.filter(
    (d) => !INTERNAL_DOMAIN_RE.test(d)
  );

  const reasons: string[] = [];
  const reviewNotes: string[] = [];

  // 1. State heuristic: paused vs active
  let proposedState: "active" | "paused" = "active";
  if (isKeepActive) {
    proposedState = "active";
    reasons.push(isAllowPublic ? "in --allow-public" : "in --keep-active");
  } else if (entry.current.state === "paused") {
    proposedState = "paused";
    reasons.push("already paused");
  } else if (hasRecentTraffic === true) {
    proposedState = "active";
    reasons.push(`active traffic (${entry.requests_in_window} reqs in ${opts.accessDays}d)`);
  } else if (isStaleDeploy && hasRecentTraffic === false) {
    proposedState = "paused";
    reasons.push(
      lastDeployMs === null
        ? `no deployments and 0 requests in ${opts.accessDays}d`
        : `last deploy >${opts.staleDays}d ago and 0 requests in ${opts.accessDays}d`
    );
  } else if (isStaleDeploy && hasRecentTraffic === null && entry.custom_domains.length === 0) {
    proposedState = "paused";
    reasons.push(
      lastDeployMs === null
        ? "no deployments and no custom domain"
        : `last deploy >${opts.staleDays}d ago and no custom domain`
    );
    reviewNotes.push("Observability Plus unavailable — verify traffic before pausing");
  } else {
    proposedState = "active";
    if (!isStaleDeploy) {
      reasons.push(`deployed within last ${opts.staleDays}d`);
    } else if (entry.custom_domains.length > 0 && hasRecentTraffic === null) {
      reasons.push("stale deploy but has custom domain and traffic unknown");
      reviewNotes.push("Observability Plus unavailable — review whether custom domain still receives traffic");
    }
  }

  // Safety review callouts when proposing to pause an active project
  if (entry.current.state === "active" && proposedState === "paused") {
    if (entry.custom_domains.length > 0) {
      reviewNotes.push(`pausing project with custom domain(s): ${entry.custom_domains.join(", ")}`);
    }
    if (entry.connected_storage.length > 0) {
      reviewNotes.push(`has connected storage: ${entry.connected_storage.join(", ")}`);
    }
  }

  // 2. Protection heuristic: all vs standard
  let proposedProtection: "all" | "standard" = "all";
  if (isAllowPublic) {
    proposedProtection = "standard";
  } else if (proposedState === "paused") {
    proposedProtection = "all";
    reasons.push("lock all deployments on paused project");
  } else if (opts.policy === "domain" && nonInternalCustomDomains.length > 0) {
    proposedProtection = "standard";
    reasons.push(`public custom domain (${nonInternalCustomDomains.join(", ")})`);
  } else {
    proposedProtection = "all";
    if (opts.policy === "strict") {
      reasons.push("strict default (not in --allow-public)");
      if (nonInternalCustomDomains.length > 0 && entry.current.protection !== "all") {
        reviewNotes.push(
          `has public-looking custom domain (${nonInternalCustomDomains.join(", ")}) — confirm whether it should be standard instead of all`
        );
      }
    } else if (entry.custom_domains.length > 0) {
      reasons.push("custom domain matches internal/non-prod pattern");
      reviewNotes.push(`verify internal domain classification: ${entry.custom_domains.join(", ")}`);
    } else {
      reasons.push("no custom production domain (.vercel.app only)");
    }
  }

  if (entry.current.protection === "unprotected" && entry.current.state === "active") {
    reviewNotes.push("currently unprotected");
  }

  const action = describeAction(
    entry.current.state,
    proposedState,
    entry.current.protection,
    proposedProtection
  );

  return {
    state: proposedState,
    protection: proposedProtection,
    action,
    reason: reasons.join("; "),
    review_notes: reviewNotes,
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function shortDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "-";
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function csvCell(value: unknown): string {
  const str =
    value === null || value === undefined
      ? ""
      : Array.isArray(value)
        ? value.join("; ")
        : String(value);
  if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function formatCommitOneLine(p: PlanProjectEntry): string {
  if (p.last_commit.sha) {
    const parts = [shortDate(p.last_commit.at), p.last_commit.sha.slice(0, 7)];
    if (p.last_commit.ref) parts.push(`(${p.last_commit.ref})`);
    if (p.last_commit.author) parts.push(`by ${p.last_commit.author}`);
    if (p.last_commit.message) parts.push(`- ${p.last_commit.message}`);
    return parts.join(" ");
  }
  if (p.last_deployment.at) {
    return `${shortDate(p.last_deployment.at)} (deploy by ${p.last_deployment.deployer}, no git commit metadata)`;
  }
  return "none";
}

function formatAccessOneLine(p: PlanProjectEntry, accessDays: number, status: AccessStatus): string {
  if (status !== "available") return `unavailable (${status})`;
  if (!p.last_access_at || !p.requests_in_window) return `none in last ${accessDays}d`;
  return `${shortDate(p.last_access_at)} (${p.requests_in_window} reqs in ${accessDays}d)`;
}

function formatPublicUrlOneLine(p: PlanProjectEntry): string {
  if (!p.has_public_url) return "none";
  const primary = p.custom_domains.length > 0 ? p.custom_domains.join(", ") : p.production_aliases[0];
  const accessNote = p.currently_publicly_accessible
    ? "PUBLIC NOW"
    : p.current.state === "paused"
      ? "paused"
      : "protected";
  return `${primary} (${accessNote})`;
}

function buildCompactDetails(p: PlanProjectEntry): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  if (p.creator && p.creator !== "unknown") {
    details.creator = `${p.creator} (${p.creator_source})`;
  }
  if (p.project_admins.length > 0) details.project_admins = p.project_admins;
  if (p.project_developers.length > 0) details.project_developers = p.project_developers;
  if (p.access_groups.length > 0) details.access_groups = p.access_groups;
  if (p.most_frequent_deployer && p.most_frequent_deployer !== "none") {
    details.most_frequent_deployer = `${p.most_frequent_deployer} (${p.most_frequent_deployer_count}/${p.deployments_sampled})`;
  }
  if (p.last_deployment.at) {
    details.last_deployment = `${shortDate(p.last_deployment.at)} ${p.last_deployment.target} (${p.last_deployment.state}) by ${p.last_deployment.deployer}`;
  }
  if (p.git_repo) details.git_repo = p.git_repo;
  if (p.framework) details.framework = p.framework;
  if (p.custom_domains.length > 0) details.custom_domains = p.custom_domains;
  if (p.production_aliases.length > 0) details.production_aliases = p.production_aliases;
  if (p.connected_storage.length > 0) details.connected_storage = p.connected_storage;
  if (p.current.password_protection !== "disabled") {
    details.password_protection = p.current.password_protection;
  }
  if (p.current.trusted_ips_mode !== "disabled") {
    details.trusted_ips = `${p.current.trusted_ips_mode} (${p.current.trusted_ips_count})`;
  }
  if (p.current.options_allowlist_count > 0) {
    details.options_allowlist_paths = p.current.options_allowlist_count;
  }
  if (p.current.protection_bypass_count > 0) {
    details.protection_bypass_tokens = p.current.protection_bypass_count;
  }
  const secFlags: string[] = [];
  if (p.firewall_enabled !== null) secFlags.push(`firewall=${p.firewall_enabled}`);
  if (p.attack_mode_enabled !== null) secFlags.push(`attack_mode=${p.attack_mode_enabled}`);
  if (p.bot_id_enabled !== null) secFlags.push(`bot_id=${p.bot_id_enabled}`);
  if (secFlags.length > 0) details.security = secFlags.join(", ");
  if (p.created_at) details.created_at = shortDate(p.created_at);
  return details;
}

function renderPlanYaml(doc: PlanDocument): string {
  const header = [
    "# Vercel Team Project Posture Plan",
    "#",
    "# How to edit this file before applying:",
    "#   For any project below, change `state` and/or `protection`:",
    "#     state:      active | paused | unchanged",
    "#     protection: all | standard | unchanged",
    "#   (Delete a project entry or set both to `unchanged` to skip it.)",
    "#",
    "# Preview live diff without mutating:",
    "#   node team-project-inventory.ts apply <this-file.yaml> --dry-run",
    "# Apply changes (asks for confirmation):",
    "#   node team-project-inventory.ts apply <this-file.yaml>",
    "",
  ].join("\n");

  const yamlDoc = new YAML.Document({
    version: doc.version,
    generated_at: doc.generated_at,
    team: doc.team,
    heuristics: doc.heuristics,
    team_access: doc.team_access,
    summary: doc.summary,
    ...(doc.warnings.length > 0 ? { warnings: doc.warnings } : {}),
    projects: [],
  });

  const projectsSeq = yamlDoc.get("projects", true) as YAML.YAMLSeq;
  for (let i = 0; i < doc.projects.length; i += 1) {
    const p = doc.projects[i];
    const itemObj: Record<string, unknown> = {
      name: p.name,
      id: p.id,
      state: p.proposed.state,
      protection: p.proposed.protection,
      reason: p.proposed.reason,
      ...(p.proposed.review_notes.length > 0 ? { review_notes: p.proposed.review_notes } : {}),
      owner: p.owner_or_last_committer,
      last_commit: formatCommitOneLine(p),
      last_access: formatAccessOneLine(
        p,
        doc.heuristics.access_days,
        doc.heuristics.last_access_status
      ),
      public_url: formatPublicUrlOneLine(p),
      details: buildCompactDetails(p),
    };

    const node = yamlDoc.createNode(itemObj) as YAML.YAMLMap;
    if (i > 0) {
      node.spaceBefore = true;
    }

    const statePair = node.items.find(
      (pair) => YAML.isScalar(pair.key) && pair.key.value === "state"
    );
    if (statePair && YAML.isScalar(statePair.value)) {
      const stateChanged =
        p.proposed.state !== "unchanged" && p.proposed.state !== p.current.state;
      statePair.value.comment = stateChanged
        ? ` current: ${p.current.state}  -> CHANGE`
        : ` current: ${p.current.state}`;
    }

    const protPair = node.items.find(
      (pair) => YAML.isScalar(pair.key) && pair.key.value === "protection"
    );
    if (protPair && YAML.isScalar(protPair.value)) {
      const protChanged =
        p.proposed.protection !== "unchanged" &&
        p.proposed.protection !== p.current.protection;
      protPair.value.comment = protChanged
        ? ` current: ${p.current.protection}  -> CHANGE`
        : ` current: ${p.current.protection}`;
    }

    projectsSeq.add(node);
  }

  return `${header}${yamlDoc.toString({ lineWidth: 120 })}`;
}

function renderPlanTable(doc: PlanDocument): string {
  const columns: Array<{ header: string; get: (p: PlanProjectEntry) => string }> = [
    { header: "Project", get: (p) => truncate(p.name, 26) },
    { header: "Owner / Last Committer", get: (p) => truncate(p.owner_or_last_committer, 24) },
    {
      header: "Last Commit",
      get: (p) =>
        p.last_commit.sha
          ? `${shortDate(p.last_commit.at)} ${p.last_commit.sha.slice(0, 7)}`
          : shortDate(p.last_deployment.at),
    },
    {
      header: "Public URL",
      get: (p) =>
        p.custom_domains[0]
          ? truncate(p.custom_domains[0], 24)
          : p.production_aliases[0]
            ? truncate(p.production_aliases[0], 24)
            : "no",
    },
    { header: "Last Access", get: (p) => (p.last_access_at ? shortDate(p.last_access_at) : doc.heuristics.last_access_status === "available" ? "none" : "n/a") },
    { header: "Current", get: (p) => `${p.current.state}/${p.current.protection}` },
    { header: "Proposed", get: (p) => `${p.proposed.state}/${p.proposed.protection}` },
    { header: "Action", get: (p) => p.proposed.action },
    { header: "Review", get: (p) => (p.proposed.review_notes.length > 0 ? `! (${p.proposed.review_notes.length})` : "") },
  ];

  const widths = columns.map((c) =>
    Math.max(c.header.length, ...doc.projects.map((p) => c.get(p).length))
  );
  const lines: string[] = [];
  lines.push(
    `Team: ${doc.team.name} (${doc.team.slug} / ${doc.team.id})  |  Policy: ${doc.heuristics.policy}  |  Stale: ${doc.heuristics.stale_days}d  |  Access (${doc.heuristics.access_days}d): ${doc.heuristics.last_access_status}`
  );
  lines.push(`Team Owners (${doc.team_access.owners.length}): ${doc.team_access.owners.join(", ") || "none"}`);
  lines.push("");
  lines.push(columns.map((c, i) => c.header.padEnd(widths[i])).join("  "));
  lines.push(widths.map((w) => "-".repeat(w)).join("  "));
  for (const p of doc.projects) {
    lines.push(columns.map((c, i) => c.get(p).padEnd(widths[i])).join("  "));
  }
  lines.push("");
  lines.push(
    `Plan summary: ${doc.summary.total_projects} total | pause: ${doc.summary.to_pause}, unpause: ${doc.summary.to_unpause}, lock->all: ${doc.summary.to_lock_all}, set->standard: ${doc.summary.to_set_standard}, unchanged: ${doc.summary.unchanged}, flagged for review: ${doc.summary.needs_review}`
  );

  if (doc.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const w of doc.warnings) lines.push(`  - ${w}`);
  }

  return `${lines.join("\n")}\n`;
}

function renderPlanCsv(doc: PlanDocument): string {
  const headers = [
    "name",
    "id",
    "owner_or_last_committer",
    "creator",
    "creator_source",
    "project_admins",
    "project_developers",
    "last_commit_at",
    "last_commit_sha",
    "last_commit_author",
    "last_commit_ref",
    "last_commit_message",
    "last_deployment_at",
    "last_deployer",
    "most_frequent_deployer",
    "most_frequent_deployer_count",
    "last_access_at",
    "requests_in_window",
    "has_public_url",
    "currently_publicly_accessible",
    "custom_domains",
    "production_aliases",
    "git_repo",
    "framework",
    "firewall_enabled",
    "attack_mode_enabled",
    "bot_id_enabled",
    "connected_storage",
    "current_state",
    "current_protection",
    "proposed_state",
    "proposed_protection",
    "proposed_action",
    "proposed_reason",
    "review_notes",
  ];

  const lines = [headers.join(",")];
  for (const p of doc.projects) {
    lines.push(
      [
        p.name,
        p.id,
        p.owner_or_last_committer,
        p.creator,
        p.creator_source,
        p.project_admins,
        p.project_developers,
        p.last_commit.at,
        p.last_commit.sha,
        p.last_commit.author,
        p.last_commit.ref,
        p.last_commit.message,
        p.last_deployment.at,
        p.last_deployment.deployer,
        p.most_frequent_deployer,
        p.most_frequent_deployer_count,
        p.last_access_at,
        p.requests_in_window,
        p.has_public_url,
        p.currently_publicly_accessible,
        p.custom_domains,
        p.production_aliases,
        p.git_repo,
        p.framework,
        p.firewall_enabled,
        p.attack_mode_enabled,
        p.bot_id_enabled,
        p.connected_storage,
        p.current.state,
        p.current.protection,
        p.proposed.state,
        p.proposed.protection,
        p.proposed.action,
        p.proposed.reason,
        p.proposed.review_notes,
      ]
        .map(csvCell)
        .join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// PLAN mode
// ---------------------------------------------------------------------------

async function runPlan(opts: CliOptions): Promise<void> {
  const token = resolveToken();
  const apiBase = process.env.VERCEL_API_BASE || DEFAULT_API_BASE;
  const vercel = new Vercel({ bearerToken: token, serverURL: apiBase });
  const warnings: string[] = [];

  log("Resolving team...");
  const { teamId, teamSlug, teamName, teamPlan } = await resolveTeam(
    vercel,
    apiBase,
    token,
    opts,
    warnings
  );
  log(`Team: ${teamName} (${teamSlug} / ${teamId}, plan=${teamPlan})`);

  const skipAccessGroups = teamPlan !== "enterprise" && teamPlan !== "unknown";
  const emptyGrants: AccessGroupGrantsByProject = {
    admins: new Map(),
    developers: new Map(),
    groupSummaries: new Map(),
  };

  log("Fetching team members, projects, access groups, storage, and traffic...");
  const [teamMembers, projects, accessGroupGrants, creationEvents, storageByProject, accessResult] =
    await Promise.all([
      fetchAllTeamMembers(vercel, apiBase, token, teamId),
      fetchAllProjects(vercel, apiBase, token, teamId),
      skipAccessGroups
        ? Promise.resolve(emptyGrants)
        : fetchAccessGroupGrants(vercel, apiBase, token, teamId, new Map(), warnings),
      fetchProjectCreationEvents(vercel, apiBase, token, teamId, new Map(), warnings),
      opts.skipStorage
        ? Promise.resolve(new Map<string, string[]>())
        : fetchStorageByProject(apiBase, token, teamId, warnings),
      opts.skipAccess
        ? Promise.resolve({
            status: "skipped" as AccessStatus,
            byProject: new Map<string, AccessStats>(),
          })
        : fetchLastAccessByProject(apiBase, token, teamId, opts.accessDays, warnings),
    ]);

  // Enrich labels with team directory (by uid or email)
  const teamMembersByEmail = new Map<string, PersonRef>();
  for (const m of teamMembers.values()) {
    if (m.email) teamMembersByEmail.set(m.email.toLowerCase(), m);
  }
  for (const map of [accessGroupGrants.admins, accessGroupGrants.developers]) {
    for (const grants of map.values()) {
      for (const grant of grants) {
        const tm = teamMembers.get(grant.uid);
        if (tm && (grant.label === grant.uid || grant.label === "unknown")) {
          grant.label = formatPerson(tm);
        }
      }
    }
  }
  for (const [key, value] of creationEvents.entries()) {
    const tm = teamMembers.get(value) ?? teamMembersByEmail.get(value.toLowerCase());
    if (tm) creationEvents.set(key, formatPerson(tm));
  }

  const allowPublicSet = new Set(opts.allowPublic.map((n) => n.toLowerCase()));
  const keepActiveSet = new Set(opts.keepActive.map((n) => n.toLowerCase()));

  const projectNamesLower = new Set(projects.map((p) => String(p.name ?? "").toLowerCase()));
  for (const name of opts.allowPublic) {
    if (!projectNamesLower.has(name.toLowerCase())) {
      warnings.push(`--allow-public project not found on team: ${name}`);
    }
  }
  for (const name of opts.keepActive) {
    if (!projectNamesLower.has(name.toLowerCase())) {
      warnings.push(`--keep-active project not found on team: ${name}`);
    }
  }

  log(`Inspecting ${projects.length} project(s) (concurrency=${opts.concurrency})...`);

  const entries = await mapWithConcurrency(projects, opts.concurrency, async (project, index) => {
    const projectId = String(project.id);
    const projectName = String(project.name ?? projectId);

    if ((index + 1) % 25 === 0 || index + 1 === projects.length) {
      log(`  Progress: ${index + 1}/${projects.length}`);
    }

    const [directMembers, deploySummary, detailedProject, domainsResp] = await Promise.all([
      fetchDirectProjectMembers(vercel, apiBase, token, teamId, projectId).catch((err) => {
        warnings.push(`Project members failed for ${projectName}: ${extractErrorMessage(err)}`);
        return { admins: [] as RoleGrant[], developers: [] as RoleGrant[] };
      }),
      fetchProjectDeploymentsSummary(
        vercel,
        apiBase,
        token,
        teamId,
        projectId,
        opts.deployDays,
        opts.maxDeployments,
        teamMembers
      ).catch((err) => {
        warnings.push(`Deployments failed for ${projectName}: ${extractErrorMessage(err)}`);
        return {
          lastDeploymentAt: null,
          lastDeploymentState: "error",
          lastDeploymentTarget: "error",
          lastDeployer: "error",
          lastCommit: extractLastCommit(null),
          mostFrequentDeployer: "error",
          mostFrequentDeployerCount: 0,
          deploymentsSampled: 0,
          earliestSampledCreator: null,
        };
      }),
      opts.skipProjectDetails
        ? Promise.resolve(null)
        : sdkOrRaw<Record<string, unknown>>(
            `projects.getProject(${projectName})`,
            () =>
              vercel.projects.getProject({ teamId, idOrName: projectId }) as unknown as Promise<
                Record<string, unknown>
              >,
            () =>
              rawVercelFetch<Record<string, unknown>>(
                apiBase,
                token,
                "GET",
                `/v9/projects/${encodeURIComponent(projectId)}`,
                { params: { teamId } }
              )
          ).catch((err) => {
            warnings.push(`Project detail failed for ${projectName}: ${extractErrorMessage(err)}`);
            return null;
          }),
      opts.skipProjectDetails
        ? Promise.resolve(null)
        : sdkOrRaw<{ domains?: Array<{ name: string }> }>(
            `projects.getProjectDomains(${projectName})`,
            () =>
              vercel.projects.getProjectDomains({
                teamId,
                idOrName: projectId,
                limit: PAGE_LIMIT,
              }) as unknown as Promise<{ domains?: Array<{ name: string }> }>,
            () =>
              rawVercelFetch<{ domains?: Array<{ name: string }> }>(
                apiBase,
                token,
                "GET",
                `/v9/projects/${encodeURIComponent(projectId)}/domains`,
                { params: { teamId, limit: PAGE_LIMIT } }
              )
          ).catch((err) => {
            warnings.push(`Project domains failed for ${projectName}: ${extractErrorMessage(err)}`);
            return null;
          }),
    ]);

    const detailObj = (detailedProject ?? project) as Record<string, unknown>;
    const ssoProtectionObj = detailObj.ssoProtection as { deploymentType?: string } | null | undefined;
    const passwordProtectionObj = detailObj.passwordProtection as { deploymentType?: string } | null | undefined;
    const trustedIpsObj = detailObj.trustedIps as
      | { protectionMode?: string; addresses?: unknown[] }
      | null
      | undefined;
    const optionsAllowlistObj = detailObj.optionsAllowlist as { paths?: unknown[] } | null | undefined;
    const protectionBypassObj = detailObj.protectionBypass as Record<string, unknown> | null | undefined;
    const securityObj = detailObj.security as
      | { firewallEnabled?: boolean; attackModeEnabled?: boolean; botIdEnabled?: boolean }
      | null
      | undefined;

    const ssoType = ssoProtectionObj?.deploymentType ?? null;
    const currentProtection = normalizeSsoProtection(ssoType);
    const currentState: "active" | "paused" = project.paused ? "paused" : "active";

    const targets = project.targets as { production?: { alias?: string[] } } | undefined;
    const productionAliases = Array.isArray(targets?.production?.alias)
      ? targets.production.alias
      : [];
    const domainNamesFromApi = Array.isArray(domainsResp?.domains)
      ? domainsResp.domains.map((d) => d.name)
      : [];
    const allDomains = [...new Set([...domainNamesFromApi, ...productionAliases])];
    const customDomains = allDomains
      .filter((d) => !d.endsWith(".vercel.app"))
      .sort((a, b) => a.localeCompare(b));

    const hasCustomDomain = customDomains.length > 0;
    const hasPublicUrl = hasCustomDomain || productionAliases.length > 0;
    const currentlyPubliclyAccessible =
      currentState === "active" &&
      !passwordProtectionObj?.deploymentType &&
      trustedIpsObj?.protectionMode !== "exclusive" &&
      (currentProtection === "unprotected" ||
        currentProtection === "preview" ||
        (currentProtection === "standard" && hasPublicUrl));

    const { creator, creatorSource } = resolveProjectCreator(
      detailObj,
      teamMembers,
      creationEvents,
      deploySummary.earliestSampledCreator
    );

    const projectAdmins = dedupeGrants([
      ...directMembers.admins,
      ...(accessGroupGrants.admins.get(projectId) ?? []),
    ]);
    const projectDevelopers = dedupeGrants([
      ...directMembers.developers,
      ...(accessGroupGrants.developers.get(projectId) ?? []),
    ]);

    const ownerOrLastCommitter =
      projectAdmins[0] ??
      (creator !== "unknown" ? creator : null) ??
      deploySummary.lastCommit.author ??
      (deploySummary.lastDeployer !== "none" ? deploySummary.lastDeployer : "unknown");

    const accessStats = accessResult.byProject.get(projectId);

    const baseEntry: Omit<PlanProjectEntry, "proposed" | "state" | "protection"> = {
      id: projectId,
      name: projectName,
      owner_or_last_committer: ownerOrLastCommitter,
      creator,
      creator_source: creatorSource,
      project_admins: projectAdmins,
      project_developers: projectDevelopers,
      access_groups: (accessGroupGrants.groupSummaries.get(projectId) ?? []).sort(),
      last_commit: deploySummary.lastCommit,
      last_deployment: {
        at: deploySummary.lastDeploymentAt,
        deployer: deploySummary.lastDeployer,
        state: deploySummary.lastDeploymentState,
        target: deploySummary.lastDeploymentTarget,
      },
      most_frequent_deployer: deploySummary.mostFrequentDeployer,
      most_frequent_deployer_count: deploySummary.mostFrequentDeployerCount,
      deployments_sampled: deploySummary.deploymentsSampled,
      last_access_at: accessStats?.lastAccessAt ?? null,
      requests_in_window:
        accessResult.status === "available" ? (accessStats?.requestsInWindow ?? 0) : null,
      has_public_url: hasPublicUrl,
      has_custom_domain: hasCustomDomain,
      currently_publicly_accessible: currentlyPubliclyAccessible,
      custom_domains: customDomains,
      production_aliases: productionAliases,
      git_repo: formatGitRepo(project.link as Record<string, unknown> | undefined),
      framework: typeof project.framework === "string" ? project.framework : "",
      created_at: toIso(project.createdAt as number | undefined),
      updated_at: toIso(project.updatedAt as number | undefined),
      firewall_enabled:
        typeof securityObj?.firewallEnabled === "boolean" ? securityObj.firewallEnabled : null,
      attack_mode_enabled:
        typeof securityObj?.attackModeEnabled === "boolean"
          ? securityObj.attackModeEnabled
          : null,
      bot_id_enabled:
        typeof securityObj?.botIdEnabled === "boolean" ? securityObj.botIdEnabled : null,
      connected_storage: (storageByProject.get(projectId) ?? []).sort(),
      current: {
        state: currentState,
        protection: currentProtection,
        sso_protection: ssoType ?? "disabled",
        password_protection: passwordProtectionObj?.deploymentType ?? "disabled",
        trusted_ips_mode: trustedIpsObj?.protectionMode ?? "disabled",
        trusted_ips_count: Array.isArray(trustedIpsObj?.addresses)
          ? trustedIpsObj.addresses.length
          : 0,
        options_allowlist_count: Array.isArray(optionsAllowlistObj?.paths)
          ? optionsAllowlistObj.paths.length
          : 0,
        protection_bypass_count:
          protectionBypassObj && typeof protectionBypassObj === "object"
            ? Object.keys(protectionBypassObj).length
            : 0,
      },
    };

    const proposed = evaluateHeuristics(
      baseEntry,
      opts,
      accessResult.status,
      allowPublicSet,
      keepActiveSet
    );

    return {
      ...baseEntry,
      state: proposed.state,
      protection: proposed.protection,
      proposed,
    } satisfies PlanProjectEntry;
  });

  const teamOwners = [...teamMembers.values()]
    .filter((m) => m.teamRole === "OWNER")
    .map((m) => formatPerson(m))
    .sort((a, b) => a.localeCompare(b));

  const implicitMembers = [...teamMembers.values()]
    .filter((m) => m.teamRole === "MEMBER")
    .map((m) => formatPerson(m))
    .sort((a, b) => a.localeCompare(b));

  const summary = {
    total_projects: entries.length,
    to_pause: entries.filter(
      (p) => p.proposed.state === "paused" && p.current.state !== "paused"
    ).length,
    to_unpause: entries.filter(
      (p) => p.proposed.state === "active" && p.current.state === "paused"
    ).length,
    to_lock_all: entries.filter(
      (p) => p.proposed.protection === "all" && p.current.protection !== "all"
    ).length,
    to_set_standard: entries.filter(
      (p) => p.proposed.protection === "standard" && p.current.protection !== "standard"
    ).length,
    unchanged: entries.filter((p) => p.proposed.action === "no-op").length,
    needs_review: entries.filter((p) => p.proposed.review_notes.length > 0).length,
  };

  const doc: PlanDocument = {
    version: 1,
    generated_at: new Date().toISOString(),
    team: { id: teamId, slug: teamSlug, name: teamName, plan: teamPlan },
    heuristics: {
      policy: opts.policy,
      stale_days: opts.staleDays,
      access_days: opts.accessDays,
      last_access_status: accessResult.status,
      deploy_lookback_days: opts.deployDays,
      max_deployments_per_project: opts.maxDeployments,
      allow_public: opts.allowPublic,
      keep_active: opts.keepActive,
    },
    team_access: {
      owners: teamOwners,
      implicit_members: implicitMembers,
    },
    summary,
    warnings,
    projects: entries,
  };

  if (opts.format === "yaml") {
    const yamlText = renderPlanYaml(doc);
    if (opts.outPath === "-") {
      process.stdout.write(yamlText);
    } else {
      const targetPath = opts.outPath || `${teamSlug}-plan.yaml`;
      await writeFile(targetPath, yamlText, "utf8");
      process.stdout.write(renderPlanTable(doc));
      log(`\nWrote YAML plan to ${targetPath}`);
      log(`Review/edit the file, then run: node team-project-inventory.ts apply ${targetPath}`);
    }
    return;
  }

  let output = "";
  if (opts.format === "json") output = `${JSON.stringify(doc, null, 2)}\n`;
  else if (opts.format === "csv") output = renderPlanCsv(doc);
  else output = renderPlanTable(doc);

  if (opts.outPath && opts.outPath !== "-") {
    await writeFile(opts.outPath, output, "utf8");
    log(`Wrote ${opts.format.toUpperCase()} report to ${opts.outPath}`);
  } else {
    process.stdout.write(output);
  }
}

// ---------------------------------------------------------------------------
// APPLY mode
// ---------------------------------------------------------------------------

interface PlannedChange {
  projectId: string;
  projectName: string;
  liveState: "active" | "paused";
  targetState: DesiredState;
  changeState: boolean;
  liveProtection: string;
  targetProtection: DesiredProtection;
  changeProtection: boolean;
  publicUrlLabel: string;
  reviewNotes: string[];
}

interface ParsedApplyProject {
  id: string;
  name: string;
  targetState: DesiredState;
  targetProtection: DesiredProtection;
  publicUrlLabel: string;
  reviewNotes: string[];
}

interface ParsedApplyPlan {
  teamId: string;
  teamSlug: string;
  projects: ParsedApplyProject[];
}

function validatePlanDocument(raw: unknown): ParsedApplyPlan {
  if (!raw || typeof raw !== "object") {
    throw new Error("Plan file is empty or not a valid YAML mapping");
  }
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1) {
    throw new Error(`Unsupported plan version: ${String(doc.version)} (expected 1)`);
  }
  const team = doc.team as { id?: unknown; slug?: unknown } | undefined;
  if (!team || typeof team.id !== "string" || !team.id) {
    throw new Error("Plan file is missing team.id");
  }
  if (!Array.isArray(doc.projects)) {
    throw new Error("Plan file is missing projects array");
  }

  const validStates = new Set<string>(["active", "paused", "unchanged"]);
  const validProtections = new Set<string>(["all", "standard", "unchanged"]);
  const parsedProjects: ParsedApplyProject[] = [];

  for (const [idx, item] of doc.projects.entries()) {
    if (!item || typeof item !== "object") {
      throw new Error(`projects[${idx}] is not a valid YAML mapping`);
    }
    const proj = item as Record<string, unknown>;
    const id = typeof proj.id === "string" ? proj.id : "";
    const name = typeof proj.name === "string" ? proj.name : "";
    if (!id || !name) {
      throw new Error(`projects[${idx}] is missing id or name`);
    }

    const proposed = (proj.proposed ?? {}) as Record<string, unknown>;
    const rawState = proj.state ?? proposed.state;
    const rawProtection = proj.protection ?? proposed.protection;

    if (typeof rawState !== "string" || !validStates.has(rawState)) {
      throw new Error(
        `projects[${idx}] (${name}) has invalid state "${String(rawState)}" (must be active | paused | unchanged)`
      );
    }
    if (typeof rawProtection !== "string" || !validProtections.has(rawProtection)) {
      throw new Error(
        `projects[${idx}] (${name}) has invalid protection "${String(rawProtection)}" (must be all | standard | unchanged)`
      );
    }

    const rawNotes = Array.isArray(proj.review_notes)
      ? proj.review_notes
      : Array.isArray(proposed.review_notes)
        ? proposed.review_notes
        : [];
    const reviewNotes = rawNotes.map((n) => String(n));

    const publicUrlLabel =
      typeof proj.public_url === "string"
        ? proj.public_url
        : proj.has_public_url
          ? "yes"
          : "none";

    parsedProjects.push({
      id,
      name,
      targetState: rawState as DesiredState,
      targetProtection: rawProtection as DesiredProtection,
      publicUrlLabel,
      reviewNotes,
    });
  }

  return {
    teamId: team.id,
    teamSlug: typeof team.slug === "string" ? team.slug : "",
    projects: parsedProjects,
  };
}

async function applyProtectionUpdate(
  apiBase: string,
  token: string,
  teamId: string,
  projectId: string,
  target: "all" | "standard"
): Promise<void> {
  const deploymentType = desiredProtectionToSsoType(target);
  // Use raw PATCH directly so @vercel/sdk's strict Project response schema
  // cannot throw after a 200 OK write and trigger a duplicate PATCH.
  const res = await rawVercelFetch<{ ssoProtection?: { deploymentType?: string } | null }>(
    apiBase,
    token,
    "PATCH",
    `/v9/projects/${encodeURIComponent(projectId)}`,
    {
      params: { teamId },
      body: { ssoProtection: { deploymentType } },
    }
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status}: ${res.errorText}`);
  }
  const actual = res.data?.ssoProtection?.deploymentType;
  if (actual !== deploymentType) {
    throw new Error(`Expected ssoProtection.deploymentType="${deploymentType}", got "${String(actual)}"`);
  }
}

async function applyPauseChange(
  vercel: Vercel,
  apiBase: string,
  token: string,
  teamId: string,
  projectId: string,
  targetState: "paused" | "active"
): Promise<void> {
  if (targetState === "paused") {
    await sdkOrRaw<unknown>(
      `projects.pauseProject(${projectId})`,
      () => vercel.projects.pauseProject({ projectId, teamId }),
      () =>
        rawVercelFetch<unknown>(
          apiBase,
          token,
          "POST",
          `/v1/projects/${encodeURIComponent(projectId)}/pause`,
          { params: { teamId } }
        )
    );
  } else {
    await sdkOrRaw<unknown>(
      `projects.unpauseProject(${projectId})`,
      () => vercel.projects.unpauseProject({ projectId, teamId }),
      () =>
        rawVercelFetch<unknown>(
          apiBase,
          token,
          "POST",
          `/v1/projects/${encodeURIComponent(projectId)}/unpause`,
          { params: { teamId } }
        )
    );
  }
}

async function runApply(opts: CliOptions): Promise<void> {
  if (!opts.planFile) {
    throw new Error("apply mode requires a YAML plan file path. Usage: node team-project-inventory.ts apply <plan.yaml>");
  }

  const rawText = await readFile(opts.planFile, "utf8");
  const plan = validatePlanDocument(YAML.parse(rawText));

  const teamId = opts.teamId || plan.teamId;
  const teamLabel = plan.teamSlug ? `${plan.teamSlug} (${teamId})` : teamId;

  const token = resolveToken();
  const apiBase = process.env.VERCEL_API_BASE || DEFAULT_API_BASE;
  const vercel = new Vercel({ bearerToken: token, serverURL: apiBase });

  log(`Fetching live project state for ${teamLabel} to diff against ${opts.planFile}...`);
  const liveProjects = await fetchAllProjects(vercel, apiBase, token, teamId);
  const liveById = new Map<string, SdkProjectListItem>(
    liveProjects.map((p) => [String(p.id), p])
  );

  const changes: PlannedChange[] = [];
  const missingProjects: string[] = [];
  let unchangedCount = 0;

  for (const planned of plan.projects) {
    const live = liveById.get(planned.id);
    if (!live) {
      missingProjects.push(`${planned.name} (${planned.id})`);
      continue;
    }

    const liveState: "active" | "paused" = live.paused ? "paused" : "active";
    const ssoObj = live.ssoProtection as { deploymentType?: string } | null | undefined;
    const liveProtection = normalizeSsoProtection(ssoObj?.deploymentType ?? null);

    const changeState =
      planned.targetState !== "unchanged" && planned.targetState !== liveState;
    const changeProtection =
      planned.targetProtection !== "unchanged" &&
      planned.targetProtection !== liveProtection;

    if (!changeState && !changeProtection) {
      unchangedCount += 1;
      continue;
    }

    changes.push({
      projectId: planned.id,
      projectName: String(live.name ?? planned.name),
      liveState,
      targetState: planned.targetState,
      changeState,
      liveProtection,
      targetProtection: planned.targetProtection,
      changeProtection,
      publicUrlLabel: planned.publicUrlLabel,
      reviewNotes: planned.reviewNotes,
    });
  }

  console.log(`Plan file: ${opts.planFile}`);
  console.log(`Target team: ${teamLabel}`);
  console.log("");

  if (missingProjects.length > 0) {
    console.log(`WARNING: ${missingProjects.length} project(s) from plan not found on live team:`);
    for (const m of missingProjects) console.log(`  - ${m}`);
    console.log("");
  }

  if (changes.length === 0) {
    console.log(`Nothing to apply — all ${unchangedCount} project(s) already match the plan.`);
    return;
  }

  const cols: Array<{ header: string; get: (c: PlannedChange) => string }> = [
    { header: "Project", get: (c) => truncate(c.projectName, 28) },
    {
      header: "State",
      get: (c) => (c.changeState ? `${c.liveState} -> ${c.targetState}` : `${c.liveState} (keep)`),
    },
    {
      header: "Protection",
      get: (c) =>
        c.changeProtection
          ? `${c.liveProtection} -> ${c.targetProtection}`
          : `${c.liveProtection} (keep)`,
    },
    { header: "Public URL", get: (c) => truncate(c.publicUrlLabel, 30) },
    { header: "Notes", get: (c) => truncate(c.reviewNotes.join("; "), 40) },
  ];

  const widths = cols.map((col) =>
    Math.max(col.header.length, ...changes.map((c) => col.get(c).length))
  );
  console.log(cols.map((c, i) => c.header.padEnd(widths[i])).join("  "));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const c of changes) {
    console.log(cols.map((col, i) => col.get(c).padEnd(widths[i])).join("  "));
  }

  const toPause = changes.filter((c) => c.changeState && c.targetState === "paused").length;
  const toUnpause = changes.filter((c) => c.changeState && c.targetState === "active").length;
  const toAll = changes.filter((c) => c.changeProtection && c.targetProtection === "all").length;
  const toStandard = changes.filter(
    (c) => c.changeProtection && c.targetProtection === "standard"
  ).length;

  console.log("");
  console.log(
    `Changes queued: ${changes.length} project(s) (${toPause} pause, ${toUnpause} unpause, ${toAll} -> all, ${toStandard} -> standard) | ${unchangedCount} already at target`
  );

  if (opts.dryRun) {
    console.log("\nDry run complete — no changes were applied.");
    return;
  }

  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      throw new Error("Interactive confirmation requires a TTY. Re-run with --yes to apply non-interactively.");
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (
        await rl.question(
          `\nType "apply" to execute ${changes.length} change(s) on ${teamLabel}: `
        )
      ).trim();
      if (answer !== "apply") {
        console.log("Aborted — no changes were applied.");
        return;
      }
    } finally {
      rl.close();
    }
  }

  console.log("");
  let succeeded = 0;
  let failed = 0;

  for (const change of changes) {
    const steps: string[] = [];
    try {
      // Update protection first so an unpaused project is never briefly exposed
      if (change.changeProtection && change.targetProtection !== "unchanged") {
        await applyProtectionUpdate(
          apiBase,
          token,
          teamId,
          change.projectId,
          change.targetProtection
        );
        steps.push(`protection -> ${change.targetProtection}`);
      }
      if (change.changeState && change.targetState !== "unchanged") {
        await applyPauseChange(
          vercel,
          apiBase,
          token,
          teamId,
          change.projectId,
          change.targetState
        );
        steps.push(`state -> ${change.targetState}`);
      }
      succeeded += 1;
      console.log(`APPLIED  ${change.projectName}  [${steps.join(", ")}]`);
    } catch (err) {
      failed += 1;
      console.error(
        `FAILED   ${change.projectName}  [${extractErrorMessage(err)}]`
      );
    }
  }

  console.log("");
  console.log(`Result: ${succeeded} applied, ${failed} failed, ${unchangedCount} unchanged.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.mode === "apply") {
    await runApply(opts);
  } else {
    await runPlan(opts);
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${extractErrorMessage(err)}\n`);
  process.exitCode = 1;
});
