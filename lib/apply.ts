import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import YAML from "yaml";
import {
  createVercelContext,
  extractErrorMessage,
  log,
  rawVercelFetch,
  sdkOrRaw,
  type VercelApiContext,
} from "./client.ts";
import { fetchAllProjects, normalizeSsoProtection } from "./collectors.ts";
import { renderApplyDiffTable } from "./formatters.ts";
import type {
  CliOptions,
  DesiredProtection,
  DesiredState,
  ParsedApplyPlan,
  ParsedApplyProject,
  PlannedChange,
  RawProjectRecord,
} from "./types.ts";

function desiredProtectionToSsoType(
  target: "all" | "standard"
): "all" | "all_except_custom_domains" {
  return target === "all" ? "all" : "all_except_custom_domains";
}

export function validatePlanDocument(raw: unknown): ParsedApplyPlan {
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
    const reviewNotes = rawNotes.map((note) => String(note));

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

function computeLiveDiff(
  plan: ParsedApplyPlan,
  liveProjects: readonly RawProjectRecord[]
): { changes: PlannedChange[]; missingProjects: string[]; unchangedCount: number } {
  const liveById = new Map<string, RawProjectRecord>(
    liveProjects.map((project) => [String(project.id), project])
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

  return { changes, missingProjects, unchangedCount };
}

async function confirmApply(changeCount: number, teamLabel: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new Error(
      "Interactive confirmation requires a TTY. Re-run with --yes to apply non-interactively."
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (
      await rl.question(`\nType "apply" to execute ${changeCount} change(s) on ${teamLabel}: `)
    ).trim();
    return answer === "apply";
  } finally {
    rl.close();
  }
}

async function applyProtectionUpdate(
  ctx: VercelApiContext,
  teamId: string,
  projectId: string,
  target: "all" | "standard"
): Promise<void> {
  const deploymentType = desiredProtectionToSsoType(target);
  // Use raw PATCH directly so @vercel/sdk's strict Project response schema
  // cannot throw after a 200 OK write and trigger a duplicate PATCH.
  const res = await rawVercelFetch<{ ssoProtection?: { deploymentType?: string } | null }>(
    ctx,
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
    throw new Error(
      `Expected ssoProtection.deploymentType="${deploymentType}", got "${String(actual)}"`
    );
  }
}

async function applyPauseChange(
  ctx: VercelApiContext,
  teamId: string,
  projectId: string,
  targetState: "paused" | "active"
): Promise<void> {
  if (targetState === "paused") {
    await sdkOrRaw<unknown>(
      `projects.pauseProject(${projectId})`,
      () => ctx.vercel.projects.pauseProject({ projectId, teamId }),
      () =>
        rawVercelFetch<unknown>(ctx, "POST", `/v1/projects/${encodeURIComponent(projectId)}/pause`, {
          params: { teamId },
        })
    );
    return;
  }

  await sdkOrRaw<unknown>(
    `projects.unpauseProject(${projectId})`,
    () => ctx.vercel.projects.unpauseProject({ projectId, teamId }),
    () =>
      rawVercelFetch<unknown>(ctx, "POST", `/v1/projects/${encodeURIComponent(projectId)}/unpause`, {
        params: { teamId },
      })
  );
}

export async function runApply(opts: CliOptions): Promise<void> {
  if (!opts.planFile) {
    throw new Error(
      "apply mode requires a YAML plan file path. Usage: node team-project-inventory.ts apply <plan.yaml>"
    );
  }

  const rawText = await readFile(opts.planFile, "utf8");
  const plan = validatePlanDocument(YAML.parse(rawText));

  const teamId = opts.teamId || plan.teamId;
  const teamLabel = plan.teamSlug ? `${plan.teamSlug} (${teamId})` : teamId;
  const ctx = createVercelContext();

  log(`Fetching live project state for ${teamLabel} to diff against ${opts.planFile}...`);
  const liveProjects = await fetchAllProjects(ctx, teamId);
  const { changes, missingProjects, unchangedCount } = computeLiveDiff(plan, liveProjects);

  console.log(`Plan file: ${opts.planFile}`);
  console.log(`Target team: ${teamLabel}`);
  console.log("");

  if (missingProjects.length > 0) {
    console.log(`WARNING: ${missingProjects.length} project(s) from plan not found on live team:`);
    for (const missing of missingProjects) console.log(`  - ${missing}`);
    console.log("");
  }

  if (changes.length === 0) {
    console.log(`Nothing to apply — all ${unchangedCount} project(s) already match the plan.`);
    return;
  }

  console.log(renderApplyDiffTable(changes));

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
    const confirmed = await confirmApply(changes.length, teamLabel);
    if (!confirmed) {
      console.log("Aborted — no changes were applied.");
      return;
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
        await applyProtectionUpdate(ctx, teamId, change.projectId, change.targetProtection);
        steps.push(`protection -> ${change.targetProtection}`);
      }
      if (change.changeState && change.targetState !== "unchanged") {
        await applyPauseChange(ctx, teamId, change.projectId, change.targetState);
        steps.push(`state -> ${change.targetState}`);
      }
      succeeded += 1;
      console.log(`APPLIED  ${change.projectName}  [${steps.join(", ")}]`);
    } catch (err) {
      failed += 1;
      console.error(`FAILED   ${change.projectName}  [${extractErrorMessage(err)}]`);
    }
  }

  console.log("");
  console.log(`Result: ${succeeded} applied, ${failed} failed, ${unchangedCount} unchanged.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}
