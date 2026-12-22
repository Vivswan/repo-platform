#!/usr/bin/env bun
// Runs the target's own after-sync command, the registration's `after_sync`, in the target checkout once the writer has
// written (docs/platform/sync/operator.md, "The after-sync command"). The command's stdout is the checkout-relative paths
// it wrote, one per line, a rung's contract: their list goes to $RUNNER_TEMP/after-sync.txt, which the delivery stages
// beside the writer's paths. This script's own stdout is the report's "After sync" section, which the step appends to the
// writer's log. The command's stderr goes to $RUNNER_TEMP/after-sync.log, never into the report; a failing command has it
// echoed into the writer's log the failure report quotes, and ends the step with its exit.
//
// Usage: bun .github/scripts/sync/after_sync.ts <checkout>

import { writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, requireEnv } from "../shared/gha.ts";
import { codeSpan } from "../shared/markdown_code.ts";
import { capture, type RunResult } from "../shared/proc.ts";
import { pathsOf, readPathList, writePathList } from "./path_list.ts";
import { readRegistration } from "./writer/registration.ts";

/** The command's list in RUNNER_TEMP, which the delivery stages. */
export const AFTER_SYNC_FILE = "after-sync.txt";

/** The command's stderr in RUNNER_TEMP, kept out of the report. */
export const AFTER_SYNC_LOG = "after-sync.log";

/** The heading of the report section this script appends. */
export const AFTER_SYNC_HEADING = "### After sync";

/** An install over a cold clone can take minutes; the job's own timeout is the ceiling above this. */
export const AFTER_SYNC_BOUND_MS = 600_000;

/** The command's list, as the runner wrote it. */
export function readAfterSync(runnerTemp: string): string[] {
  return readPathList(join(runnerTemp, AFTER_SYNC_FILE));
}

/** The report's section for a command that ran: what it wrote, or that it wrote nothing. */
export function afterSyncSection(command: string, written: readonly string[]): string {
  const lines = [AFTER_SYNC_HEADING, ""];
  if (written.length === 0) {
    lines.push(`${codeSpan(command)} wrote nothing.`);
  } else {
    lines.push(`${codeSpan(command)} wrote:`, "", ...written.map((path) => `- ${codeSpan(path)}`));
  }
  return `${lines.join("\n")}\n`;
}

/** The command's run, or null when it could not start (an executable the checkout's PATH does not have). */
function ran(command: string, checkout: string): RunResult | null {
  try {
    return capture(command.split(" "), { cwd: checkout, timeoutMs: AFTER_SYNC_BOUND_MS });
  } catch (error) {
    console.error(
      `the after-sync command ${command} could not start: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/** Why a finished run failed, or null when it succeeded. */
function failure(run: RunResult): string | null {
  if (run.timedOut) return `did not finish within ${AFTER_SYNC_BOUND_MS / 1000} s`;
  if (run.exitCode !== 0) return `exited with ${run.exitCode}`;
  return null;
}

function main(argv: string[]): number {
  const [checkout] = argv;
  if (checkout === undefined) fail("usage: bun .github/scripts/sync/after_sync.ts <checkout>");
  const runnerTemp = requireEnv("RUNNER_TEMP");
  const command = readRegistration(checkout).after_sync;
  if (command === undefined) {
    writePathList(join(runnerTemp, AFTER_SYNC_FILE), []);
    return 0;
  }

  const run = ran(command, resolve(checkout));
  if (run === null) return 1;
  writeFileSync(join(runnerTemp, AFTER_SYNC_LOG), run.stderr);
  const failed = failure(run);
  if (failed !== null) {
    writeSync(2, run.stderr === "" || run.stderr.endsWith("\n") ? run.stderr : `${run.stderr}\n`);
    console.error(`the after-sync command ${command} ${failed}`);
    return run.exitCode;
  }

  const written = pathsOf(run.stdout);
  writePathList(join(runnerTemp, AFTER_SYNC_FILE), written);
  writeSync(1, `\n${afterSyncSection(command, written)}`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
