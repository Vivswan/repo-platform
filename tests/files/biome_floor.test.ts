// The bun module ships the TypeScript lint floor as a managed biome.json over a repo-owned biome.local.jsonc starter,
// and holds a repository's biome and knip at the gate's versions (docs/toolchains.md, "The tool pins"). What would
// drift silently: an entry gone or misclassed in files.yml (the fleet keeps an old floor, green), the floor's $schema
// or a repository's devDependency parting from the action's pin (the incident: a fleet repository's pin test red on
// every sync that moved the floor, and a hand commit on each such PR), or the fleet's Dependabot bumping a pin alone.
//
// The root copies are not pinned here: this repository syncs itself after a merge, so a PR that moves an action's pin
// stays green until that sync writes the root. The writer runs over the real files.yml with every upstream file a stub.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SyncReport } from "../../.github/scripts/sync/writer/report.ts";
import { parseFilesConfig } from "../../actions/plan/files_config";
import { PLATFORM_SLUG } from "../../actions/shared/platform.ts";
import { boundedSpawnSync } from "../shared/bounded_spawn";
import type { LoopbackServer } from "../shared/loopback_server";
import { tempDirs } from "../shared/temp_dir";
import { spawnStubUpstream } from "../shared/upstream_server";

const temp = tempDirs();
const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const SYNC = join(REPO_ROOT, ".github/scripts/sync/writer/sync.ts");
const FILES_TREE = join(REPO_ROOT, "files");
const SHIPPED_FLOOR = readFileSync(join(FILES_TREE, "bun/biome.json"), "utf-8");
const SHIPPED_LOCAL = readFileSync(join(FILES_TREE, "bun/biome.local.jsonc"), "utf-8");
const LOCAL_EDIT = '// edited by the repository\n{ "formatter": { "lineWidth": 100 } }\n';

/** A repository's own copies of both tools, at versions the gate never ran. */
const STALE_MANIFEST =
  '{\n  "name": "demo",\n  "devDependencies": {\n    "@biomejs/biome": "0.0.0",\n    "knip": "0.0.0"\n  }\n}\n';

/** The one value each pin derives from: the action's dependency. */
const actionPin = (action: string, name: string): string =>
  (
    JSON.parse(readFileSync(join(REPO_ROOT, `actions/${action}/package.json`), "utf-8")) as {
      dependencies: Record<string, string>;
    }
  ).dependencies[name];
const BIOME = actionPin("biome", "@biomejs/biome");
const KNIP = actionPin("knip", "knip");

let upstream: LoopbackServer;
beforeAll(async () => {
  upstream = await spawnStubUpstream(
    parseFilesConfig(readFileSync(join(REPO_ROOT, "files.yml"), "utf-8")),
    temp.dir("biome-floor-upstream-"),
  );
});
afterAll(() => upstream.stop());

function registered(label: string, modules: string[]): string {
  const target = temp.dir(`biome-floor-${label}-`);
  writeFileSync(
    join(target, ".repo-platform.yml"),
    `modules: ${JSON.stringify(modules)}\nproject:\n  name: Demo\n  slug: demo\n  description: A demo\n`,
  );
  writeFileSync(join(target, "package.json"), STALE_MANIFEST);
  return target;
}

/** One writer run's hang bound. */
const SYNC_TIMEOUT_MS = 60_000;

function syncReport(target: string, repository = "owner/demo"): SyncReport {
  const summary = join(temp.dir("biome-floor-summary-"), "summary.json");
  const result = boundedSpawnSync(
    [
      "bun",
      SYNC,
      "--files",
      join(REPO_ROOT, "files.yml"),
      "--tree",
      FILES_TREE,
      "--target",
      target,
      "--build",
      "0".repeat(40),
      "--repository",
      repository,
      "--private",
      "false",
      "--upstream",
      upstream.host,
      "--summary",
      summary,
    ],
    { cwd: REPO_ROOT, timeoutMs: SYNC_TIMEOUT_MS },
  );
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
  return JSON.parse(readFileSync(summary, "utf-8")) as SyncReport;
}

/** The two paths' rows as `path: change`, from the `--summary` JSON: the Markdown report is for a reader, and its
 *  layout may move. */
function sync(target: string): string[] {
  return syncReport(target)
    .written.filter((row) => row.path === "biome.json" || row.path === "biome.local.jsonc")
    .map((row) => `${row.path}: ${row.change}`);
}

