import YAML from "yaml";
import type {
  AccessStatus,
  PlanDocument,
  PlannedChange,
  PlanProjectEntry,
} from "./types.ts";

export function shortDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "-";
}

export function truncate(text: string, max: number): string {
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

function formatCommitOneLine(project: PlanProjectEntry): string {
  if (project.last_commit.sha) {
    const parts = [shortDate(project.last_commit.at), project.last_commit.sha.slice(0, 7)];
    if (project.last_commit.ref) parts.push(`(${project.last_commit.ref})`);
    if (project.last_commit.author) parts.push(`by ${project.last_commit.author}`);
    if (project.last_commit.message) parts.push(`- ${project.last_commit.message}`);
    return parts.join(" ");
  }
  if (project.last_deployment.at) {
    return `${shortDate(project.last_deployment.at)} (deploy by ${project.last_deployment.deployer}, no git commit metadata)`;
  }
  return "none";
}

function formatAccessOneLine(
  project: PlanProjectEntry,
  accessDays: number,
  status: AccessStatus
): string {
  if (status !== "available") return `unavailable (${status})`;
  if (!project.last_access_at || !project.requests_in_window) {
    return `none in last ${accessDays}d`;
  }
  return `${shortDate(project.last_access_at)} (${project.requests_in_window} reqs in ${accessDays}d)`;
}

function formatPublicUrlOneLine(project: PlanProjectEntry): string {
  if (!project.has_public_url) return "none";
  const primary =
    project.custom_domains.length > 0
      ? project.custom_domains.join(", ")
      : project.production_aliases[0];
  const accessNote = project.currently_publicly_accessible
    ? "PUBLIC NOW"
    : project.current.state === "paused"
      ? "paused"
      : "protected";
  return `${primary} (${accessNote})`;
}

function buildCompactDetails(project: PlanProjectEntry): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  if (project.creator && project.creator !== "unknown") {
    details.creator = `${project.creator} (${project.creator_source})`;
  }
  if (project.project_admins.length > 0) details.project_admins = project.project_admins;
  if (project.project_developers.length > 0) details.project_developers = project.project_developers;
  if (project.access_groups.length > 0) details.access_groups = project.access_groups;
  if (project.most_frequent_deployer && project.most_frequent_deployer !== "none") {
    details.most_frequent_deployer = `${project.most_frequent_deployer} (${project.most_frequent_deployer_count}/${project.deployments_sampled})`;
  }
  if (project.last_deployment.at) {
    details.last_deployment = `${shortDate(project.last_deployment.at)} ${project.last_deployment.target} (${project.last_deployment.state}) by ${project.last_deployment.deployer}`;
  }
  if (project.git_repo) details.git_repo = project.git_repo;
  if (project.framework) details.framework = project.framework;
  if (project.custom_domains.length > 0) details.custom_domains = project.custom_domains;
  if (project.production_aliases.length > 0) details.production_aliases = project.production_aliases;
  if (project.connected_storage.length > 0) details.connected_storage = project.connected_storage;
  if (project.current.password_protection !== "disabled") {
    details.password_protection = project.current.password_protection;
  }
  if (project.current.trusted_ips_mode !== "disabled") {
    details.trusted_ips = `${project.current.trusted_ips_mode} (${project.current.trusted_ips_count})`;
  }
  if (project.current.options_allowlist_count > 0) {
    details.options_allowlist_paths = project.current.options_allowlist_count;
  }
  if (project.current.protection_bypass_count > 0) {
    details.protection_bypass_tokens = project.current.protection_bypass_count;
  }

  const securityFlags: string[] = [];
  if (project.firewall_enabled !== null) securityFlags.push(`firewall=${project.firewall_enabled}`);
  if (project.attack_mode_enabled !== null) {
    securityFlags.push(`attack_mode=${project.attack_mode_enabled}`);
  }
  if (project.bot_id_enabled !== null) securityFlags.push(`bot_id=${project.bot_id_enabled}`);
  if (securityFlags.length > 0) details.security = securityFlags.join(", ");

  if (project.created_at) details.created_at = shortDate(project.created_at);
  return details;
}

