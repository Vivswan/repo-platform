// The fleet layers through the writer's own loader and fold: the facts GitHub leaves to this checkout (an unpinned
// required check, security_and_analysis on a private repository), the fold dialect on synthetic layers, and the
// cross-file contracts with fleet-release.yml and reusable-site.yml. The overlay's place in the fold is settings_entry.test.ts's.

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { CHECK_NAME } from "../../../.github/scripts/shared/all_green.ts";
import {
  foldSettings,
  GITHUB_ACTIONS_APP_ID,
  layerConfig,
  layerPaths,
  loadLayer,
  loadOverrideLayer,
  readFleetLayer,
  readLayer,
  type SettingsDoc,
  sectionEntries,
} from "../../../.github/scripts/sync/writer/settings_layers";

import { parseFilesConfig } from "../../../actions/plan/files_config.ts";
import type { Selection } from "../../../actions/shared/selection.ts";
import { shippedSource } from "../../shared/shipped_source.ts";
import { tempDirs } from "../../shared/temp_dir";

const temp = tempDirs();
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const TREE = join(REPO_ROOT, "files");
const OVERRIDE = join(TREE, "settings/override.yml");
const FILES = parseFilesConfig(readFileSync(join(REPO_ROOT, "files.yml"), "utf-8"));
const CONFIG = layerConfig(FILES);

function selection(overrides: Partial<Selection> = {}): Selection {
  return { modules: [], private: false, ...overrides };
}

// The fleet layers a selection stacks, as renderSettings reads them below the overlay and the override, and their fold.

const fleetLayers = (s: Selection) =>
  layerPaths(CONFIG, s).map((rel) => loadLayer(join(TREE, rel)));
const fleetFold = (s: Selection): SettingsDoc => {
  const folded = foldSettings(fleetLayers(s), "the fleet layers");
  if ("refused" in folded) throw new Error(folded.refused);
  return folded.settings;
};
const rulesets = (s: Selection) => sectionEntries(fleetFold(s), "rulesets");

describe("the Actions grant", () => {
  type Step = { uses?: string; with?: Record<string, unknown> };
  const RELEASE_WORKFLOW = join(REPO_ROOT, ".github/workflows/fleet-release.yml");
  const releasePleaseSteps = (): Step[] =>
    Object.values(
      (
        parseYaml(readFileSync(RELEASE_WORKFLOW, "utf-8")) as {
          jobs: Record<string, { steps: Step[] }>;
        }
      ).jobs,
    )
      .flatMap((job) => job.steps)
      .filter((step) => step.uses?.startsWith("googleapis/release-please-action@"));

  // Cross-file with fleet-release.yml and the skeleton: the propose step opens the release PR with github.token, and
  // the post-green caller's ceiling lets every repository's hook open one with it. GitHub refuses both without the
  // flag, so the baseline grants it to every selection, release-please or not.
  test("the release leg and the post-green ceiling open pull requests with github.token, so every selection grants the flag", () => {
    const proposing = releasePleaseSteps().filter(
      (step) => step.with?.["skip-github-pull-request"] !== true,
    );
    const skeleton = parseYaml(shippedSource("files/base/.github/workflows/ci.yml")) as {
      jobs: Record<string, { permissions?: Record<string, string> }>;
    };
    const selections = [
      selection({ modules: ["release-please"] }),
      selection({ modules: ["bun", "pr-title"] }),
      selection(),
      selection({ private: true }),
    ];
    expect({
      token: proposing.map((step) => step.with?.token),
      hookCeiling: skeleton.jobs["post-green"].permissions?.["pull-requests"],
      granted: selections.map((s) => fleetFold(s).actions),
    }).toEqual({
      token: ["${{ github.token }}"],
      hookCeiling: "write",
      granted: selections.map(() => ({ can_approve_pull_request_reviews: true })),
    });
  });
});

