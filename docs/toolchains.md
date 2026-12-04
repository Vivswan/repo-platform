---
order: 210
group: Fleet operations
---

# Toolchain pins

One version per toolchain, fleet-wide, spelled once: a version dotfile under `files/<module>/` holds exactly the version plus a newline, every consumer reads that file, and the refresh below is its only writer.

## The pins

bun is the one pinned toolchain: [files/bun/.bun-version](../files/bun/.bun-version), read by the fleet's synced `.bun-version`, this repository's workflows, every composite action's bun-setup step, and `@types/bun` in every package declaring it. uv floats on its setup action's default, and the rust blocks' setup action installs the toolchain the repository's `rust-toolchain.toml` names (stable when there is none), so rust version selection stays repository-owned.

- **Dependabot's version bumps arrive grouped:** one PR per update block each monthly cycle (the actions, each selected toolchain's packages, and in this repository the root's bun packages apart from the actions'), so one bump that breaks the checks holds its whole group's PR. A security update is outside the groups and stays a PR of its own.
- **Dependabot's bun PRs** install with the lockfile Dependabot wrote; a PR whose frozen install fails is fixed by hand, or by re-running Dependabot on it.
- **A known limitation, accepted:** Dependabot's bun runner reads `bun.lock` lockfileVersion 1 only, while the bun the fleet pins writes version 2 ([dependabot-core#15848](https://github.com/dependabot/dependabot-core/issues/15848)), so a Dependabot bun PR that cannot be rebased is closed and the bump made by hand.

## The tool pins

biome and knip are tool pins, not toolchain pins: one version each, spelled in the gate action's `package.json` alone ([actions/biome](../actions/biome/package.json), [actions/knip](../actions/knip/package.json)), which Dependabot moves. Everything else derives from it at sync time, so no repository, this one included, bumps either by hand ([what a repository does](modules/typescript.md#the-biome-and-knip-versions)):

