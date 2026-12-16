import type {
  AccessStatus,
  CliOptions,
  DesiredProtection,
  DesiredState,
  PlanProjectBase,
  ProposedProjectPosture,
} from "./types.ts";

const INTERNAL_DOMAIN_RE =
  /(^|[.-])(dev|develop|development|staging|stage|stg|test|testing|qa|uat|preview|internal|intranet|poc|sandbox|demo|local|beta|alpha|canary)([.-]|$)/i;

export function describeAction(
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

export function evaluateProjectHeuristics(
  entry: PlanProjectBase,
  opts: Pick<CliOptions, "policy" | "staleDays" | "accessDays">,
  accessStatus: AccessStatus,
  allowPublicSet: Set<string>,
  keepActiveSet: Set<string>
): ProposedProjectPosture {
  const nameLower = entry.name.toLowerCase();
  const isAllowPublic = allowPublicSet.has(nameLower);
  const isKeepActive = isAllowPublic || keepActiveSet.has(nameLower);
  const staleCutoffMs = Date.now() - opts.staleDays * 24 * 60 * 60 * 1000;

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
    (domain) => !INTERNAL_DOMAIN_RE.test(domain)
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
      reviewNotes.push(
        "Observability Plus unavailable — review whether custom domain still receives traffic"
      );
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

  return {
    state: proposedState,
    protection: proposedProtection,
    action: describeAction(
      entry.current.state,
      proposedState,
      entry.current.protection,
      proposedProtection
    ),
    reason: reasons.join("; "),
    review_notes: reviewNotes,
  };
}