// GitHub fact: a required context without integration_id is satisfied by any app or commit status of that name.
// loadOverrideLayer enforces the pin for the override alone, so the module's own ruleset is pinned here, whole.
test.each([false, true])(
  "the pr-title module's required check is pinned to the Actions app (private: %p)",
  (isPrivate) => {
    expect(
      rulesets(selection({ modules: ["pr-title"], private: isPrivate })).find(
        (r) => r.name === "pr-title",
      ),
    ).toEqual({
      name: "pr-title",
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            do_not_enforce_on_create: true,
            required_status_checks: [
              { context: "pr-title", integration_id: GITHUB_ACTIONS_APP_ID },
            ],
          },
        },
      ],
      bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
    });
  },
);

// GitHub fact: a required context without integration_id is satisfied by any app or commit status of that name.
// loadOverrideLayer enforces the pin for the override alone, so every module layer's required check is judged here.
test("every required check a fleet layer declares is pinned to the Actions app", () => {
  const everyModule = Object.keys(CONFIG.modules);
  const stacks = [false, true].map((isPrivate) =>
    layerPaths(CONFIG, { modules: everyModule, private: isPrivate }),
  );
  const checks = [...new Set(stacks.flat())].flatMap((rel) =>
    sectionEntries(loadLayer(join(TREE, rel)).doc, "rulesets").flatMap((ruleset) =>
      ((ruleset.rules ?? []) as { type: string; parameters?: Record<string, unknown> }[])
        .filter((rule) => rule.type === "required_status_checks")
        .flatMap(
          (rule) =>
            (
              rule.parameters as {
                required_status_checks: { context: string; integration_id?: number }[];
              }
            ).required_status_checks,
        ),
    ),
  );
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.map((check) => check.integration_id)).toEqual(
    checks.map(() => GITHUB_ACTIONS_APP_ID),
  );
});

describe("the managed rulesets", () => {
  const CODEQL_MODULES = ["bun", "uv"];
  const codeQuality = { type: "code_quality", parameters: { severity: "warnings" } };
  const copilotReview = {
    type: "copilot_code_review",
    parameters: { review_on_push: true, review_draft_pull_requests: true },
  };
  // The fleet's high-or-critical bar: a non-security warning or a medium security alert never blocks a merge.
  const codeScanning = {
    type: "code_scanning",
    parameters: {
      code_scanning_tools: [
        {
          tool: "CodeQL",
          security_alerts_threshold: "high_or_higher",
          alerts_threshold: "errors",
        },
      ],
    },
  };
  const mainRuleset = (s: Selection) => rulesets(s).find((r) => r.name === "main");

  // The rulesets these layers emit, whole: GitHub enum values render fine and 422 at apply time, so parameters
  // are pinned, not types, and a module's own ruleset is pinned entire (its enforcement included: release tags
  // are immutable because this rule is active, and a disabled one renders and applies fine). The protection
  // rules live in the override, which merges above.
  test.each<{
    reason: string;
    selection: Selection;
    names: string[];
    main: unknown[] | undefined;
    others?: Record<string, unknown>[];
  }>([
    {
      reason: "a bare public selection: code_quality and the Copilot auto-request alone",
      selection: selection(),
      names: ["main"],
      main: [codeQuality, copilotReview],
    },
    {
      reason: "a private selection declares no ruleset in these layers",
      selection: selection({ private: true }),
      names: [],
      main: undefined,
    },
    {
      reason: "a public toolchain without CodeQL renders no code_scanning",
      selection: selection({ modules: ["rust"] }),
      names: ["main"],
      main: [codeQuality, copilotReview],
    },
    ...CODEQL_MODULES.map((module) => ({
      reason: `a public ${module} repository gets the CodeQL rule with the exact threshold tuple`,
      selection: selection({ modules: [module] }),
      names: ["main"],
      main: [codeQuality, copilotReview, codeScanning],
    })),
    ...CODEQL_MODULES.map((module) => ({
      reason: `a private ${module} repository gets no CodeQL rule`,
      selection: selection({ modules: [module], private: true }),
      names: [],
      main: undefined,
    })),
    {
      reason: "two CodeQL toolchains select the one CodeQL layer, so code_scanning renders once",
      selection: selection({ modules: ["bun", "uv"] }),
      names: ["main"],
      main: [codeQuality, copilotReview, codeScanning],
    },
    {
      reason: "release-please adds the whole release-tags ruleset, active, admins bypassing",
      selection: selection({ modules: ["release-please"] }),
      names: ["main", "release-tags"],
      main: [codeQuality, copilotReview],
      others: [
        {
          name: "release-tags",
          target: "tag",
          enforcement: "active",
          conditions: { ref_name: { include: ["v*"], exclude: [] } },
          rules: [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "update" }],
          bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }],
        },
      ],
    },
  ])("$reason", ({ selection: s, names, main, others }) => {
    expect(rulesets(s).map((r) => r.name)).toEqual(names);
    expect(mainRuleset(s)?.rules).toEqual(main);
    expect(rulesets(s).filter((r) => r.name !== "main")).toEqual(others ?? []);
  });

  // Cross-file with files.yml's modules block: a toolchain that gains codeql_languages joins the CodeQL layer's
  // selection, and the rows above must then cover it.
  test("the CodeQL rows above cover every module declaring codeql_languages", () => {
    expect(
      Object.entries(CONFIG.modules)
        .filter(([, data]) => data.codeql_languages !== undefined)
        .map(([name]) => name),
    ).toEqual(CODEQL_MODULES);
  });
});