- **The floor's `$schema`** renders the biome pin into the managed `biome.json`.
- **Every `package.json` that declares the package** is held to the pin, exact, by the writer (`modules.bun.packages` in [files.yml](../files.yml), its grammar in [platform/sync/files.md](platform/sync/files.md#module-data)), and the delivery refreshes the `bun.lock` beside it in the same sync commit ([what a delivery commits](platform/sync/operator.md#delivering-a-row)).
- **The fleet's Dependabot ignores both packages,** and this repository's root manifest is a consumer like any other: its own bun block ignores the one it declares (biome), and the self-sync after an action bump writes the root copies.

The gate's biome is always the action's. A repository's own fixer, run by its [autofix hook](modules/autofix.md), is the version its lockfile holds, which is the pin once the sync has run.

The fleet's yamllint, semgrep, zizmor, typos, and lychee steps are not module pins: each action's own `pyproject.toml` names the tool's exact version, its `uv.lock` holds that tool and every package under it by hash, and Dependabot bumps the two together.

Each of those steps runs its tool with `uv run --locked`, which refuses a lock that disagrees with the `pyproject.toml`, on a Python uv downloads itself, so the runner needs no Python and no pip. typos and lychee are binaries, which their own projects' release workflows publish to PyPI inside the wheel, so the wheel the lock holds by hash carries the binary.

The fleet's ruff step is not a module pin either: the version is spelled inline in fleet.yml's `ruff` step and the uv starters' format lines, held to one value by a test, and bumped by hand, never by the refresh: a ruff minor can add rules to a selected family, so a bump changes the [Python lint floor](modules/python.md) and is reviewed as one.

## How the pin reaches repositories

- **Managed files:** the dotfiles are MANAGED files (deliberately not starters). In a repo selecting the module, every sync updates them, and no registration key overrides them: the fleet shares one version per toolchain.

- **Version-file inputs:** managed workflows and the repo-owned starters as first written pass the matching version-file input (`bun-version-file: .bun-version`).

- **The site hook:** the [site module's](modules/site.md) build hook is the repository's own composite action, so it installs whatever toolchain its steps name (the seeded example reads `.bun-version`); the fleet's docs build runs under the fleet's own bun, never the repository's pin.

## How the composite actions pin bun

repo-platform's own composite actions pin their bun from the root `.bun-version` the sync writes from the same file, through the shared [actions/bun-setup](../actions/bun-setup/action.yml) as their first step, and run that bun by path afterwards, never `bun` by name: a caller's older bun could not parse the lockfiles repo-platform's bun writes. The action's description carries the rest.

## How the jobs pin gh

Every platform job that runs the GitHub CLI gets it from the shared [actions/gh-setup](../actions/gh-setup/action.yml), never from the runner: a composite action that runs `gh` calls it after its own bun setup, and a workflow job whose own steps run `gh` calls it as its first step. The action's description carries the rest.

The pin is three values in the action's `env`, which a bump moves together: one cli/cli release, and the sha256 of its Linux archive for X64 and for ARM64. A download whose sha256 is not the pinned one is refused before anything is unpacked.

The download and the unpacking are GitHub's `@actions/tool-cache`; the sha256 check is the platform's own. An archive's whole tree is unpacked under the runner's temp directory, never into the runner's tool cache.

## How the lint step pins its tools

The [actionlint action](../actions/actionlint/action.yml) needs two tools beside its linter and brings each at its own pin, the same on every runner: it fetches actionlint and shellcheck as release binaries, as gh is fetched, and takes pyflakes from its own `uv.lock`. It hands actionlint both by path, since actionlint skips an integration it cannot find.

The action ignores one false finding itself, on every run: `unknown permission scope "vulnerability-alerts"`, a real GitHub permission that actionlint does not know yet. A repository's own `.github/actionlint.yaml` is still read and is for its own ignores and runner labels; a copy that still carries that line is a harmless duplicate.

A release binary's pin is three values in its action's `env`, moved together by hand: one release, and the sha256 of its Linux tar for X64 and for ARM64. shellcheck is pinned at the version GitHub's image carries, so a bump there changes what the fleet's `run:` blocks are held to and is reviewed as one. Dependabot bumps pyflakes.

## What proves the jobs bring their tools

A shipped job takes from the runner [the baseline](fleet-guidelines.md#runner) alone, with the limits that section lists. Repo-platform's own [ci.yml](../.github/workflows/ci.yml) proves it on every push and pull request: its `bare-runner` job runs the shipped actions and the gate's steps in a container holding the baseline alone, where a missing tool is a red step.

The container's image is pinned by digest in the job, and moved by hand: Dependabot does not read a workflow's `container:`.

## Overriding, per toolchain

To run one repo on a different version, override in a repo-owned workflow and leave the dotfile alone:

| Toolchain | Override                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| bun       | pass the explicit version input (`bun-version:` on setup-bun), which the action prefers over its version-file input                                                                  |
| rust      | commit a `rust-toolchain.toml` naming the channel ([rust.md](modules/rust.md)) and components; the setup action in the three rust blocks installs it, with no dotfile to leave alone |

Rules that follow:

- **Never hand-edit the dotfile:** it is managed, so the next sync overwrites it, with the change visible only in the sync PR. Keep deliberate divergence in the workflow inputs above.

- **Starters are written once:** repo-owned starters (`copilot-setup-steps.yml`, the `checks.yml` examples) are never resynced, so a later change to a starter reaches an existing copy only by hand.

- **Drop `packageManager`:** once the dotfile pins bun, drop any `packageManager` field for it from `package.json`. setup-bun falls back to `packageManager`/`engines.bun` only when no version input or file matched, so a stale field is at best dead and at worst a second, disagreeing pin.

## Keeping the pins fresh

A pinned module declares its pin in `files.yml` (`modules.<name>.pin`, its keys defined in [platform/sync/files.md](platform/sync/files.md#module-data)), data the refresh reads and never content the sync writes; bun's is the only one today.

[refresh-upstream.yml](../.github/workflows/refresh-upstream.yml) (weekly cron plus manual dispatch) runs `release` pins as one matrix leg beside the `commit` pins of [platform/sync/files.md](platform/sync/files.md#upstream-refs), each on its own PR branch, so a toolchain bump is never held behind a gitignore diff:

- **The latest release, never a prerelease,** is the pin's target; a source still unreachable after the API client's retries ([reading the GitHub API](platform/sync/operator.md#reading-the-github-api)), or a "latest" older than the pin (a backport surfacing as latest), aborts the run, since such a view cannot tell "nothing moved" from "could not see upstream's newest".
- **A bun bump also pins `@types/bun`** to the same version in every package declaring it, which is why `.github/dependabot.yml` ignores that package; the types publish per bun release, so a run before they exist fails and the next run retries.
- **One PR on `automation/refresh-release-pins`** when anything moved, a major-line bump leading its body with a callout, and closed once main already carries its pins.

Merging the PR moves the `stable` tag once its gate is green; the next sync rolls the pin out to the fleet.

## The CI tool pins

Two tools this repository's own [ci.yml](../.github/workflows/ci.yml) installs from a release archive, each as a version and the archive's sha256 in the installing step's `env`:

| Tool   | `env` keys                        | Follows                  | Archive                              |
| ------ | --------------------------------- | ------------------------ | ------------------------------------ |
| pinact | `PINACT_VERSION`, `PINACT_SHA256` | `suzuki-shunsuke/pinact` | `pinact_linux_amd64.tar.gz`          |
| Vale   | `VALE_VERSION`, `VALE_SHA256`     | `vale-cli/vale`          | `vale_<version>_Linux_64-bit.tar.gz` |

The refresh's third leg, `tool`, moves each pair to the latest release under the same rules as a release pin. The pins are declared in [refresh_upstream.ts](../.github/scripts/refresh-upstream/refresh_upstream.ts), not in `files.yml`: nothing here reaches the fleet.

- **The sha256 is GitHub's own digest of the release asset,** read from the release API; an asset with no recorded digest aborts the run.
- **One PR on `automation/refresh-tool-pins`,** titled `ci: bump ...`, a major-line bump leading its body with the same callout.
- **The refresh never edits a command line.** The PR's own checks run the new releases, so a release that changed its flags shows red there. The fix is a pull request of its own carrying the bump and the new command line: the next run rebuilds the refresh branch.

Dependabot reaches the root workflows alone, so a bump that touches a managed root copy (`.github/workflows/sync-branch.yml`, written from `files/base/.github/workflows/sync-branch.yml`) goes into the shipped copy under `files/` instead. The root copy stays on the recorded pin, which the managed-files check holds it to, and the self-sync after the merge writes the bump into it. The pin census (`tests/workflows/delivery_pins.test.ts`) judges a managed root copy under `files/` alone.
