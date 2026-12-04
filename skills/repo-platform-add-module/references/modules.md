# Per-module reference: files, keys, companion steps, removal

The roster and every file are in the platform's `files.yml`; the module docs (`docs/modules/<module>.md` where one exists) are the depth. Managed files are rewritten on every sync, starters are written once and then repo-owned, split files carry the module's block inside their managed region.

## Base (every managed repo, no module needed)

- Managed: `.github/workflows/ci.yml` (the same file everywhere), `.github/workflows/auto-assign.yml`, `.github/instructions/review.instructions.md`, `.yamllint`, `.typography-allow`, `.github/settings.yml` (rendered from the fleet settings layers, the selected modules' layers, and the repo's overlay), `.github/repo-platform-manifest.json` (the record of what the platform wrote).
- Split: `.editorconfig`, `.gitattributes`, `.gitignore`, `.github/CODEOWNERS`, `AGENTS.md`, `LICENSE.md`. Managed with per-module blocks: `.github/dependabot.yml` (the github-actions ecosystem always).
- Starters: `checks.yml` (your CI jobs, called inside the all-green gate), `post-green.yml` (your green-gated work on a push to main), `release-gate.yml` (your release acceptance tests; the contract is the platform's docs/all-green.md), `update-release.yml` and `update-release-pr.yml` (the release hooks, called only with release-please), `copilot-setup-steps.yml`, `.gitleaks.toml`, `.github/actionlint.yaml`, `.github/settings.local.yml` (the repo's own settings overlay; edit it, never the rendered `.github/settings.yml`), `.github/actions/site-build/action.yml` (the site-build hook the `site` leg runs; a no-op until filled in).
- Settings are rendered into `.github/settings.yml` by the sync and applied by the platform for every registered repo; the labels a module needs land in the render with its selection.

## Toolchains: bun / uv / rust