// The render validates the fold of the layers with the overlay, and every
// overlay is a repository's; the fleet layers' own consistency, on every
// module subset and both visibilities with the override on top, is pinned
// here so a layer edit that only breaks some other selection is caught
// before a sync run holds that selection's rows.
test("the fleet layers with the override, for every module subset and visibility", () => {
  // Folded once per distinct layer stack: a module with no layer of its
  // own changes nothing, and the library judges every layer on every
  // fold, so the 1024 selections would cost the runner more than the
  // test bound for 128 distinct folds.
  const names = Object.keys(CONFIG.modules);
  const stacks = new Map<string, string[]>();
  for (let mask = 0; mask < 1 << names.length; mask++) {
    const modules = names.filter((_, index) => mask & (1 << index));
    for (const isPrivate of [false, true]) {
      const paths = layerPaths(CONFIG, { modules, private: isPrivate });
      stacks.set(paths.join(" "), paths);
    }
  }
  const override = loadOverrideLayer(OVERRIDE);
  for (const [stack, paths] of stacks) {
    const layers = paths.map((rel) => loadLayer(join(TREE, rel)));
    const folded = foldSettings([...layers, override], "the fleet fold");
    if ("refused" in folded) throw new Error(`${stack}: ${folded.refused}`);
  }
  expect(stacks.size).toBeGreaterThan(1);
});

describe("layerPaths", () => {
  // Cross-file with files.yml: declared order is fold order, and the CodeQL layer's place after every module layer
  // is what lets it win over any of them.
  test.each<{ reason: string; selection: Selection; paths: string[] }>([
    {
      reason: "a bare public selection is the baseline plus the public overlay",
      selection: selection(),
      paths: ["settings/baseline.yml", "settings/public.yml"],
    },
    {
      reason: "visibility picks exactly one fleet overlay",
      selection: selection({ private: true }),
      paths: ["settings/baseline.yml", "settings/private.yml"],
    },
    {
      reason: "the module layers in declared order, then the CodeQL layer",
      selection: selection({ modules: ["bun", "release-please"] }),
      paths: [
        "settings/baseline.yml",
        "settings/public.yml",
        "bun/settings.yml",
        "release-please/settings.yml",
        "settings/codeql-public.yml",
      ],
    },
    {
      reason: "a private CodeQL toolchain gets no CodeQL layer",
      selection: selection({ modules: ["uv"], private: true }),
      paths: ["settings/baseline.yml", "settings/private.yml", "uv/settings.yml"],
    },
    {
      reason: "a module with no layer files contributes none",
      selection: selection({ modules: ["custom-license"] }),
      paths: ["settings/baseline.yml", "settings/public.yml"],
    },
  ])("$reason", ({ selection: s, paths }) => {
    expect(layerPaths(CONFIG, s)).toEqual(paths);
  });
});

