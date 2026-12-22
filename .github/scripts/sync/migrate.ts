#!/usr/bin/env bun
// Runs every rung in the build's migrations/ over the target checkout, in name order, before the writer reads it
// (docs/platform/sync/writer.md, Migrations). A rung's nonzero exit ends the run with that exit; the writer step then does not run.
// A rung's stdout is the checkout-relative paths it wrote, one per line, and nothing else: their union goes to
// $RUNNER_TEMP/migrated.txt, which the delivery stages beside the writer's paths.
//
// Usage: bun .github/scripts/sync/migrate.ts <migrations dir> <checkout>

import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, requireEnv } from "../shared/gha.ts";
import { mustCapture } from "../shared/proc.ts";
import { pathsOf, readPathList, writePathList } from "./path_list.ts";

export const MIGRATED_FILE = "migrated.txt";

/** A build with no rung has no migrations/ at all (git keeps no empty directory), so an absent one is the empty list. */
export function rungsOf(dir: string): string[] {
  if (!existsSync(dir)) return [];

  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => join(dir, name));
}

/** The rungs' union, as the runner wrote it. */
export function readMigrated(runnerTemp: string): string[] {
  return readPathList(join(runnerTemp, MIGRATED_FILE));
}

function main(argv: string[]): number {
  const [dir, checkout] = argv;
  if (dir === undefined || checkout === undefined) {
    fail("usage: bun .github/scripts/sync/migrate.ts <migrations dir> <checkout>");
  }
  const out = join(requireEnv("RUNNER_TEMP"), MIGRATED_FILE);
  const written = new Set<string>();
  for (const rung of rungsOf(dir)) {
    for (const path of pathsOf(mustCapture(["bun", rung, resolve(checkout)]))) written.add(path);
  }
  writePathList(out, [...written]);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
