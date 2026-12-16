# AGENTS.md

Instructions for agents working in `vercel-team-project-inventory`.

## Overview

This repository is a standalone CLI that audits every project on a Vercel team into a human-editable YAML plan (`plan` mode) and applies confirmed Deployment Protection and pause changes against live team state (`apply` mode).

It is a **public** repository. Never commit customer names, account or team IDs, project exports (`*-plan.yaml`), tokens, or internal URLs.

## Architecture

Keep the CLI entrypoint thin and maintain clear single-responsibility modules under `lib/`:

| File | Responsibility |
| --- | --- |
| `team-project-inventory.ts` | Executable CLI entrypoint: parses args and dispatches `runPlan` or `runApply`. |
| `lib/types.ts` | Shared TypeScript interfaces and union types only (no runtime code). |
| `lib/cli.ts` | CLI argument parsing, validation, and `--help` output. |
| `lib/client.ts` | `VercelApiContext`, token resolution (including Vercel CLI `auth.json` OAuth refresh), retry/backoff, `rawVercelFetch`, `sdkOrRaw`, bounded concurrency, and stderr logging. |
| `lib/collectors.ts` | Read-only Vercel API data collectors (team, members, projects, project details/domains, direct project members, Enterprise Access Groups, creation audit events, deployments/commits, storage stores, Observability Plus traffic) and pure normalization helpers. |
| `lib/heuristics.ts` | Pure pause (`active` vs `paused`) and lockdown (`all` vs `standard`) recommendation logic (`strict` and `domain` policies). Keep network-free so it stays deterministic and easy to test. |
| `lib/formatters.ts` | Output renderers: edit-first YAML plan (with inline current-state comments), terminal tables, CSV, and `apply` live diff table. |
| `lib/plan.ts` | `runPlan` orchestration: team snapshot fetch, per-project inspection, plan summary, and file/stdout emission. |
| `lib/apply.ts` | `runApply` orchestration: YAML parsing/validation, live state diff, interactive confirmation, and ordered project mutations. |

## Runtime & TypeScript Rules

- **Native Node TypeScript (no build step):** Must run directly under `node team-project-inventory.ts` on Node.js 22.18+ / 24+.
- **Erasable syntax only:** `tsconfig.json` enforces `erasableSyntaxOnly: true` and `strict: true`. Do not use `enum`, `namespace`, or constructor parameter properties. Use `import type` for type-only imports and include explicit `.ts` extensions on all relative imports.
- **Package manager:** Use `pnpm` only (`pnpm install`, `pnpm run typecheck`).

## `@vercel/sdk` Quirks & Fallbacks

`@vercel/sdk@1.28.76` has strict generated Zod schemas that can lag behind live Vercel API responses:

1. **Read-only Zod drift (`sdkOrRaw`):** Endpoints such as `projects.getProjects` can throw `SDKValidationError` / `ResponseValidationError` on real teams (for example when optional fields like `security.managedRules.traffic_sources` are omitted by the live API). Wrap read-only SDK calls in `sdkOrRaw` from `lib/client.ts`.
2. **Silent `{}` union fallbacks:** `projectMembers.getProjectMembers` and `accessGroups.listAccessGroups` include an empty `z.object({})` union branch (`ResponseBody1`) that silently drops response data to `{}` if any field deviates. Always fall back to `rawVercelFetch` when the expected array key is missing.
3. **Never wrap mutating writes in `sdkOrRaw`:** A `PATCH` that succeeds with HTTP 200 and then fails SDK response validation must not be retried a second time. `applyProtectionUpdate` in `lib/apply.ts` uses a single `rawVercelFetch` `PATCH` and verifies `ssoProtection.deploymentType` directly.
4. **Direct `rawVercelFetch` endpoints:** `POST /v2/observability/query` (SDK serializes `scope` and `granularity` through empty `z.object({})` schemas) and `GET /v1/storage/stores` (not exposed on `vercel.storage`).
5. **Plan-gated features:** Skip `/v1/access-groups` when `team.plan` is known to be non-Enterprise, and degrade gracefully on HTTP 402 from `/v2/observability/query` when Observability Plus is not enabled.

## Safety Invariants

- `plan` must remain strictly read-only.
- `apply` must always re-fetch live project state from Vercel before computing diffs, never trusting stale `current` values in the YAML file.
- `apply` must refuse to mutate in non-TTY environments unless `--yes` is explicitly passed, and require typing `apply` interactively on a TTY.
- When both protection and pause state change for a project, always update Deployment Protection (`PATCH /v9/projects/{id}`) **before** calling `pause` or `unpause`, so an unpaused project is never briefly exposed unprotected.
- Keep `apply` backwards-compatible with both top-level `state` / `protection` keys and nested `proposed.state` / `proposed.protection` keys in YAML plans.

## Verification

After any code change, run:

1. `pnpm run typecheck` (`tsc --noEmit` across `*.ts` and `lib/**/*.ts`).
2. `node team-project-inventory.ts --help` to confirm native Node TypeScript loading with zero transform flags.
3. Mock API verification for `apply` mutations and ordering (do not run live mutating `apply` against real teams unless explicitly asked).
4. Optional read-only smoke check against a personal team (`plan` + `apply --dry-run`) without committing generated `*-plan.yaml` files.