- Managed: the version dotfile for bun (`.bun-version`, fleet-pinned) and bun's `biome.json`, the TypeScript lint floor (the platform's `docs/modules/typescript.md`; it extends `biome.local.jsonc`, so the floor cannot be lowered there); the Python lint floor for uv (`ruff.toml`, extending the repository's own `pyproject.toml`; the platform's docs/modules/python.md); the clippy thresholds for rust (`clippy.toml`, read by every crate under the root).
- Fleet CI on the floors: `biome` on a bun repo holding `biome.json` and `member-shape` on every bun repo; the `ruff` step on every uv repo, at a pinned ruff. Public repos with bun/uv: fleet CI runs CodeQL for their language.
- Held versions: a bun repo's own `@biomejs/biome` and `knip` in any `package.json` are written by the sync at the gate actions' pins, with the `bun.lock` refreshed in the same commit, and its Dependabot ignores both (the platform's `docs/modules/typescript.md`).
- Blocks: a gitignore section and a Toolchain section in `AGENTS.md` (split files), and a Dependabot ecosystem entry (the managed `.github/dependabot.yml`).
- Starter: bun's `biome.local.jsonc`, the repo's own biome layer (exclusions, formatter, extra rules, per-path overrides with reasons), an empty object until filled in; a repo with its own `biome.json` or `biome.jsonc` folds it in as the platform's `docs/modules/typescript.md` says. The `Cargo.toml` workspace root with the lint floor for rust, written only when absent.
- A starter is written once: an existing `checks.yml`, `.gitleaks.toml`, or `copilot-setup-steps.yml` does not gain a later toolchain's piece; add it by hand.
- Removal: the version dotfile, `ruff.toml`, and `biome.json` are retired, and the `biome`, `member-shape`, and `ruff` steps stand down; `biome.local.jsonc` stays (a starter), so a repo that keeps linting renames it to `biome.json` or extends it from one. The Dependabot label leaves the rendered `.github/settings.yml` once no selected toolchain carries it.

## autofix

- Managed: `.github/workflows/auto-fix.yml`, which calls the fleet's fix workflow on the `fix-lint` label and on pull request pushes.
- Starter: `.github/actions/autofix/action.yml`, the fix hook, seeded to fail until filled in: toolchain setup, the repository's own install, its own fixer. Input `event` (`label` or `push`); optional outputs `findings` and `subject`. It leaves the fixes in the work tree and never commits.
- Key: `autofix.label` (`paths`, optional `delete`), required; `autofix.push` (`on`, `paths`, optional `delete`), optional. Globs, read from the default branch.
- Rules: on the label a change outside the lists is dropped and named; on a push it refuses the whole fix. `.github/`, the registration, symbolic links, and submodules are never changed. The push is leased to the built sha.
- Companion: delete the repository's own `auto-format.yml` or fix workflow, its scripts, and its tests; the sync never deletes a repo-owned file.
- Removal: `auto-fix.yml` is retired; the hook stays (a starter).
- Depth: the platform's `docs/modules/autofix.md` (the hook contract, what the push refuses, the held run).

## site

- No file of its own. The deploy is the `site` leg of `ci.yml`: every main run whose gate passed (a push, the nightly schedule, a dispatch) builds ONE Pages site. It holds the repo-owned `.github/actions/site-build/action.yml` hook's output (the repository's website, at the root) and `docs/` (rendered under the fleet theme, at `/<site.path>/` beside a website, else at the root).
- PR check: fleet CI's `docs-check` job builds `docs/` strictly on every PR of a repo that has one, unless `site.path: null` turns the docs half off.
- The hook is a base starter every repository carries, seeded as a no-op (output `dist` empty: only the docs directory publishes, when there is one). Fill it in with the website's build: inputs `base-path` and `origin`, output `dist` naming the built directory. repo-platform's `docs/modules/site.md` has the contract and examples.
- Keys: `site.path` (URL segment the docs mount under beside a website; default `docs`; `null` turns the docs half off, for a website that renders `docs/` itself), `site.include` (extra trees rendered into the docs: `{path, mount, page}`, every entry naming its page file), `site.vars` (names of the repository variables the hook reads as environment values; none by default, never a secret), `labels.site` (link-rot tracking label; default `docs-link-rot`).
- Conventions: `docs/README.md` is the landing page and must exist when the repo has `docs/`; titles, order, and groups come from frontmatter and the landing's link table; links resolve inside `docs/` or are absolute.
- Companion: Pages is enabled by the module's settings layer on the next settings apply; before it, enable Pages with Source: GitHub Actions by hand.
- Removal: the leg skips; the hook stays (a starter); the live site stays until you turn Pages off.

## release-please

- Starters: `release-please-config.json`, `.release-please-manifest.json`. The hooks `update-release.yml` and `update-release-pr.yml` are base starters and run only when this module is selected.
- Managed: the release variant of `.typography-allow`. The `release`, `update-release`, `publish-release`, and `update-release-pr` legs of `ci.yml` run on a push to main once selected.
- Pipeline: `release` cuts a draft through release-please (the fleet-release workflow) -> the repo-owned `update-release.yml` hook, a placeholder until you add assets or notes -> `publish-release` (fleet-release-publish) attaches one `attestation.json` per release for a public repo with assets, publishes others unattested, and flips the draft live. `update-release-pr` calls the repo-owned hook for files that ride in the release commit.
- Gates: fleet CI's `release-pr` job runs on release-please PRs (branches `release-please--*`), freshness first, then health. The cut re-runs the health gate, and `release-override` on the release PR bypasses health alone; freshness heals instead of failing.

  | Gate             | Fails when                                                                                                                                                                                                                                                                                                                        |
  | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Freshness        | the base moved after the run's checkout, a merged release PR is still pending, GitHub refuses the merge (a conflict, a refused push), or the head stays unchanged after the update-branch wait; a PR behind its base first gets release-please's propose, then GitHub's update-branch only when the regenerated body is unchanged |
  | Health           | a tracking issue of a selected stream (`fuzzer`, `nightly`, `site`) is open                                                                                                                                                                                                                                                       |
  | Health           | a `release-blocker` issue is open                                                                                                                                                                                                                                                                                                 |
  | Health, advisory | never: an open Dependabot alert at high or critical is a warning on the run; an alerts endpoint the token cannot read fails the check                                                                                                                                                                                             |

