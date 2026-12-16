import { DEFAULT_API_BASE } from "./client.ts";
import type { CliOptions } from "./types.ts";

export function printHelp(): void {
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
  if (raw === undefined) {
    throw new Error(`${flag} requires a comma-separated list`);
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function parseArgs(argv: string[]): CliOptions {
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