const landed = (target: string, name: string): string | null =>
  existsSync(join(target, name)) ? readFileSync(join(target, name), "utf-8") : null;

describe("the shipped biome pair", () => {
  test("selecting bun lands the managed floor byte-equal to the shipped file and the starter beside it; no module lands neither", () => {
    const bun = registered("bun", ["bun"]);
    const none = registered("none", []);
    expect({
      rows: sync(bun),
      floor: landed(bun, "biome.json"),
      local: landed(bun, "biome.local.jsonc"),
    }).toEqual({
      rows: ["biome.json: created", "biome.local.jsonc: created"],
      floor: SHIPPED_FLOOR.replace("{{biome_version}}", BIOME),
      local: SHIPPED_LOCAL,
    });
    expect({
      rows: sync(none),
      floor: landed(none, "biome.json"),
      local: landed(none, "biome.local.jsonc"),
    }).toEqual({
      rows: [],
      floor: null,
      local: null,
    });
  });

  test("a second sync leaves the repository's edited local layer alone and finds the floor unchanged", () => {
    const target = registered("resync", ["bun"]);
    sync(target);
    writeFileSync(join(target, "biome.local.jsonc"), LOCAL_EDIT);
    expect({ rows: sync(target), local: landed(target, "biome.local.jsonc") }).toEqual({
      rows: ["biome.json: unchanged", "biome.local.jsonc: unchanged"],
      local: LOCAL_EDIT,
    });
  });
});

describe("one version per tool", () => {
  const schemaVersion = (text: string): string | undefined =>
    /^https:\/\/biomejs\.dev\/schemas\/(.+)\/schema\.json$/.exec(
      (JSON.parse(text) as { $schema: string }).$schema,
    )?.[1];
  const devDependencies = (target: string): Record<string, string> =>
    (
      JSON.parse(landed(target, "package.json") ?? "{}") as {
        devDependencies: Record<string, string>;
      }
    ).devDependencies;

  test("one sync lands the floor's $schema and the repository's devDependencies at the actions' pins, and the fleet Dependabot ignores both", () => {
    const target = registered("pins", ["bun"]);
    const report = syncReport(target);
    const floor = landed(target, "biome.json") ?? "";
    // The shipped file spells no version of its own: a literal equal to today's pin would pass the rendered compare
    // and drift at the next bump.
    expect({
      shippedSpellsThePin: SHIPPED_FLOOR.includes(BIOME),
      schema: schemaVersion(floor),
      devDependencies: devDependencies(target),
      pins: report.pins,
      dependabot: (landed(target, ".github/dependabot.yml") ?? "").includes(
        '    ignore:\n      - dependency-name: "@biomejs/biome"\n      - dependency-name: "knip"\n',
      ),
    }).toEqual({
      shippedSpellsThePin: false,
      schema: BIOME,
      devDependencies: { "@biomejs/biome": BIOME, knip: KNIP },
      pins: [
        { path: "package.json", package: "@biomejs/biome", version: BIOME, change: "updated" },
        { path: "package.json", package: "knip", version: KNIP, change: "updated" },
      ],
      dependabot: true,
    });
  });

  // The platform syncs itself: its action manifests are where the pins are read from, and a validator run at an older
  // recorded commit would write that commit's pin back over a Dependabot bump of one. Any other repository's manifest
  // at the same path is a consumer like the rest (round-trip through the writer's own slug check, not its parameter).
  test("the action manifests are pinned in any repository but the platform itself", () => {
    const source = '{ "dependencies": { "@biomejs/biome": "0.0.0" } }\n';
    const consumer = registered("consumer", ["bun"]);
    const platform = registered("platform", ["bun"]);
    for (const target of [consumer, platform]) {
      mkdirSync(join(target, "actions/biome"), { recursive: true });
      writeFileSync(join(target, "actions/biome/package.json"), source);
    }
    const rows = (target: string, repository: string) =>
      syncReport(target, repository)
        .pins.filter((row) => row.path === "actions/biome/package.json")
        .map((row) => row.change);
    expect({
      consumer: rows(consumer, "octocat/tools"),
      platform: rows(platform, PLATFORM_SLUG.toUpperCase()),
      consumerManifest: landed(consumer, "actions/biome/package.json"),
      platformManifest: landed(platform, "actions/biome/package.json"),
    }).toEqual({
      consumer: ["updated"],
      platform: [],
      consumerManifest: source.replace("0.0.0", BIOME),
      platformManifest: source,
    });
  });
});