// The fail-closed distinction: a fleet layer is judged alone at load, an overlay only in its stack, since a
// `_remove` inside an entry needs a lower layer to act on; an all-comment overlay starter must read as an empty layer.
test("readLayer accepts a removal and empty documents; readFleetLayer refuses a removal with nothing below it", () => {
  expect(readLayer("", "here").doc).toEqual({});
  expect(readLayer("# nothing\n", "here").doc).toEqual({});
  const overlay = "labels: [{name: bug, _remove: true}]\n";
  expect(readLayer(overlay, "over").doc).toEqual({ labels: [{ name: "bug", _remove: true }] });
  expect(() => readFleetLayer(overlay, "fleet")).toThrow(
    'layer "fleet": labels[0] carries _remove: true, but no lower layer declares an entry under its key',
  );
});

// The library refuses the cycle as it parses, in its own words, so no layer exists to fold; its message reaches
// a repository's hold row, and a library bump that changes it goes red here.
test("readLayer refuses an alias naming its own ancestor at the parse", () => {
  expect(() => readLayer("repository: &r {self: *r}\n", "here")).toThrow(
    "here: alias *r refers back into the node its anchor &r opens (a YAML alias cycle), which no settings document can carry. An alias may only reference a completed node: write the value out again, or move the anchor to a sibling",
  );
});

