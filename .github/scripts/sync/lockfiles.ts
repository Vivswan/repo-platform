// A pin the writer moved in a package.json leaves the bun.lock beside it stale, and a frozen install would refuse the
// pair; the delivery refreshes each such lock before it stages, so the sync's one commit carries both. This is the
// delivery's step, not the writer's: a resolve reaches the registry, and the writer runs offline wherever it is judged.

import { dirname, join } from "node:path";
import { lstatOrNull } from "../shared/fs_probe.ts";
import type { SyncReport } from "./writer/report.ts";

/** The directories holding a `bun.lock` from the manifest's own up to the root, nearest first. bun resolves a
 *  workspace member under the root's lock whatever lock the member kept, so every one of them is staged and the
 *  resolve runs under the nearest. Empty for a manifest no lock covers. */
function lockDirs(target: string, manifest: string): string[] {
  const found: string[] = [];
  for (let dir = dirname(manifest); ; dir = dirname(dir)) {
    const here = dir === "." ? "" : dir;
    if (lstatOrNull(join(target, here, "bun.lock"))?.isFile()) found.push(here);
    if (here === "") return found;
  }
}

/** The locks to stage, or the first lock whose refresh failed. */
export type Refreshed = { locks: string[] } | { failed: string };

/** Refreshes the lock of every manifest an updated pin row names, each nearest lock once, with the bun running the
 *  delivery: the one the workflow set up from the fleet's pin, whose lock format the fleet's installs read.
 *  `--lockfile-only` resolves and rewrites the lock without installing or running a lifecycle script. */
export function refreshLockfiles(
  summary: SyncReport,
  targetDir: string,
  run: (argv: string[], label: string) => { ok: boolean },
): Refreshed {
  const nearest = new Set<string>();
  const staged = new Set<string>();
  for (const row of summary.pins) {
    if (row.change !== "updated") continue;

    const dirs = lockDirs(targetDir, row.path);
    if (dirs.length > 0) nearest.add(dirs[0]);
    for (const dir of dirs) staged.add(join(dir, "bun.lock"));
  }

  for (const dir of [...nearest].sort()) {
    const argv = [process.execPath, "install", "--lockfile-only", "--cwd", join(targetDir, dir)];
    if (!run(argv, "bun install --lockfile-only").ok) return { failed: join(dir, "bun.lock") };
  }
  return { locks: [...staged].sort() };
}
