import {
  extractErrorMessage,
  PAGE_LIMIT,
  rawVercelFetch,
  sdkOrRaw,
  withRetry,
  type VercelApiContext,
} from "./client.ts";
import type {
  AccessGroupGrantsByProject,
  AccessStats,
  AccessStatus,
  CreatorSource,
  DeploymentSummaryResult,
  LastCommitInfo,
  PersonRef,
  RawProjectRecord,
  RoleGrant,
  TeamInfo,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Normalization & formatting helpers
// ---------------------------------------------------------------------------

export function toIso(ts: number | string | null | undefined): string | null {
  if (ts === null || ts === undefined) return null;
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function formatPerson(person: Partial<PersonRef> | null | undefined): string {
  if (!person) return "unknown";
  if (person.name && person.email) return `${person.name} <${person.email}>`;
  if (person.email) return person.email;
  if (person.username) return person.username;
  if (person.uid) return person.uid;
  return "unknown";
}

export function normalizeSsoProtection(ssoType: string | null | undefined): string {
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

export function dedupeGrants(grants: RoleGrant[]): string[] {
  const byKey = new Map<string, string>();
  for (const grant of grants) {
    const key = grant.uid || grant.label;
    if (!byKey.has(key)) byKey.set(key, grant.label);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

export function formatGitRepo(link: Record<string, unknown> | null | undefined): string {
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

export function extractLastCommit(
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
  const meta = dep.meta ?? {};
  const gitSource = dep.gitSource ?? {};
  const nonEmpty = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;

  const shaFull =
    nonEmpty(meta.githubCommitSha) ??
    nonEmpty(meta.gitlabCommitSha) ??
    nonEmpty(meta.bitbucketCommitSha) ??
    nonEmpty(meta.gitCommitSha) ??
    nonEmpty(gitSource.sha);

  const authorName =
    nonEmpty(meta.githubCommitAuthorName) ??
    nonEmpty(meta.gitlabCommitAuthorName) ??
    nonEmpty(meta.bitbucketCommitAuthorName) ??
    nonEmpty(meta.gitCommitAuthorName);
  const authorHandle =
    nonEmpty(meta.gitCommitAuthorEmail) ??
    nonEmpty(meta.githubCommitAuthorLogin) ??
    nonEmpty(meta.gitlabCommitAuthorLogin);

  const author =
    authorName && authorHandle && authorName.toLowerCase() !== authorHandle.toLowerCase()
      ? `${authorName} <${authorHandle}>`
      : authorName ?? authorHandle ?? null;

  const ref =
    nonEmpty(meta.githubCommitRef) ??
    nonEmpty(meta.gitlabCommitRef) ??
    nonEmpty(meta.bitbucketCommitRef) ??
    nonEmpty(meta.gitCommitRef) ??
    nonEmpty(gitSource.ref);

  const rawMsg =
    nonEmpty(meta.githubCommitMessage) ??
    nonEmpty(meta.gitlabCommitMessage) ??
    nonEmpty(meta.bitbucketCommitMessage) ??
    nonEmpty(meta.gitCommitMessage);
  const message = rawMsg ? rawMsg.split(/\r?\n/, 1)[0].slice(0, 120) : null;

  return {
    at: toIso(dep.createdAt ?? dep.created),
    sha: shaFull ? shaFull.slice(0, 12) : null,
    author,
    ref,
    message,
  };
}

export function resolveProjectCreator(
  project: RawProjectRecord,
  teamMembers: Map<string, PersonRef>,
  creationEvents: Map<string, string>,
  earliestDeployer: string | null
): { creator: string; creatorSource: CreatorSource } {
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

// ---------------------------------------------------------------------------
// Team-wide API collectors
// ---------------------------------------------------------------------------

export async function resolveTeam(
  ctx: VercelApiContext,
  opts: { teamId: string; slug: string },
  warnings: string[]
): Promise<TeamInfo> {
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
        () => ctx.vercel.teams.getTeam({ teamId: opts.teamId }) as unknown as Promise<RawTeam>,
        () => rawVercelFetch<RawTeam>(ctx, "GET", `/v2/teams/${encodeURIComponent(opts.teamId)}`)
      );
      return {
        id: team.id ?? opts.teamId,
        slug: team.slug ?? opts.teamId,
        name: team.name ?? team.slug ?? opts.teamId,
        plan: team.billing?.plan ?? "unknown",
      };
    } catch (err) {
      warnings.push(
        `Team metadata lookup via teams.getTeam failed; continuing with --team-id ${opts.teamId}: ${extractErrorMessage(err)}`
      );
      return { id: opts.teamId, slug: opts.teamId, name: opts.teamId, plan: "unknown" };
    }
  }

  if (opts.slug) {
    const teamsResp = await sdkOrRaw<{ teams?: RawTeam[] }>(
      "teams.getTeams",
      () =>
        ctx.vercel.teams.getTeams({ limit: PAGE_LIMIT }) as unknown as Promise<{
          teams?: RawTeam[];
        }>,
      () =>
        rawVercelFetch<{ teams?: RawTeam[] }>(ctx, "GET", "/v2/teams", {
          params: { limit: PAGE_LIMIT },
        })
    );
    const match = (teamsResp.teams ?? []).find(
      (team) => team.slug?.toLowerCase() === opts.slug.toLowerCase()
    );
    if (!match || !match.id) {
      throw new Error(`Team slug "${opts.slug}" not found for this token`);
    }
    return {
      id: match.id,
      slug: match.slug ?? opts.slug,
      name: match.name ?? match.slug ?? opts.slug,
      plan: match.billing?.plan ?? "unknown",
    };
  }

  throw new Error("Either --team-id or --slug (or VERCEL_TEAM_ID / VERCEL_TEAM_SLUG) must be provided");
}

export async function fetchAllTeamMembers(
  ctx: VercelApiContext,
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
        ctx.vercel.teams.getTeamMembers({
          teamId,
          limit: PAGE_LIMIT,
          until,
        }) as unknown as Promise<TeamMembersResp>,
      () =>
        rawVercelFetch<TeamMembersResp>(
          ctx,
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

export async function fetchAllProjects(
  ctx: VercelApiContext,
  teamId: string
): Promise<RawProjectRecord[]> {
  const byId = new Map<string, RawProjectRecord>();
  let until: number | undefined;
  const seen = new Set<number>();

  interface ProjectsListResp {
    projects?: RawProjectRecord[];
    pagination?: { next?: number | string | null };
  }

  while (true) {
    const resp = await sdkOrRaw<ProjectsListResp | RawProjectRecord[]>(
      "projects.getProjects",
      () =>
        ctx.vercel.projects.getProjects({
          teamId,
          limit: String(PAGE_LIMIT),
          until,
        }) as unknown as Promise<ProjectsListResp | RawProjectRecord[]>,
      () =>
        rawVercelFetch<ProjectsListResp>(ctx, "GET", "/v10/projects", {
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

export async function fetchAccessGroupGrants(
  ctx: VercelApiContext,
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
        ctx.vercel.accessGroups.listAccessGroups({ teamId, limit: PAGE_LIMIT, next })
      );

      let batch: Array<{ accessGroupId?: string; id?: string; name?: string }> = [];
      let nextCursor: string | null = null;

      if ("accessGroups" in resp && Array.isArray(resp.accessGroups)) {
        batch = resp.accessGroups;
        nextCursor = "pagination" in resp ? (resp.pagination?.next ?? null) : null;
      } else {
        // Guard against @vercel/sdk's ResponseBody1 = z.object({}) silent fallback
        const raw = await rawVercelFetch<{
          accessGroups?: Array<{ accessGroupId?: string; id?: string; name?: string }>;
          pagination?: { next?: string | null };
        }>(ctx, "GET", "/v1/access-groups", {
          params: { teamId, limit: PAGE_LIMIT, next },
        });
        if (raw.status >= 200 && raw.status < 300 && Array.isArray(raw.data?.accessGroups)) {
          batch = raw.data.accessGroups;
          nextCursor = raw.data.pagination?.next ?? null;
        }
      }

      for (const group of batch) {
        const id = group.accessGroupId ?? group.id;
        if (id) groups.push({ accessGroupId: id, name: group.name ?? id });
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
          ctx.vercel.accessGroups.listAccessGroupProjects({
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
          ctx.vercel.accessGroups.listAccessGroupMembers({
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

export async function fetchProjectCreationEvents(
  ctx: VercelApiContext,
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
          ctx.vercel.user.listUserEvents({
            teamId,
            types: "project-created",
            withPayload: "true",
            limit: PAGE_LIMIT,
            until,
          }) as unknown as Promise<EventsResp>,
        () =>
          rawVercelFetch<EventsResp>(ctx, "GET", "/v3/events", {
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

export async function fetchStorageByProject(
  ctx: VercelApiContext,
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

  const res = await rawVercelFetch<{ stores?: StorageStore[] }>(ctx, "GET", "/v1/storage/stores", {
    params: { teamId, limit: PAGE_LIMIT },
  });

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

/**
 * Calls POST /v2/observability/query via rawVercelFetch because @vercel/sdk@1.28.76
 * generates empty `z.object({})` schemas for `scope` and `granularity`, stripping
 * all nested properties during request serialization.
 */
export async function fetchLastAccessByProject(
  ctx: VercelApiContext,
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

  const res = await rawVercelFetch<ObsResponse>(ctx, "POST", "/v2/observability/query", {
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
  });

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
    const tsIso = typeof tsRaw === "string" || typeof tsRaw === "number" ? toIso(tsRaw) : null;

    const prev = byProject.get(projectId) ?? { lastAccessAt: null, requestsInWindow: 0 };
    prev.requestsInWindow += count;
    if (tsIso && (!prev.lastAccessAt || tsIso > prev.lastAccessAt)) {
      prev.lastAccessAt = tsIso;
    }
    byProject.set(projectId, prev);
  }

  return { status: "available", byProject };
}

// ---------------------------------------------------------------------------
// Per-project API collectors
// ---------------------------------------------------------------------------

export async function fetchDirectProjectMembers(
  ctx: VercelApiContext,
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
      ctx.vercel.projectMembers.getProjectMembers({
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
      // Guard against @vercel/sdk's ResponseBody1 = z.object({}) silent fallback
      const raw = await rawVercelFetch<{
        members?: ProjectMemberItem[];
        pagination?: { next?: number | null };
      }>(ctx, "GET", `/v1/projects/${encodeURIComponent(projectId)}/members`, {
        params: { teamId, limit: PAGE_LIMIT, until },
      });
      if (raw.status >= 200 && raw.status < 300 && Array.isArray(raw.data?.members)) {
        members = raw.data.members;
        next = raw.data.pagination?.next ?? null;
      }
    }

    for (const member of members) {
      const effectiveRole = member.computedProjectRole ?? member.role;
      const grant: RoleGrant = {
        uid: member.uid,
        label: formatPerson({
          uid: member.uid,
          email: member.email,
          username: member.username,
          name: member.name,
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

export async function fetchProjectDeploymentsSummary(
  ctx: VercelApiContext,
  teamId: string,
  projectId: string,
  deployDays: number,
  maxDeployments: number,
  teamMembers: Map<string, PersonRef>
): Promise<DeploymentSummaryResult> {
  const since = deployDays > 0 ? Date.now() - deployDays * 24 * 60 * 60 * 1000 : undefined;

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
    const limit = Math.min(PAGE_LIMIT, maxDeployments - collected.length);
    const resp = await sdkOrRaw<DeploymentsResp>(
      `deployments.getDeployments(${projectId})`,
      () =>
        ctx.vercel.deployments.getDeployments({
          teamId,
          projectId,
          limit,
          since,
          until,
        }) as unknown as Promise<DeploymentsResp>,
      () =>
        rawVercelFetch<DeploymentsResp>(ctx, "GET", "/v7/deployments", {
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
        ctx.vercel.deployments.getDeployments({
          teamId,
          projectId,
          limit: 1,
        }) as unknown as Promise<DeploymentsResp>,
      () =>
        rawVercelFetch<DeploymentsResp>(ctx, "GET", "/v7/deployments", {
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

export async function fetchProjectDetail(
  ctx: VercelApiContext,
  teamId: string,
  projectId: string,
  projectName: string
): Promise<RawProjectRecord> {
  return sdkOrRaw<RawProjectRecord>(
    `projects.getProject(${projectName})`,
    () =>
      ctx.vercel.projects.getProject({
        teamId,
        idOrName: projectId,
      }) as unknown as Promise<RawProjectRecord>,
    () =>
      rawVercelFetch<RawProjectRecord>(ctx, "GET", `/v9/projects/${encodeURIComponent(projectId)}`, {
        params: { teamId },
      })
  );
}

export async function fetchProjectDomains(
  ctx: VercelApiContext,
  teamId: string,
  projectId: string,
  projectName: string
): Promise<string[]> {
  const resp = await sdkOrRaw<{ domains?: Array<{ name: string }> }>(
    `projects.getProjectDomains(${projectName})`,
    () =>
      ctx.vercel.projects.getProjectDomains({
        teamId,
        idOrName: projectId,
        limit: PAGE_LIMIT,
      }) as unknown as Promise<{ domains?: Array<{ name: string }> }>,
    () =>
      rawVercelFetch<{ domains?: Array<{ name: string }> }>(
        ctx,
        "GET",
        `/v9/projects/${encodeURIComponent(projectId)}/domains`,
        { params: { teamId, limit: PAGE_LIMIT } }
      )
  );
  return Array.isArray(resp.domains) ? resp.domains.map((d) => d.name) : [];
}
