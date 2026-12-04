// The delivery refreshes the bun.lock beside each manifest the writer pinned, so the sync commit never carries a
// package.json its frozen install would refuse. What would drift silently: a nested manifest refreshing a lock of its
// own where the workspace root's is the one bun reads (so the root lock changed and went unstaged), one lock refreshed
// per manifest under it, a manifest with no lock asked for one, or a bun release whose --lockfile-only installs or
// runs a script.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { capture } from "../../.github/scripts/shared/proc.ts";
import { refreshLockfiles } from "../../.github/scripts/sync/lockfiles.ts";
import { buildReport, type SyncReport } from "../../.github/scripts/sync/writer/report.ts";
import { tempDirs } from "../shared/temp_dir";

const temp = tempDirs();

function tree(files: Record<string, string>): string {
  const target = temp.dir("lockfiles-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(target, rel)), { recursive: true });
    writeFileSync(join(target, rel), text);
  }
  return target;
}

function summary(pins: SyncReport["pins"]): SyncReport {
  return buildReport({
    build: "0".repeat(40),
    modules: ["bun"],
    private: false,
    written: [],
    templates: {},
    replaced: [],
    retired: [],
    notes: [],
    mirrors: [],
    pins,
  });
}

const updated = (path: string): SyncReport["pins"][number] => ({
  path,
  package: "knip",
  version: "6.0.0",
  change: "updated",
});

/** A runner that records each call as its label and argv, answering `ok` to every one. */
function recorder(): { calls: string[][]; run: (argv: string[], label: string) => { ok: true } } {
  const calls: string[][] = [];
  const run = (argv: string[], label: string): { ok: true } => {
    calls.push([label, ...argv]);
    return { ok: true };
  };
  return { calls, run };
}

describe("refreshLockfiles", () => {
  test("one resolve under each updated manifest's nearest lock, with the delivery's own bun, and every lock above the manifest staged; an unchanged pin asks nothing", () => {
    const target = tree({
      "bun.lock": "",
      "package.json": "{}",
      "pkg/package.json": "{}",
      "sub/bun.lock": "",
      "sub/package.json": "{}",
    });
    const { calls, run } = recorder();
    const refreshed = refreshLockfiles(
      summary([
        updated("pkg/package.json"),
        updated("package.json"),
        updated("sub/package.json"),
        { ...updated("sub/package.json"), change: "unchanged" },
      ]),
      target,
      run,
    );
    const argv = (dir: string) => [
      "bun install --lockfile-only",
      process.execPath,
      "install",
      "--lockfile-only",
      "--cwd",
      join(target, dir),
    ];
    expect({ refreshed, calls }).toEqual({
      refreshed: { locks: ["bun.lock", "sub/bun.lock"] },
      calls: [argv(""), argv("sub")],
    });

    const member = tree({
      "bun.lock": "",
      "packages/a/bun.lock": "",
      "packages/a/package.json": "{}",
    });
    const workspace = recorder();
    expect(
      refreshLockfiles(summary([updated("packages/a/package.json")]), member, workspace.run),
    ).toEqual({ locks: ["bun.lock", "packages/a/bun.lock"] });
    expect(workspace.calls.map((call) => call.at(-1))).toEqual([join(member, "packages/a")]);

    const quiet = recorder();
    const unchanged = { ...updated("package.json"), change: "unchanged" as const };
    expect(refreshLockfiles(summary([unchanged]), target, quiet.run)).toEqual({ locks: [] });
    expect(quiet.calls).toEqual([]);
  });

  test("a manifest no lock covers is left to its package.json alone; a failed resolve names the lock and stops", () => {
    const bare = tree({ "package.json": "{}" });
    const { calls, run } = recorder();
    expect(refreshLockfiles(summary([updated("package.json")]), bare, run)).toEqual({ locks: [] });
    expect(calls).toEqual([]);

    const locked = tree({
      "bun.lock": "",
      "package.json": "{}",
      "sub/bun.lock": "",
      "sub/package.json": "{}",
    });
    const refusing: string[] = [];
    const failed = refreshLockfiles(
      summary([updated("package.json"), updated("sub/package.json")]),
      locked,
      (argv) => {
        refusing.push(argv.at(-1) ?? "");
        return { ok: false };
      },
    );
    expect({ failed, refusing }).toEqual({
      failed: { failed: "bun.lock" },
      refusing: [join(locked, "")],
    });
  });

  // bun's own flag, run for real against the registry: a release that changed what --lockfile-only does (installing,
  // running a lifecycle script, leaving the lock stale) would pass the recorded rows above. The manifest's preinstall
  // and postinstall exit nonzero, so a bun that ran either would fail the resolve. The package is the smallest the
  // fleet gate pins; its platform binaries are optional dependencies the resolve lists without fetching.
  test("the refreshed lock names the pinned version, no script runs, and no node_modules is installed", () => {
    const manifest = (version: string) =>
      `{ "name": "demo", "scripts": { "preinstall": "exit 7", "postinstall": "exit 7" }, "devDependencies": { "@biomejs/biome": "${version}" } }\n`;
    const target = tree({ "package.json": manifest("2.6.8") });
    const resolved = capture([process.execPath, "install", "--lockfile-only", "--cwd", target]);
    expect(resolved.exitCode).toBe(0);
    expect(readFileSync(join(target, "bun.lock"), "utf-8")).toContain('"@biomejs/biome@2.6.8"');

    writeFileSync(join(target, "package.json"), manifest("2.6.9"));
    const refreshed = refreshLockfiles(summary([updated("package.json")]), target, (argv) => {
      return { ok: capture(argv).exitCode === 0 };
    });
    const lock = readFileSync(join(target, "bun.lock"), "utf-8");
    expect({
      refreshed,
      names: lock.includes('"@biomejs/biome@2.6.9"'),
      stale: lock.includes("2.6.8"),
      installed: existsSync(join(target, "node_modules")),
    }).toEqual({ refreshed: { locks: ["bun.lock"] }, names: true, stale: false, installed: false });
  });
});
