// The sync holds a target's copy of each gate tool at the action's pin (docs/toolchains.md, "The tool pins"): the
// incident was a fleet repository's pin test going red on every sync that moved biome.json's $schema, and a hand
// commit on each such PR. What would drift silently: a manifest's layout, comments, or trailing commas (all of which
// bun reads) lost to a rewrite, a pin reaching a manifest under node_modules, a key added where none was declared, or
// a mention under another field (an override) rewritten along with the declaration.

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PackagePin } from "../../../.github/scripts/sync/writer/files_config.ts";
import { pinPackages } from "../../../.github/scripts/sync/writer/pin_packages.ts";
import { tempDirs } from "../../shared/temp_dir";

const temp = tempDirs();

const PINS: PackagePin[] = [
  {
    module: "bun",
    name: "@biomejs/biome",
    action: "biome",
    version: "2.0.0",
    source: "actions/biome/package.json",
  },
  {
    module: "bun",
    name: "knip",
    action: "knip",
    version: "6.0.0",
    source: "actions/knip/package.json",
  },
];

/** A root manifest in the layout bun writes, a tab-indented nested one, one with a comment and a trailing comma, one
 *  whose key is spelled with a JSON escape, and one behind a byte order mark: bun installs from every one of them. */
const ROOT =
  '{\n  "name": "demo",\n  "devDependencies": {\n    "@biomejs/biome": "0.0.0",\n    "knip": "^1.0.0"\n  }\n}\n';
const NESTED = '{\n\t"dependencies": { "knip":"4.0.0" }\n}\n';
const COMMENTED = '{\n  // the repository\'s note\n  "devDependencies": { "knip": "1.0.0", },\n}\n';
const ESCAPED = '{"devDependencies":{"kni\\u0070":"1.0.0"}}';
const MARKED = '\uFEFF{ "devDependencies": { "knip": "1.0.0" } }\n';
const OTHER = '{ "dependencies": { "zod": "4.0.0" } }\n';

function tree(files: Record<string, string>): string {
  const target = temp.dir("pin-packages-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(target, rel)), { recursive: true });
    writeFileSync(join(target, rel), text);
  }
  return target;
}

const read = (target: string, rel: string) => readFileSync(join(target, rel), "utf-8");

describe("pinPackages", () => {
  // The exempt path: the platform names its pins' own sources there when it syncs itself, so a validator run at an
  // older recorded commit does not write that commit's pin back over a Dependabot bump of the action's manifest.
  test("rewrites only the declared values, in place; a manifest without the key, one under node_modules, one that is not JSON, and an exempt path are untouched", () => {
    const target = tree({
      "package.json": ROOT,
      "pkg/package.json": NESTED,
      "noted/package.json": COMMENTED,
      "escaped/package.json": ESCAPED,
      "marked/package.json": MARKED,
      "actions/biome/package.json":
        '{ "dependencies": { "@biomejs/biome": "1.0.0", "knip": "1.0.0" } }\n',
      "other/package.json": OTHER,
      "node_modules/dep/package.json": '{ "dependencies": { "knip": "1.0.0" } }\n',
      "fixtures/broken/package.json": "not json\n",
    });
    const row = (path: string, name: string, version: string) => ({
      path,
      package: name,
      version,
      change: "updated" as const,
    });
    expect(pinPackages(target, PINS, new Set(["actions/biome/package.json"]))).toEqual([
      row("escaped/package.json", "knip", "6.0.0"),
      row("marked/package.json", "knip", "6.0.0"),
      row("noted/package.json", "knip", "6.0.0"),
      row("package.json", "@biomejs/biome", "2.0.0"),
      row("package.json", "knip", "6.0.0"),
      row("pkg/package.json", "knip", "6.0.0"),
    ]);
    expect({
      root: read(target, "package.json"),
      nested: read(target, "pkg/package.json"),
      noted: read(target, "noted/package.json"),
      escaped: read(target, "escaped/package.json"),
      marked: read(target, "marked/package.json"),
      exempt: read(target, "actions/biome/package.json"),
      other: read(target, "other/package.json"),
      installed: read(target, "node_modules/dep/package.json"),
      broken: read(target, "fixtures/broken/package.json"),
    }).toEqual({
      root: ROOT.replace('"0.0.0"', '"2.0.0"').replace('"^1.0.0"', '"6.0.0"'),
      nested: NESTED.replace('"4.0.0"', '"6.0.0"'),
      noted: COMMENTED.replace('"1.0.0"', '"6.0.0"'),
      escaped: ESCAPED.replace('"1.0.0"', '"6.0.0"'),
      marked: MARKED.replace('"1.0.0"', '"6.0.0"'),
      exempt: '{ "dependencies": { "@biomejs/biome": "1.0.0", "knip": "1.0.0" } }\n',
      other: OTHER,
      installed: '{ "dependencies": { "knip": "1.0.0" } }\n',
      broken: "not json\n",
    });
  });

  test("a second run finds every pin unchanged and writes nothing; no pins means no rows", () => {
    const target = tree({ "package.json": ROOT });
    pinPackages(target, PINS);
    const once = read(target, "package.json");
    expect(pinPackages(target, PINS).map((row) => row.change)).toEqual(["unchanged", "unchanged"]);
    expect(read(target, "package.json")).toBe(once);
    expect(pinPackages(target, [])).toEqual([]);
  });

  test("a package declared under both fields is held under both, and a mention under another field is left as written", () => {
    const target = tree({
      "package.json":
        '{ "dependencies": { "knip": "1.0.0" }, "devDependencies": { "knip": "2.0.0" }, "overrides": { "knip": "1.0.0" } }\n',
    });
    expect(pinPackages(target, PINS)).toEqual([
      { path: "package.json", package: "knip", version: "6.0.0", change: "updated" },
    ]);
    expect(read(target, "package.json")).toBe(
      '{ "dependencies": { "knip": "6.0.0" }, "devDependencies": { "knip": "6.0.0" }, "overrides": { "knip": "1.0.0" } }\n',
    );
  });
});
