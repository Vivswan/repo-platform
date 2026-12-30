// Dependabot bumps a pin in every workflow its scan reaches, and the managed-files check holds a managed workflow to
// the platform's render: a bump there stays red until the sync writes the same pin. So the shipped dependabot.yml keeps
// the fleet's scan off the managed workflows, and the root one keeps this repository's off the managed root copies.
// Those pins move with the platform alone (docs/toolchains.md, "The pins"). What would drift silently: a managed
// workflow files.yml gains that a list does not name (a fleet repository's Dependabot opens a red bump against it), or
// an action only a managed workflow pins, with no site this repository's own Dependabot reaches, so it never moves.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseFilesConfig } from "../../actions/plan/files_config";
import { PLATFORM_SLUG } from "../../actions/shared/platform";
import { REPO_ROOT } from "../shared/action_step";
import { MANAGED_ROOT_COPIES, MANIFESTS, OWN_ROOT_WORKFLOWS } from "../shared/pin_sites";
import { shippedSource } from "../shared/shipped_source";
import { declaredUsesPins } from "../shared/uses_pins";

/** The managed workflows files.yml ships, whichever module selects each, with the source under files/ it is written from. */
const MANAGED_WORKFLOWS = parseFilesConfig(read("files.yml"))
  .files.filter((entry) => entry.class === "managed" && entry.path.startsWith(".github/workflows/"))
  .map((entry) => {
    if (!("source" in entry) || typeof entry.source !== "string") {
      throw new Error(`${entry.path}: a managed workflow is written from a file under files/`);
    }
    return { path: entry.path, source: `files/${entry.source}` };
  })
  .sort((a, b) => a.path.localeCompare(b.path));

interface Update {
  "package-ecosystem": string;
  "exclude-paths"?: string[];
}

/** A file of this checkout, by its path from the repository root. */
function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf-8");
}

/** The github-actions update's `exclude-paths` in a dependabot.yml, sorted, or undefined when it sets none. */
function actionsExcludes(text: string): string[] | undefined {
  const doc = parseYaml(text) as { updates: Update[] };
  const update = doc.updates.find((entry) => entry["package-ecosystem"] === "github-actions");
  return update?.["exclude-paths"]?.toSorted();
}

describe("Dependabot's github-actions scan leaves the workflows the sync writes alone", () => {
  test("the shipped dependabot.yml excludes every managed workflow files.yml ships, and no other path", () => {
    expect(MANAGED_WORKFLOWS.length).toBeGreaterThan(0);
    expect(actionsExcludes(shippedSource("files/base/.github/dependabot.yml"))).toEqual(
      MANAGED_WORKFLOWS.map((workflow) => workflow.path),
    );
  });

  test("this repository's dependabot.yml excludes every managed root copy, and no other path", () => {
    expect(MANAGED_ROOT_COPIES.length).toBeGreaterThan(0);
    expect(actionsExcludes(read(".github/dependabot.yml"))).toEqual(MANAGED_ROOT_COPIES);
  });

  // An excluded pin moves only where this repository's own Dependabot bumps it: a declaration in an own root workflow
  // or an action manifest. A commented example is no such site (tests/shared/uses_pins.test.ts).
  test("every third-party action a managed workflow pins is declared in an own root workflow or an action manifest", () => {
    const self = PLATFORM_SLUG.toLowerCase();
    const reached = new Set(
      [...OWN_ROOT_WORKFLOWS, ...MANIFESTS]
        .flatMap((rel) => declaredUsesPins(read(rel), rel))
        .map((pin) => pin.action.toLowerCase()),
    );
    const pins = MANAGED_WORKFLOWS.flatMap((workflow) =>
      declaredUsesPins(shippedSource(workflow.source), workflow.source),
    );

    expect(pins.length).toBeGreaterThan(0);
    expect(
      pins
        .filter(
          (pin) => pin.action.toLowerCase() !== self && !reached.has(pin.action.toLowerCase()),
        )
        .map((pin) => `${pin.file}: ${pin.action}`),
    ).toEqual([]);
  });
});
