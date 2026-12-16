# vercel-team-project-inventory

Audit every project on a Vercel team and apply Deployment Protection and pause changes through a two-step `plan` / `apply` YAML workflow.

Runs natively on Node.js 22.18+ / 24+ TypeScript with no build step.

## Workflow

```mermaid
flowchart TD
    A[Run plan mode] --> B[Collect team & project posture via Vercel API]
    B --> B1["Team, members, Access Groups, projects, domains"]
    B --> B2["Deployments, last commit, audit events, storage"]
    B --> B3["Observability Plus traffic (last 30d)"]
    B1 & B2 & B3 --> C[Evaluate heuristics: strict or domain policy]
    C --> D[Write editable YAML plan + print summary table]
    D --> E[Manual review & edit state / protection in YAML]
    E --> F[Run apply mode with plan.yaml]
    F --> G[Re-fetch live team state & compute diff]
    G --> H{Changes needed?}
    H -- No --> I[Exit: already at target]
    H -- Yes --> J{--dry-run?}
    J -- Yes --> K[Print diff & exit without mutating]
    J -- No --> L{Confirmed? TTY 'apply' or --yes}
    L -- No --> M[Abort with zero mutations]
    L -- Yes --> N[1. PATCH Deployment Protection first]
    N --> O[2. POST pause / unpause if state changed]
    O --> P[Print per-project results & summary]
```

## Requirements

- Node.js 22.18+ (or 24+)
- `pnpm`
- Either `VERCEL_TOKEN` in the environment, or an active Vercel CLI login (`vercel login`). When `VERCEL_TOKEN` is unset, the script reads `auth.json` and refreshes expired CLI OAuth tokens via `vercel whoami`.

## Install

```bash
pnpm install
```

## Usage

### 1. Generate a plan (`plan`)

Inspects all projects on a team, prints a summary table, and writes an editable YAML plan file (`<team-slug>-plan.yaml` by default).

```bash
# Strict default: lock every project to All Deployments except explicit --allow-public names
node team-project-inventory.ts plan --slug my-team --allow-public marketing-site --out my-team-plan.yaml

# Domain heuristic: infer Standard Protection for active projects with non-internal custom domains
node team-project-inventory.ts plan --slug my-team --policy domain --out my-team-plan.yaml

# Target by team ID instead of slug
node team-project-inventory.ts plan --team-id team_xxx --out my-team-plan.yaml

# Export as table, CSV, or JSON instead of YAML
node team-project-inventory.ts plan --slug my-team --format csv --out inventory.csv
```

### 2. Review and edit the YAML plan

Each project places the two mutable fields (`state` and `protection`) at the top with inline comments showing the current state and pending changes:

```yaml
  - name: example-app
    id: prj_xxx
    state: paused # current: active  -> CHANGE
    protection: all # current: standard  -> CHANGE
    reason: last deploy >90d ago and 0 requests in 30d; lock all deployments on paused project
    owner: Jane Doe <jane@example.com>
    last_commit: 2026-08-01 a1b2c3d (main) by Jane Doe - Update dependencies
    last_access: none in last 30d
    public_url: example-app.vercel.app (PUBLIC NOW)
    details:
      ...
```

Before applying, you can manually override any project:

- `state`: `active` | `paused` | `unchanged`
- `protection`: `all` (All Deployments) | `standard` (Standard Protection / `all_except_custom_domains`) | `unchanged`
- Delete a project entry (or set both fields to `unchanged`) to skip it.

### 3. Preview and apply (`apply`)

`apply` re-fetches live project state from Vercel, prints only projects that will change, asks for interactive confirmation (`apply`), and applies Deployment Protection (`PATCH /v9/projects/{id}`) before `pause` / `unpause` so unpausing never briefly exposes an unprotected project.

```bash
# Preview live diff with zero mutations
node team-project-inventory.ts apply my-team-plan.yaml --dry-run

# Apply changes (prompts for confirmation)
node team-project-inventory.ts apply my-team-plan.yaml

# Non-interactive apply (for CI/scripts)
node team-project-inventory.ts apply my-team-plan.yaml --yes
```

## What `plan` collects

- **Ownership & access:** project `creator` (with fallback to `GET /v3/events?types=project-created` and earliest sampled deployment for pre-July 2026 projects), unioned `project_admins` and `project_developers` across direct project members and Enterprise Access Groups, plus team-wide `OWNER` and implicit `MEMBER` lists.
- **Deployments & commits:** `last_commit` (timestamp, SHA, branch, author, message), `last_deployment`, and `most_frequent_deployer` over `--deploy-days` (default `90`, capped at `--max-deployments` per project, default `200`).
- **Last access:** `last_access_at` and `requests_in_window` via `POST /v2/observability/query` (`vercel.request.count`, default `30` days, max `35`). Requires Observability Plus; degrades cleanly on HTTP 402 when not enabled.
- **Pause & Deployment Protection:** `paused` state, `ssoProtection`, `passwordProtection`, `trustedIps`, `optionsAllowlist`, and `protectionBypass`.
- **Companion metadata:** custom domains, production aliases, public accessibility status, Git repository link, framework, Firewall / Attack Challenge Mode / BotID status, and connected storage (`GET /v1/storage/stores`).

## Heuristics

- **Pause vs active:** Recommends `paused` when a project is already paused, or when its last deployment is older than `--stale-days` (default `90`, or zero deployments) and Observability Plus reports `0` requests in `--access-days` (or Observability Plus is unavailable and the project has no custom domain). Projects in `--allow-public` or `--keep-active` are kept `active`.
- **Lockdown (`--policy strict`, default):** Recommends `all` for every project except names in `--allow-public` (which get `standard`). Unlisted projects with public-looking custom domains are flagged in `review_notes`.
- **Lockdown (`--policy domain`):** Recommends `standard` for active projects with a non-`.vercel.app` custom domain that does not match non-production subdomain patterns (`dev`, `staging`, `test`, `preview`, `internal`, `poc`, `demo`, etc.); everything else gets `all`.

## Project structure

```text
team-project-inventory.ts   CLI entrypoint (dispatches plan / apply)
lib/
  types.ts                  Shared domain and plan types
  cli.ts                    Argument parsing and --help text
  client.ts                 Auth/CLI OAuth refresh, retry, fetch, SDK fallback helpers
  collectors.ts             Read-only Vercel API collectors and normalizers
  heuristics.ts             Pure pause and Deployment Protection policy engine
  formatters.ts             Edit-first YAML, table, CSV, and apply diff renderers
  plan.ts                   plan mode orchestration
  apply.ts                  apply mode validation, live diff, confirmation, and mutations
AGENTS.md                   Repository conventions and agent instructions
```

## Options

Run `node team-project-inventory.ts --help` for the full flag list.

## Development

```bash
pnpm run typecheck
```