export function renderPlanYaml(doc: PlanDocument): string {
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
    const project = doc.projects[i];
    const itemObj: Record<string, unknown> = {
      name: project.name,
      id: project.id,
      state: project.proposed.state,
      protection: project.proposed.protection,
      reason: project.proposed.reason,
      ...(project.proposed.review_notes.length > 0
        ? { review_notes: project.proposed.review_notes }
        : {}),
      owner: project.owner_or_last_committer,
      last_commit: formatCommitOneLine(project),
      last_access: formatAccessOneLine(
        project,
        doc.heuristics.access_days,
        doc.heuristics.last_access_status
      ),
      public_url: formatPublicUrlOneLine(project),
      details: buildCompactDetails(project),
    };

    const node = yamlDoc.createNode(itemObj) as YAML.YAMLMap;
    if (i > 0) node.spaceBefore = true;

    const statePair = node.items.find(
      (pair) => YAML.isScalar(pair.key) && pair.key.value === "state"
    );
    if (statePair && YAML.isScalar(statePair.value)) {
      const stateChanged =
        project.proposed.state !== "unchanged" &&
        project.proposed.state !== project.current.state;
      statePair.value.comment = stateChanged
        ? ` current: ${project.current.state}  -> CHANGE`
        : ` current: ${project.current.state}`;
    }

    const protPair = node.items.find(
      (pair) => YAML.isScalar(pair.key) && pair.key.value === "protection"
    );
    if (protPair && YAML.isScalar(protPair.value)) {
      const protChanged =
        project.proposed.protection !== "unchanged" &&
        project.proposed.protection !== project.current.protection;
      protPair.value.comment = protChanged
        ? ` current: ${project.current.protection}  -> CHANGE`
        : ` current: ${project.current.protection}`;
    }

    projectsSeq.add(node);
  }

  return `${header}${yamlDoc.toString({ lineWidth: 120 })}`;
}

export function renderPlanTable(doc: PlanDocument): string {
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
    {
      header: "Last Access",
      get: (p) =>
        p.last_access_at
          ? shortDate(p.last_access_at)
          : doc.heuristics.last_access_status === "available"
            ? "none"
            : "n/a",
    },
    { header: "Current", get: (p) => `${p.current.state}/${p.current.protection}` },
    { header: "Proposed", get: (p) => `${p.proposed.state}/${p.proposed.protection}` },
    { header: "Action", get: (p) => p.proposed.action },
    {
      header: "Review",
      get: (p) => (p.proposed.review_notes.length > 0 ? `! (${p.proposed.review_notes.length})` : ""),
    },
  ];

  const widths = columns.map((col) =>
    Math.max(col.header.length, ...doc.projects.map((project) => col.get(project).length))
  );

  const lines: string[] = [];
  lines.push(
    `Team: ${doc.team.name} (${doc.team.slug} / ${doc.team.id})  |  Policy: ${doc.heuristics.policy}  |  Stale: ${doc.heuristics.stale_days}d  |  Access (${doc.heuristics.access_days}d): ${doc.heuristics.last_access_status}`
  );
  lines.push(
    `Team Owners (${doc.team_access.owners.length}): ${doc.team_access.owners.join(", ") || "none"}`
  );
  lines.push("");
  lines.push(columns.map((c, i) => c.header.padEnd(widths[i])).join("  "));
  lines.push(widths.map((w) => "-".repeat(w)).join("  "));
  for (const project of doc.projects) {
    lines.push(columns.map((c, i) => c.get(project).padEnd(widths[i])).join("  "));
  }
  lines.push("");
  lines.push(
    `Plan summary: ${doc.summary.total_projects} total | pause: ${doc.summary.to_pause}, unpause: ${doc.summary.to_unpause}, lock->all: ${doc.summary.to_lock_all}, set->standard: ${doc.summary.to_set_standard}, unchanged: ${doc.summary.unchanged}, flagged for review: ${doc.summary.needs_review}`
  );

  if (doc.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of doc.warnings) lines.push(`  - ${warning}`);
  }

  return `${lines.join("\n")}\n`;
}

export function renderPlanCsv(doc: PlanDocument): string {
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
    "has_custom_domain",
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
        p.has_custom_domain,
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

export function renderApplyDiffTable(changes: readonly PlannedChange[]): string {
  const columns: Array<{ header: string; get: (c: PlannedChange) => string }> = [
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

  const widths = columns.map((col) =>
    Math.max(col.header.length, ...changes.map((change) => col.get(change).length))
  );

  const lines = [
    columns.map((c, i) => c.header.padEnd(widths[i])).join("  "),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...changes.map((change) => columns.map((c, i) => c.get(change).padEnd(widths[i])).join("  ")),
  ];
  return lines.join("\n");
}