- Labels (`autorelease: pending`, `autorelease: tagged`, `release-blocker`, `release-override`) and the tag-immutability ruleset come from the module's settings layer: the sync renders them into `.github/settings.yml`, the settings apply declares them.
- Forcing a version: an empty commit with a `Release-As: x.y.z` footer, never a `release-as` key in the config.
- Removal: the legs skip; the starters stay.

## npm

- Starter: `.github/actions/npm-build/action.yml`, the build hook, seeded to fail until filled in: toolchain setup, the install, the build, and a check of what was built. It receives the `version` input, already stamped into `package.json`, and runs only when there is something to publish.
- Legs: `npm-next` publishes a pre-release under the `next` dist-tag when a push to main creates or refreshes the release PR; `npm-latest` publishes the release at a cut, and `publish-release` waits for it. Both need `release-please` selected, and neither runs in a fork.
- Channels: `next` is never older than `latest`: a release moves `next` to itself, and each release-PR refresh after it moves `next` on.
- Key: `npm.path`, the package's directory (default: the repository root).
- Companion: release-please must write the version into that `package.json`, from a package declared at the repository root (`.`) with `always-update` off: `release-type: node` for a root `package.json`, or an `extra-files` entry `{ "type": "json", "path": "<npm.path>/package.json", "jsonpath": "$.version" }` for a nested one. A release-please package declared on the subfolder reports path-prefixed outputs the fleet's release leg does not read, so `npm-latest` never runs.
- Companion: the package exists on npm, with a trusted publisher naming this repository and the workflow `ci.yml`, "npm publish" and "Allow npm dist-tag" ticked, no environment. No token is stored.
- Removal: the legs skip; the hook stays (a starter); the package stays on npm.
- Depth: the platform's `docs/modules/npm.md` (the version scheme, what the publish refuses, reruns).

## fuzzer / nightly

- Starters: `nightly-fuzz.yml` (fuzzer) / `nightly.yml` (nightly). The placeholder step is a green no-op until customized.
- Keys: `labels.fuzzer` (default `fuzz-nightly`) / `labels.nightly` (default `nightly-failure`); the label rules, including the starter's two `label:` inputs, are in [Module keys](../SKILL.md#module-keys).
- Removal: remove `labels.<key>` together with the module (a leftover key fails the plan). The label leaves the rendered settings on that sync and the next apply deletes it. The starter keeps running; delete it yourself or declare its label in `.github/settings.local.yml` first.
- Depth: the platform's `docs/modules/fuzzer.md` and `docs/modules/nightly.md`.

## pr-title

- Managed: `pr-title.yml`, whose `pr-title` check the module's ruleset requires; the module's settings layer carries the whole ruleset, so the workflow and the requirement ride one sync PR. Removal retires the workflow and drops the ruleset from the render in the same sync PR; the still-live check can wedge that PR until an admin merges it, and the apply after the merge deletes the ruleset.

## custom-license

- Effect: `LICENSE.md` is not written; the repo's own license is repo-owned.
- Adding it: the fleet `LICENSE.md` is retired on that sync: `deleted` when it still held only the platform's region, `region removed` when the repo had written outside the region (that text stays as a plain file), `held` when the region itself was edited. Commit the repo's own `LICENSE.md` after that PR merges.
- Removing it: the next sync writes the fleet license region into `LICENSE.md`; a file without markers gets the region above its existing content (reported `region added`, which holds the PR), so delete the old text in the sync PR (third-party notices go below the END marker).
