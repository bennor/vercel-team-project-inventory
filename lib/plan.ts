import { writeFile } from "node:fs/promises";
import {
  createVercelContext,
  extractErrorMessage,
  log,
  mapWithConcurrency,
  type VercelApiContext,
} from "./client.ts";
import {
  dedupeGrants,
  extractLastCommit,
  fetchAccessGroupGrants,
  fetchAllProjects,
  fetchAllTeamMembers,
  fetchDirectProjectMembers,
  fetchLastAccessByProject,
  fetchProjectCreationEvents,
  fetchProjectDeploymentsSummary,
  fetchProjectDetail,
  fetchProjectDomains,
  fetchStorageByProject,
  formatGitRepo,
  formatPerson,
  normalizeSsoProtection,
  resolveProjectCreator,
  resolveTeam,
  toIso,
} from "./collectors.ts";
import { renderPlanCsv, renderPlanTable, renderPlanYaml } from "./formatters.ts";
import { evaluateProjectHeuristics } from "./heuristics.ts";
import type {
  AccessGroupGrantsByProject,
  AccessStats,
  AccessStatus,
  CliOptions,
  PersonRef,
  PlanDocument,
  PlanProjectBase,
  PlanProjectEntry,
  PlanSummary,
  RawProjectRecord,
  RoleGrant,
  TeamInfo,
} from "./types.ts";

interface TeamSnapshot {
  team: TeamInfo;
  teamMembers: Map<string, PersonRef>;
  projects: RawProjectRecord[];
  accessGroupGrants: AccessGroupGrantsByProject;
  creationEvents: Map<string, string>;
  storageByProject: Map<string, string[]>;
  accessStatus: AccessStatus;
  accessByProject: Map<string, AccessStats>;
}

async function fetchTeamSnapshot(
  ctx: VercelApiContext,
  opts: CliOptions,
  warnings: string[]
): Promise<TeamSnapshot> {
  log("Resolving team...");
  const team = await resolveTeam(ctx, opts, warnings);
  log(`Team: ${team.name} (${team.slug} / ${team.id}, plan=${team.plan})`);

  const skipAccessGroups = team.plan !== "enterprise" && team.plan !== "unknown";
  const emptyGrants: AccessGroupGrantsByProject = {
    admins: new Map(),
    developers: new Map(),
    groupSummaries: new Map(),
  };

  log("Fetching team members, projects, access groups, storage, and traffic...");
  const [teamMembers, projects, accessGroupGrants, creationEvents, storageByProject, accessResult] =
    await Promise.all([
      fetchAllTeamMembers(ctx, team.id),
      fetchAllProjects(ctx, team.id),
      skipAccessGroups
        ? Promise.resolve(emptyGrants)
        : fetchAccessGroupGrants(ctx, team.id, new Map(), warnings),
      fetchProjectCreationEvents(ctx, team.id, new Map(), warnings),
      opts.skipStorage
        ? Promise.resolve(new Map<string, string[]>())
        : fetchStorageByProject(ctx, team.id, warnings),
      opts.skipAccess
        ? Promise.resolve({
            status: "skipped" as AccessStatus,
            byProject: new Map<string, AccessStats>(),
          })
        : fetchLastAccessByProject(ctx, team.id, opts.accessDays, warnings),
    ]);

  enrichMemberLabels(teamMembers, accessGroupGrants, creationEvents);

  return {
    team,
    teamMembers,
    projects,
    accessGroupGrants,
    creationEvents,
    storageByProject,
    accessStatus: accessResult.status,
    accessByProject: accessResult.byProject,
  };
}

function enrichMemberLabels(
  teamMembers: Map<string, PersonRef>,
  accessGroupGrants: AccessGroupGrantsByProject,
  creationEvents: Map<string, string>
): void {
  const byEmail = new Map<string, PersonRef>();
  for (const member of teamMembers.values()) {
    if (member.email) byEmail.set(member.email.toLowerCase(), member);
  }

  for (const grantMap of [accessGroupGrants.admins, accessGroupGrants.developers]) {
    for (const grants of grantMap.values()) {
      for (const grant of grants) {
        const match = teamMembers.get(grant.uid);
        if (match && (grant.label === grant.uid || grant.label === "unknown")) {
          grant.label = formatPerson(match);
        }
      }
    }
  }

  for (const [key, value] of creationEvents.entries()) {
    const match = teamMembers.get(value) ?? byEmail.get(value.toLowerCase());
    if (match) creationEvents.set(key, formatPerson(match));
  }
}