describe("foldSettings", () => {
  const layer = (name: string, text: string) => readLayer(text, name);

  // The library boundary's messages reach a repository's hold row, so a library bump that changes them goes red
  // here. The tracking-labels layer is built in code and never passes readLayer, so it meets the judgment at the
  // fold, where a tuple the labels shape refuses must hold the row rather than render.
  test.each<{ reason: string; layer: ReturnType<typeof readLayer>; message: string }>([
    {
      reason: "a name-keyed section that is not a list of mappings",
      layer: layer("here", "labels: {bug: x}\n"),
      message: "here has malformed section entries: labels.entries: Invalid input: expected array",
    },
    {
      reason: "a ruleset rule without a type",
      layer: layer("here", "rulesets:\n  - name: main\n    rules: [{parameters: {}}]\n"),
      message:
        "here has malformed section entries: rulesets[0].rules[0]: type: Invalid input: expected string",
    },
    {
      reason: "a label without a name",
      layer: layer("here", "labels:\n  - {color: fff}\n"),
      message: "here has malformed section entries: labels[0].name: Invalid input: expected string",
    },
    {
      // A null is the empty state on GitHub, and a label description has none.
      reason: "a null on a field with no empty state",
      layer: layer("here", "labels: [{name: bug, color: d73a4a, description: null}]\n"),
      message: "here has malformed section entries: labels[0].description has no empty state",
    },
    {
      reason: "a null on a section the apply does not know",
      layer: layer("here", "labels_v2: null\n"),
      message: "here has malformed section entries: unknown top-level section: labels_v2",
    },
    {
      reason: "an underscore key outside the library's two directives (no private notes)",
      layer: layer("here", "_notes: {why: mine}\nrepository: {has_wiki: false}\n"),
      message: "here has malformed section entries: unknown underscore key: _notes",
    },
    {
      reason: "a layer built in code whose label color is not a string",
      layer: { name: "here", doc: { labels: [{ name: "t", color: 7 }] } },
      message: "here has malformed section entries: labels[0].color",
    },
  ])("refuses $reason, naming the layer", ({ layer: one, message }) => {
    expect(foldSettings([one], "f")).toEqual({
      refused: expect.stringContaining(message),
    });
  });

  test("a removal inside an entry drops the fleet's rule below it and never the override's, so a layer alone is never judged", () => {
    // `_remove: true` on a rule the fleet declared drops that rule; the override's rules append above the overlay
    // (docs/settings.md, "Apply semantics"). The marker never reaches the rendered document.
    const folded = foldSettings(
      [
        layer(
          "fleet",
          "rulesets: [{name: main, target: branch, rules: [{type: deletion}, {type: non_fast_forward}]}]\n",
        ),
        layer("overlay", "rulesets: [{name: main, rules: [{type: deletion, _remove: true}]}]\n"),
        layer("override", "rulesets: [{name: main, rules: [{type: required_linear_history}]}]\n"),
      ],
      "f",
    );
    expect(folded).toEqual({
      settings: {
        rulesets: {
          entries: [
            // The fold fills a ruleset's `enforcement: active` default, as it fills `_undeclared`.
            {
              name: "main",
              target: "branch",
              enforcement: "active",
              rules: [{ type: "non_fast_forward" }, { type: "required_linear_history" }],
            },
          ],
          _undeclared: "keep",
        },
      },
      yaml: expect.any(String),
    });
    expect(folded).not.toHaveProperty("refused");
    if ("yaml" in folded) expect(folded.yaml).not.toContain("_remove");
  });

  // The one pin of the merge dialect against the library: a semantic change in a bump would otherwise reach the
  // fleet as a rendered diff nobody reads as a dialect change.
  test("the dialect the fleet relies on: higher wins, null is the empty state, name-keyed unions merging field by field, rules append by type, and the override beats the overlay on every axis", () => {
    const folded = foldSettings(
      [
        layer(
          "base",
          [
            "repository: {has_issues: true, has_wiki: false}",
            "pages: {build_type: workflow}",
            "labels:",
            "  - {name: bug, color: d73a4a, description: base text}",
            "  - {name: dependencies, color: '0366d6'}",
            "rulesets:",
            "  - {name: main, target: branch, rules: [{type: deletion}, {type: required_status_checks, parameters: {do_not_enforce_on_create: true, strict_required_status_checks_policy: false, required_status_checks: []}}]}",
            "",
          ].join("\n"),
        ),
        layer(
          "over",
          [
            // has_wiki wins over the base; allow_merge_commit and the squash title meet the override.
            "repository: {has_wiki: true, description: mine, allow_merge_commit: true, squash_merge_commit_title: COMMIT_OR_PR_TITLE}",
            "labels:",
            "  - {name: Bug, color: '000000'}",
            "  - {name: extra, color: ffffff}",
            "rulesets:",
            "  - {name: main, enforcement: active, rules: [{type: required_status_checks, parameters: {strict_required_status_checks_policy: true, required_status_checks: []}}, {type: non_fast_forward}]}",
            "  - {name: tags, target: tag, rules: [{type: update}]}",
            "pages: null",
            "",
          ].join("\n"),
        ),
        layer(
          "override",
          [
            "repository: {allow_merge_commit: false, squash_merge_commit_title: PR_TITLE}",
            "rulesets: [{name: main, rules: [{type: required_linear_history}]}]",
            "",
          ].join("\n"),
        ),
      ],
      "the fold",
    );
    expect(folded).toEqual({
      settings: {
        repository: {
          has_issues: true,
          has_wiki: true,
          description: "mine",
          allow_merge_commit: false,
          squash_merge_commit_title: "PR_TITLE",
        },
        labels: {
          entries: [
            // The higher spelling and color win; the lower description the higher entry left unsaid survives.
            { name: "Bug", color: "000000", description: "base text" },
            { name: "dependencies", color: "0366d6" },
            { name: "extra", color: "ffffff" },
          ],
          _undeclared: "delete",
        },
        rulesets: {
          entries: [
            {
              name: "main",
              target: "branch",
              enforcement: "active",
              rules: [
                { type: "deletion" },
                {
                  type: "required_status_checks",
                  parameters: {
                    do_not_enforce_on_create: true,
                    strict_required_status_checks_policy: true,
                    required_status_checks: [],
                  },
                },
                { type: "non_fast_forward" },
                { type: "required_linear_history" },
              ],
            },
            { name: "tags", target: "tag", enforcement: "active", rules: [{ type: "update" }] },
          ],
          _undeclared: "keep",
        },
        // The higher null wins over the base's Pages block and is written as the empty state: disable Pages.
        pages: null,
      },
      yaml: expect.any(String),
    });
  });

  // A key-order change in the library would churn every settings.yml in the fleet; settings_entry.test.ts pins
  // determinism, this pins the bytes.
  test("the bytes are the apply's own canonical file: keys in schema order whatever the layers' order, the knob leading its wrapper, a null over nothing kept", () => {
    const folded = foldSettings(
      [
        layer(
          "base",
          "repository: {has_issues: true, has_wiki: false}\nlabels: [{name: bug, color: d73a4a}]\n",
        ),
        layer("over", "repository: {description: mine}\npages: null\n"),
      ],
      "the fold",
    );
    // `pages: null` met nothing below, so the bytes carry it for the apply to read (disable Pages).
    expect(folded).toEqual({
      settings: expect.any(Object),
      yaml: [
        "repository:",
        "  description: mine",
        "  has_issues: true",
        "  has_wiki: false",
        "labels:",
        "  _undeclared: delete",
        "  entries:",
        "    - name: bug",
        "      color: d73a4a",
        "pages: null",
        "",
      ].join("\n"),
    });
  });
});

