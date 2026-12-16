export type CommandMode = "plan" | "apply";
export type PlanPolicy = "strict" | "domain";
export type PlanOutputFormat = "yaml" | "table" | "csv" | "json";
export type AccessStatus = "available" | "observability_plus_required" | "skipped" | "error";
export type DesiredState = "active" | "paused" | "unchanged";
export type DesiredProtection = "all" | "standard" | "unchanged";
export type CreatorSource = "project.creator" | "audit-event" | "earliest-deployment" | "unknown";

export interface CliOptions {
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

export interface TeamInfo {
  id: string;
  slug: string;
  name: string;
  plan: string;
}

export interface PersonRef {
  uid: string;
  email: string;
  username: string;
  name: string;
  teamRole: string;
}

export interface RoleGrant {
  uid: string;
  label: string;
  source: string;
}

export interface AccessGroupGrantsByProject {
  admins: Map<string, RoleGrant[]>;
  developers: Map<string, RoleGrant[]>;
  groupSummaries: Map<string, string[]>;
}

export interface AccessStats {
  lastAccessAt: string | null;
  requestsInWindow: number;
}

export interface LastCommitInfo {
  at: string | null;
  sha: string | null;
  author: string | null;
  ref: string | null;
  message: string | null;
}

export interface DeploymentSummaryResult {
  lastDeploymentAt: string | null;
  lastDeploymentState: string;
  lastDeploymentTarget: string;
  lastDeployer: string;
  lastCommit: LastCommitInfo;
  mostFrequentDeployer: string;
  mostFrequentDeployerCount: number;
  deploymentsSampled: number;
  earliestSampledCreator: string | null;
}

export interface CurrentProjectPosture {
  state: "active" | "paused";
  protection: string;
  sso_protection: string;
  password_protection: string;
  trusted_ips_mode: string;
  trusted_ips_count: number;
  options_allowlist_count: number;
  protection_bypass_count: number;
}

export interface ProposedProjectPosture {
  state: DesiredState;
  protection: DesiredProtection;
  action: string;
  reason: string;
  review_notes: string[];
}

export interface PlanProjectBase {
  id: string;
  name: string;
  owner_or_last_committer: string;
  creator: string;
  creator_source: CreatorSource;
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
  current: CurrentProjectPosture;
}

export interface PlanProjectEntry extends PlanProjectBase {
  state: DesiredState;
  protection: DesiredProtection;
  proposed: ProposedProjectPosture;
}

export interface PlanSummary {
  total_projects: number;
  to_pause: number;
  to_unpause: number;
  to_lock_all: number;
  to_set_standard: number;
  unchanged: number;
  needs_review: number;
}

export interface PlanDocument {
  version: 1;
  generated_at: string;
  team: TeamInfo;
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
  summary: PlanSummary;
  warnings: string[];
  projects: PlanProjectEntry[];
}

export interface ParsedApplyProject {
  id: string;
  name: string;
  targetState: DesiredState;
  targetProtection: DesiredProtection;
  publicUrlLabel: string;
  reviewNotes: string[];
}

export interface ParsedApplyPlan {
  teamId: string;
  teamSlug: string;
  projects: ParsedApplyProject[];
}

export interface PlannedChange {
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

export type RawProjectRecord = Record<string, unknown>;