function warnMissingAllowlistProjects(
  projects: readonly RawProjectRecord[],
  opts: CliOptions,
  warnings: string[]
): void {
  const knownNames = new Set(projects.map((project) => String(project.name ?? "").toLowerCase()));
  for (const name of opts.allowPublic) {
    if (!knownNames.has(name.toLowerCase())) {
      warnings.push(`--allow-public project not found on team: ${name}`);
    }
  }
  for (const name of opts.keepActive) {
    if (!knownNames.has(name.toLowerCase())) {
      warnings.push(`--keep-active project not found on team: ${name}`);
    }
  }
}

async function inspectProject(
  ctx: VercelApiContext,
  project: RawProjectRecord,
  snapshot: TeamSnapshot,
  opts: CliOptions,
  allowPublicSet: Set<string>,
  keepActiveSet: Set<string>,
  warnings: string[]
): Promise<PlanProjectEntry> {
  const projectId = String(project.id);
  const projectName = String(project.name ?? projectId);

  const [directMembers, deploySummary, detailedProject, domainNamesFromApi] = await Promise.all([
    fetchDirectProjectMembers(ctx, snapshot.team.id, projectId).catch((err) => {
      warnings.push(`Project members failed for ${projectName}: ${extractErrorMessage(err)}`);
      return { admins: [] as RoleGrant[], developers: [] as RoleGrant[] };
    }),
    fetchProjectDeploymentsSummary(
      ctx,
      snapshot.team.id,
      projectId,
      opts.deployDays,
      opts.maxDeployments,
      snapshot.teamMembers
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
      : fetchProjectDetail(ctx, snapshot.team.id, projectId, projectName).catch((err) => {
          warnings.push(`Project detail failed for ${projectName}: ${extractErrorMessage(err)}`);
          return null;
        }),
    opts.skipProjectDetails
      ? Promise.resolve([] as string[])
      : fetchProjectDomains(ctx, snapshot.team.id, projectId, projectName).catch((err) => {
          warnings.push(`Project domains failed for ${projectName}: ${extractErrorMessage(err)}`);
          return [] as string[];
        }),
  ]);

  const detailObj = detailedProject ?? project;
  const ssoProtectionObj = detailObj.ssoProtection as { deploymentType?: string } | null | undefined;
  const passwordProtectionObj = detailObj.passwordProtection as
    | { deploymentType?: string }
    | null
    | undefined;
  const trustedIpsObj = detailObj.trustedIps as
    | { protectionMode?: string; addresses?: unknown[] }
    | null
    | undefined;
  const optionsAllowlistObj = detailObj.optionsAllowlist as { paths?: unknown[] } | null | undefined;
  const protectionBypassObj = detailObj.protectionBypass as
    | Record<string, unknown>
    | null
    | undefined;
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
  const allDomains = [...new Set([...domainNamesFromApi, ...productionAliases])];
  const customDomains = allDomains
    .filter((domain) => !domain.endsWith(".vercel.app"))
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
    snapshot.teamMembers,
    snapshot.creationEvents,
    deploySummary.earliestSampledCreator
  );

  const projectAdmins = dedupeGrants([
    ...directMembers.admins,
    ...(snapshot.accessGroupGrants.admins.get(projectId) ?? []),
  ]);
  const projectDevelopers = dedupeGrants([
    ...directMembers.developers,
    ...(snapshot.accessGroupGrants.developers.get(projectId) ?? []),
  ]);

  const ownerOrLastCommitter =
    projectAdmins[0] ??
    (creator !== "unknown" ? creator : null) ??
    deploySummary.lastCommit.author ??
    (deploySummary.lastDeployer !== "none" ? deploySummary.lastDeployer : "unknown");

  const accessStats = snapshot.accessByProject.get(projectId);

  const baseEntry: PlanProjectBase = {
    id: projectId,
    name: projectName,
    owner_or_last_committer: ownerOrLastCommitter,
    creator,
    creator_source: creatorSource,
    project_admins: projectAdmins,
    project_developers: projectDevelopers,
    access_groups: (snapshot.accessGroupGrants.groupSummaries.get(projectId) ?? []).sort(),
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
      snapshot.accessStatus === "available" ? (accessStats?.requestsInWindow ?? 0) : null,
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
      typeof securityObj?.attackModeEnabled === "boolean" ? securityObj.attackModeEnabled : null,
    bot_id_enabled:
      typeof securityObj?.botIdEnabled === "boolean" ? securityObj.botIdEnabled : null,
    connected_storage: (snapshot.storageByProject.get(projectId) ?? []).sort(),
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

  const proposed = evaluateProjectHeuristics(
    baseEntry,
    opts,
    snapshot.accessStatus,
    allowPublicSet,
    keepActiveSet
  );

  return {
    ...baseEntry,
    state: proposed.state,
    protection: proposed.protection,
    proposed,
  };
}

function summarizePlan(entries: readonly PlanProjectEntry[]): PlanSummary {
  return {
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
}

async function emitPlanOutput(doc: PlanDocument, opts: CliOptions): Promise<void> {
  if (opts.format === "yaml") {
    const yamlText = renderPlanYaml(doc);
    if (opts.outPath === "-") {
      process.stdout.write(yamlText);
      return;
    }
    const targetPath = opts.outPath || `${doc.team.slug}-plan.yaml`;
    await writeFile(targetPath, yamlText, "utf8");
    process.stdout.write(renderPlanTable(doc));
    log(`\nWrote YAML plan to ${targetPath}`);
    log(`Review/edit the file, then run: node team-project-inventory.ts apply ${targetPath}`);
    return;
  }

  const output =
    opts.format === "json"
      ? `${JSON.stringify(doc, null, 2)}\n`
      : opts.format === "csv"
        ? renderPlanCsv(doc)
        : renderPlanTable(doc);

  if (opts.outPath && opts.outPath !== "-") {
    await writeFile(opts.outPath, output, "utf8");
    log(`Wrote ${opts.format.toUpperCase()} report to ${opts.outPath}`);
  } else {
    process.stdout.write(output);
  }
}

export async function runPlan(opts: CliOptions): Promise<void> {
  const ctx = createVercelContext();
  const warnings: string[] = [];

  const snapshot = await fetchTeamSnapshot(ctx, opts, warnings);
  warnMissingAllowlistProjects(snapshot.projects, opts, warnings);

  const allowPublicSet = new Set(opts.allowPublic.map((name) => name.toLowerCase()));
  const keepActiveSet = new Set(opts.keepActive.map((name) => name.toLowerCase()));

  log(`Inspecting ${snapshot.projects.length} project(s) (concurrency=${opts.concurrency})...`);

  const entries = await mapWithConcurrency(
    snapshot.projects,
    opts.concurrency,
    async (project, index) => {
      if ((index + 1) % 25 === 0 || index + 1 === snapshot.projects.length) {
        log(`  Progress: ${index + 1}/${snapshot.projects.length}`);
      }
      return inspectProject(ctx, project, snapshot, opts, allowPublicSet, keepActiveSet, warnings);
    }
  );

  const teamOwners = [...snapshot.teamMembers.values()]
    .filter((member) => member.teamRole === "OWNER")
    .map((member) => formatPerson(member))
    .sort((a, b) => a.localeCompare(b));

  const implicitMembers = [...snapshot.teamMembers.values()]
    .filter((member) => member.teamRole === "MEMBER")
    .map((member) => formatPerson(member))
    .sort((a, b) => a.localeCompare(b));

  const doc: PlanDocument = {
    version: 1,
    generated_at: new Date().toISOString(),
    team: snapshot.team,
    heuristics: {
      policy: opts.policy,
      stale_days: opts.staleDays,
      access_days: opts.accessDays,
      last_access_status: snapshot.accessStatus,
      deploy_lookback_days: opts.deployDays,
      max_deployments_per_project: opts.maxDeployments,
      allow_public: opts.allowPublic,
      keep_active: opts.keepActive,
    },
    team_access: {
      owners: teamOwners,
      implicit_members: implicitMembers,
    },
    summary: summarizePlan(entries),
    warnings,
    projects: entries,
  };

  await emitPlanOutput(doc, opts);
}