// Shipped-tree policy pin: losing any of these silently weakens every managed repository.
test("the shipped override layer pins the whole protection policy", () => {
  const shipped = loadOverrideLayer(OVERRIDE);
  const rulesets = sectionEntries(shipped.doc, "rulesets");

  const main = rulesets.find((r) => r.name === "main");
  const mainRules = main?.rules as Record<string, unknown>[];
  // copilot_code_review is deliberately NOT here: it lives in the fleet
  // PUBLIC visibility overlay.
  expect(mainRules.map((r) => r.type).sort()).toEqual([
    "deletion",
    "non_fast_forward",
    "pull_request",
    "required_linear_history",
    "required_status_checks",
  ]);
  // Exactly one required context, all-green, pinned to the Actions app.
  const checks = mainRules.find((r) => r.type === "required_status_checks")?.parameters;
  expect(checks).toEqual({
    strict_required_status_checks_policy: false,
    do_not_enforce_on_create: true,
    required_status_checks: [{ context: CHECK_NAME, integration_id: GITHUB_ACTIONS_APP_ID }],
  });
  const pr = mainRules.find((r) => r.type === "pull_request")?.parameters as Record<
    string,
    unknown
  >;
  expect(pr.required_review_thread_resolution).toBe(true);
  expect(pr.require_code_owner_review).toBe(true);
  expect(pr.allowed_merge_methods).toEqual(["squash"]);
  // Admins keep a bypass so direct pushes to main still work.
  expect(main?.bypass_actors).toEqual([
    { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
  ]);

  const nonBypassable = rulesets.find((r) => r.name === "non-bypassable");
  expect(nonBypassable).toBeDefined();
  const nonBypassableRules = (nonBypassable?.rules ?? []) as Record<string, unknown>[];
  expect(nonBypassableRules.map((r) => r.type).sort()).toEqual([
    "deletion",
    "required_linear_history",
  ]);
  // Declared EMPTY on purpose: the empty list is what heals an
  // out-of-band bypass.
  expect(nonBypassable?.bypass_actors).toEqual([]);

  const repository = (shipped.doc as Record<string, unknown>).repository as Record<string, unknown>;
  expect(repository.allow_merge_commit).toBe(false);
  expect(repository.allow_rebase_merge).toBe(false);
  expect(repository.allow_squash_merge).toBe(true);
  expect(repository.squash_merge_commit_title).toBe("PR_TITLE");
});

test("an override that drops a required check or its Actions pin is refused", () => {
  // Dropping the context un-gates every managed repository at once, and
  // an unpinned entry lets any app satisfy the context by name.
  const shipped = () => parseYaml(readFileSync(OVERRIDE, "utf-8")) as Record<string, unknown>;
  const checksParams = (doc: Record<string, unknown>) => {
    const main = sectionEntries(doc, "rulesets").find((r) => r.name === "main") as
      | { rules: Record<string, unknown>[] }
      | undefined;
    return main?.rules.find((r) => r.type === "required_status_checks")?.parameters as {
      required_status_checks: { context: string; integration_id?: number }[];
    };
  };
  const load = (doc: Record<string, unknown>) => {
    const file = join(temp.dir("override-"), "override.yml");
    writeFileSync(file, stringifyYaml(doc));
    return loadOverrideLayer(file);
  };

  // The shipped file itself passes.
  expect(() => load(shipped())).not.toThrow();

  const dropped = shipped();
  const params = checksParams(dropped);
  params.required_status_checks = params.required_status_checks.filter(
    (entry) => entry.context !== CHECK_NAME,
  );
  expect(() => load(dropped)).toThrow(`must require the ${CHECK_NAME} status check`);

  const unpinned = shipped();
  delete checksParams(unpinned).required_status_checks[0].integration_id;
  expect(() => load(unpinned)).toThrow("must pin integration_id");

  // A malformed (non-mapping) entry must be refused, never silently
  // dropped into the settings apply.
  const malformed = shipped();
  (checksParams(malformed).required_status_checks as unknown[]).push("all-green");
  expect(() => load(malformed)).toThrow("is not a mapping");
});

describe("what the six layers emit for a rule the fleet stopped declaring", () => {
  // The apply upserts a declared ruleset with a FULL-PAYLOAD PUT, and the
  // dialect's rule APPEND runs between LAYERS, never against live state,
  // so no live rule can survive its absence here. A private repository's
  // overlay can still declare a copilot_code_review rule: the starter
  // declares no ruleset, so the rule leaves the payload only once the
  // overlay stops carrying it.
  const privateFleet = fleetLayers({ modules: [], private: true });
  const mainRuleTypes = (overlayText: string) => {
    const folded = foldSettings(
      [...privateFleet, readLayer(overlayText, "r"), loadOverrideLayer(OVERRIDE)],
      "f",
    );
    if ("refused" in folded) throw new Error(folded.refused);
    const main = sectionEntries(folded.settings, "rulesets").find((r) => r.name === "main");
    return ((main?.rules ?? []) as Record<string, unknown>[]).map((r) => r.type);
  };

  const STARTER = 'repository:\n  description: "x"\n  topics: []\n  private: true\n';
  const REPO_RULE = `${STARTER}rulesets:\n  - name: main\n    rules:\n      - type: copilot_code_review\n        parameters:\n          review_on_push: true\n`;

  test("the starter leaves it out of the emitted main ruleset; an overlay declaring it keeps it, BELOW the override", () => {
    // Both full lists: the negative half alone would also pass for an
    // EMPTY rules list. The overlay rule's leading position pins that it
    // sits below the override's, which append after it.
    const OVERRIDE_MAIN = [
      "deletion",
      "non_fast_forward",
      "required_linear_history",
      "required_status_checks",
      "pull_request",
    ];
    expect(mainRuleTypes(STARTER)).toEqual(OVERRIDE_MAIN);
    expect(mainRuleTypes(REPO_RULE)).toEqual(["copilot_code_review", ...OVERRIDE_MAIN]);
  });
});

describe("the managed repository block", () => {
  // The baseline's repository block. Identity keys (description, topics,
  // private) are absent on purpose: they live in the overlay, and
  // an exact block proves the absence.
  const baselineRepository = {
    has_issues: true,
    has_wiki: false,
    has_projects: false,
    has_discussions: false,
    default_branch: "main",
    delete_branch_on_merge: true,
    allow_update_branch: true,
    enable_automated_security_fixes: true,
  };

  test.each([
    {
      reason: "public repos get security_and_analysis on top of the baseline block",
      selection: selection(),
      repository: {
        ...baselineRepository,
        security_and_analysis: {
          secret_scanning: { status: "enabled" },
          secret_scanning_push_protection: { status: "enabled" },
        },
      },
    },
    {
      // Private repos without Advanced Security 422 on those keys.
      reason: "private repos get the baseline block alone",
      selection: selection({ private: true }),
      repository: baselineRepository,
    },
  ])("$reason", ({ selection: s, repository }) => {
    expect(fleetFold(s).repository).toEqual(repository);
  });
});

describe("the github-pages environment", () => {
  const SITE_WORKFLOW = join(REPO_ROOT, ".github/workflows/reusable-site.yml");
  const deployEnvironments = (): string[] =>
    Object.values(
      (
        parseYaml(readFileSync(SITE_WORKFLOW, "utf-8")) as {
          jobs: Record<string, { environment?: { name: string } }>;
        }
      ).jobs,
    ).flatMap((job) => (job.environment ? [job.environment.name] : []));

  // Cross-file with reusable-site.yml: the deploy job runs inside this environment, where a hand-added
  // required-reviewers rule parks every deploy, so the module that arms the leg declares the environment reviewer-free.

  test("the site leg deploys into github-pages, so selecting site declares it with no reviewers", () => {
    const declared = fleetFold(selection({ modules: ["site"] })).environments as {
      name: string;
      reviewers: unknown[];
    }[];
    expect(declared.map((environment) => [environment.name, environment.reviewers])).toEqual(
      deployEnvironments().map((name) => [name, []]),
    );
  });

  // The library once replaced `environments` wholesale across layers, so a repository declaring its own environment
  // dropped the fleet's; the fold now unions them by name, and the declaration survives the overlay.
  test("a repository overlay declaring its own environment keeps github-pages beside it", () => {
    const overlay = readLayer("environments:\n  - name: mine\n    wait_timer: 5\n", "overlay");
    const folded = foldSettings([...fleetLayers(selection({ modules: ["site"] })), overlay], "f");
    if ("refused" in folded) throw new Error(folded.refused);
    expect(folded.settings.environments).toEqual([
      ...(fleetFold(selection({ modules: ["site"] })).environments as unknown[]),
      { name: "mine", wait_timer: 5 },
    ]);
  });

  test("a selection without site declares no environments, so the live ones stay as they are", () => {
    expect(fleetFold(selection({ modules: ["bun", "pr-title"] })).environments).toBeUndefined();
  });

  // GitHub accepts the environment and its branch policy on a private repository and refuses the reviewer-rule keys
  // there (422, "ensure the billing plan supports the required reviewers protection rule"): the apply failed a private
  // site repository on them every run.
  test("a private site repository declares the environment's branch policy and no reviewer rule; both keep the Pages build type", () => {
    const site = (isPrivate: boolean) =>
      fleetFold(selection({ modules: ["site"], private: isPrivate }));
    const [onPublic, onPrivate] = [site(false), site(true)];
    const environment = (fold: SettingsDoc) =>
      (fold.environments as Record<string, unknown>[]).find((e) => e.name === "github-pages");
    const policy = {
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      deployment_branch_policies: { _undeclared: "delete", entries: [{ name: "main" }] },
    };
    const reviewerRule = { reviewers: [], wait_timer: 0, prevent_self_review: false };

    expect([onPublic.pages, onPrivate.pages]).toEqual([
      { build_type: "workflow" },
      { build_type: "workflow" },
    ]);
    expect(environment(onPublic)).toEqual({ name: "github-pages", ...reviewerRule, ...policy });
    expect(environment(onPrivate)).toEqual({ name: "github-pages", ...policy });
  });
});
