// The path list a runner hands the delivery: a rung's or the after-sync command's stdout, one checkout-relative path
// per line, kept once each and written NUL-separated into RUNNER_TEMP, where the delivery stages them beside the
// writer's paths (docs/platform/sync/writer.md, Migrations; docs/platform/sync/operator.md, "The after-sync command").

import { readFileSync, writeFileSync } from "node:fs";

/** The paths a runner's stdout names, once each; blank lines dropped, CRLF tolerated (bun writes it under a PTY). */
export function pathsOf(stdout: string): string[] {
  return [...new Set(stdout.split(/\r?\n/).filter((path) => path !== ""))];
}

/** NUL-separated, as every runner writes its list. */
export function writePathList(file: string, paths: readonly string[]): void {
  writeFileSync(file, paths.map((path) => `${path}\0`).join(""));
}

/** The list back, as the runner wrote it. */
export function readPathList(file: string): string[] {
  return readFileSync(file, "utf-8")
    .split("\0")
    .filter((path) => path !== "");
}
