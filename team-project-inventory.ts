#!/usr/bin/env node

/**
 * Vercel Team Project Posture — Plan & Apply CLI
 *
 * Usage:
 *   node team-project-inventory.ts plan --slug my-team --out plan.yaml
 *   node team-project-inventory.ts apply plan.yaml [--dry-run] [--yes]
 */

import { runApply } from "./lib/apply.ts";
import { parseArgs, printHelp } from "./lib/cli.ts";
import { extractErrorMessage } from "./lib/client.ts";
import { runPlan } from "./lib/plan.ts";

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
