---
order: 30
group: Start here
---

# All-green convention

Every repository in the fleet - repo-platform included - gates merges on a required status check named `all-green`: the check run of an ordinary CI job. This page covers the gate, the work that runs after it on main, and repo-platform's fleet-sync label from the PR's side; repo-platform's own post-green run and the gate's residuals are [platform/post-green.md](platform/post-green.md), and setting a repository up is [new-repo.md](new-repo.md).

- **The job** needs every gating job, runs on `if: always()` (the managed skeleton's adds [the private-nightly clause](#the-nightly-schedule-run)), and judges the results through [re-actors/alls-green](https://github.com/re-actors/alls-green), a third-party action pinned by sha like every other ([build-provenance.md](platform/build-provenance.md)). The action runs on python, so the job first fetches one through uv ([astral-sh/setup-uv](https://github.com/astral-sh/setup-uv)) and needs none from the runner.
- **Where it lives:** the managed skeleton's job is in [files/base/.github/workflows/ci.yml](../files/base/.github/workflows/ci.yml); repo-platform's own is in its [ci.yml](../.github/workflows/ci.yml).

**The judgment, whole:** every needed result must be `success`, or `skipped` for a job named in `allowed-skips`. Anything else (`failure`, `cancelled`, a skip the list does not name) fails the gate, and the step summary lists every job with its result.

| ci.yml               | `allowed-skips`             | Why                                                                                                                           |
| -------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| the managed skeleton | `checks` and `release-gate` | so a schedule night passes on `platform`, an ordinary run passes without the release gate, and an all-skipped run cannot pass |
| repo-platform's own  | `dependency-review` alone   | since only a pull request has a dependency diff to review                                                                     |

**repo-platform's own main carries one more merge rule,** the `main-up-to-date` ruleset in its [overlay](../.github/settings.local.yml): [settings.md](settings.md#repo-platform-itself-is-a-target) owns what it refuses and why the fleet does not carry it.

## Quick triage: why is my PR red or waiting?

Each entry is what you see, what it means, and what to do.

**`all-green` failed; the step summary marks a job with a cross.**

- **Means:** that job's result was not success (or skipped, where the gate allows it).
- **Do:** open the run, fix or re-run the failed job - the re-run re-judges.

**`all-green` shows "Expected" and never arrives.**

- **Means:** the CI run was cancelled or superseded before the gate ran.
- **Do:** push again or re-run the newest CI run at the head.

**`all-green` failed with every job `cancelled`.**

- **Means:** the concurrency group cancelled this run for a newer one at the same head, or someone cancelled it.
- **Do:** the newer run at the head carries the verdict; if none exists or the merge box still reads this run, re-run the newest CI run at the head.

**`all-green` failed with `platform` skipped.**

- **Means:** the platform call did not run (its `standard-checks` job is the plan), so the caller skipped and the gate never lets it.
- **Do:** a run that verified nothing must not merge; check why the caller skipped.

**`pr-title` waiting (repos with the pr-title module).**

- **Means:** its own required check, outside this gate; the workflow re-runs on open/edit/reopen/push ([the pr-title ruleset](settings.md#the-pr-title-ruleset)).
- **Do:** fix the title; the check's log names what commitlint refused.

## What gates what

A managed repository's ci.yml ([the managed file](new-repo.md#3-add-checks-to-checksyml)) carries four gating jobs:

| Gating job     | What it does                                                                                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks`       | calls the repo-owned checks.yml with the repository's secrets, `contents: write`, and `pull-requests: write` ([what the call grants](new-repo.md#3-add-checks-to-checksyml)); skipped on the nightly schedule run                                                       |
| `platform`     | calls [fleet.yml](../.github/workflows/fleet.yml)`@stable` with no inputs. The `plan` step of its `standard-checks` job reads `.repo-platform.yml` through [actions/plan](../actions/plan/action.yml), and the job outputs the module selection, visibility, and labels |
| `release-gate` | calls the repo-owned release-gate.yml with the repository's secrets on the release PR and on a dispatch, skipped on every other event ([the release-gate hook](#the-release-gate-hook-in-every-managed-repository))                                                     |
| `all-green`    | needs all three                                                                                                                                                                                                                                                         |

<a id="the-nightly-schedule-run"></a>**The nightly schedule run** is public repositories' alone, and the `platform` call's alone: CodeQL reruns on the plan's `weekly` day, and every other check stands down.

- **A private repository's night runs no job.** `platform` and `all-green` carry one clause, `github.event_name != 'schedule' || !github.event.repository.private`, and every other job is behind them, so the run is all skips and bills nothing. It has no code scanning, so the night would buy nothing; its site rebuilds on a push or a dispatch.
- **Every other event** runs in a private repository as in a public one, the gate included.

**One ceiling for every platform call:** `platform`, `release`, `publish-release`, `npm-latest`, `npm-next`, and `site` carry the same fixed `permissions:` block, the union of what any job behind those calls asks, and each called job narrows itself to its own need.

**The jobs beside them gate nothing:** the `post-green` caller and the static legs are gate-downstream ([after the gate](#after-the-gate)).

**The membership rule:** what gates a managed repository is being a job in fleet.yml or checks.yml, or in release-gate.yml on the release PR and a dispatch - a caller job's result aggregates every job of the workflow it calls, so a failure anywhere inside fails the gate.

- **Inside fleet.yml,** a module- or visibility-conditioned step or job skips via its `if:` when it does not apply; a skipped step or job leaves the called run green.

- **The checks every repository runs** are the steps of one `standard-checks` job, because GitHub bills a job a rounded-up minute.

- **Each check step** fails in place and never hides another: the job's page names every red step, and a step that stood down (a floor the sync has not written yet) says so with a notice and is never a failure. What each step judges, and its bypass, is its action's description; the actions are fleet.yml's `$/actions/*` steps.

- **Beside it, one job each:** `semgrep` and the advisory `dependency-review` (public repositories only, where minutes are free), `codeql` (a per-language matrix, on public repositories with an analyzable toolchain), and the module jobs `docs-check` and `release-pr`. Each runs under `!cancelled()`, so a red standard check hides none of their verdicts.

- **The `release-pr` job** runs [release-health](../actions/release-health/action.yml) in pull-request mode on the PR head, then the health gates. A head behind main would cut a release missing commits already on it, so the job refreshes the PR in place (release-please's propose, or GitHub's update-branch where propose pushed nothing because the PR body was unchanged) and ends green naming the new head. The owner approves the new head's run from the merge box.

- **What stays red there,** each with its remedy:

| Red                                                                                                       | What happens next                                                   |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| a health gate fails                                                                                       | the refresh still runs, and the gate's red stands                   |
| main moved past this run's checkout                                                                       | that commit's own run refreshes the PR                              |
| a merged release PR still wears `autorelease: pending`                                                    | release-please proposes nothing until the cut relabels it           |
| GitHub cannot merge main cleanly (update-branch answers 422: a conflict, or the head moved under the run) | the job fails with GitHub's message, never retrying or resolving it |

- **Bypassing a check:** each check's per-finding bypass is its action description's; the rule, and the checks run without a description, are [fleet-guidelines.md](fleet-guidelines.md#how-to-bypass-a-check)'s.

- **Repo-platform's own ci.yml** has no callers to hide behind: its gating jobs are the needs list itself. Its tests are the `checks` job, which calls its own checks.yml with `contents: read` and no secret, on the schedule too, so the gate allows it no skip.

- **A repo-owned advisory check** opts out with `continue-on-error: true` on its job in checks.yml.

## Consuming the gate

Anything that asks "is this commit green" reads the CHECK RUN, never the CI run's conclusion (a run whose gating job was skipped still concludes success).

- **One implementation:** [shared/all_green.ts](../.github/scripts/shared/all_green.ts), shared by the [stable tag mover](platform/build-provenance.md), the sync's delivery-commit gate, and the [settings green-commit gate](platform/settings-apply.md#the-green-commit-gate).
- **The poll:** consumers that wake on their own (a dispatched tag move, the sync) can race a fresh check, so the read polls briefly before failing closed. The unwedge for a missing check is re-running the sha's CI run - the gate job posts the check.

## After the gate

Post-gate work rides downstream in the same run, `needs: [all-green]` on a push to main, so `github.sha` IS the judged commit. Every leg's condition leads with `!cancelled()`: a job's implicit `success()` reads the whole needs chain, so a gating job skipped by its condition would otherwise skip the legs past a green gate.

**Every push to main gets its own complete run:** ci.yml's group is keyed by the commit on a push and by the ref on a pull request (where a newer push cancels the stale run). So no merge timing cancels or coalesces another commit's run. Keyed by the ref, GitHub kept one pending run per group and replaced it with the newest, which left a burst's middle commits unjudged.

**The lane rule:** the runs of neighbouring commits therefore overlap, and the legs that mutate shared state serialize on their job lanes (`stable-tag-move`, `sync-repos`, `settings-repos`, `pages`, `npm-publish`). On a lane, GitHub keeps one running plus one pending job and replaces the pending one with the newest, in arrival order rather than commit order.

**The `pages` lane also cancels its running deploy** when a newer one arrives, so the newest arrival wins and never waits behind a deploy already running. On a release commit the deploy arrives after the publish, so a push that lands while the release is being packaged can be deployed first and then replaced by the release commit's older tree, until the next green main run or the nightly rebuild.

Repo-platform's own run after the gate (the tag mover, the fleet sync and settings legs, the fleet token) is [platform/post-green.md](platform/post-green.md#the-run-leg-by-leg).

### The post-green hook in every managed repository

**Every managed ci.yml carries a `post-green` job** calling the repo-owned starter `post-green.yml` (workflow_call only, seeded once, never resynced) with the judged sha: the repository's own green-gated work goes there - applying settings, refreshing generated artifacts.

- The caller passes every repository secret through and holds no concurrency lane of its own: the repo's jobs take theirs, and a caller holding a lane a called job needs deadlocks the call against itself.

- A lane on any job the `release` job needs (the repo's post-green hook included) must be keyed per commit: under [the lane rule](#after-the-gate), a burst of merges can evict the release commit's pending job and strand its tag until a re-run.

**The caller grants `GITHUB_TOKEN` three scopes,** the ceiling for every hook job (a called job cannot raise above its caller), and no knob narrows them per repository:

| Scope                  | Why                                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contents: write`      | a hook may push a branch: a fast-forward `latest` for a packaged build, or a refreshed generated file                                                                   |
| `id-token: write`      | a hook may mint the run's OIDC token for trusted publishing (npm, PyPI). GitHub artifact attestations need `attestations: write` too, which this ceiling does not grant |
| `pull-requests: write` | a hook may open a pull request for a branch it pushed, with `GITHUB_TOKEN` and no personal or app token                                                                 |

**A hook job holds the whole ceiling when neither it nor its workflow declares `permissions:`,** so the starter sets `contents: read` for the workflow and a job that writes raises itself with a job-level block, as [the checks starter does](new-repo.md#3-add-checks-to-checksyml).

**A pull request `GITHUB_TOKEN` opens has its runs held for approval:** GitHub creates its `pull_request` runs (`all-green`, and the pr-title check where selected) in an approval-required state instead of starting them, so the owner starts them from the merge box's **Approve workflows to run**, as on every release-PR head. The repository flag that lets the token open one is [the baseline's](settings.md#what-the-baseline-contains).

**The starter ships one no-op job** (a workflow_call cannot ship empty), and that job costs a runner allocation on every green push to main until the repository REPLACES it. Replace the no-op, do not append beside it.

**Every hook job must be state-based and idempotent,** since the runs of neighbouring commits overlap ([after the gate](#after-the-gate)): act on the repository's current state, never on "what this commit changed".

**Never key a concurrency group in the hook on `github.workflow`:** inside a called workflow it resolves to the caller's name, so `<workflow>-<sha>` on a push is the lane the calling run already holds, and a job waiting on it deadlocks the run.

**A failing hook job blocks the release, never the merge.**

### The release-gate hook in every managed repository

**Every managed ci.yml carries a `release-gate` job** calling the repo-owned starter `release-gate.yml` (workflow_call only, no required inputs, seeded once, never resynced): the release acceptance tier, tests critical for a release that need not run on every merge because they are slow, environment-heavy, or network-bound.

| Event                                                                                                                          | What happens                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| the release PR: a head branch with release-please's `release-please--` prefix, the spelling fleet.yml's `release-pr` job reads | the hook runs and all-green blocks on it                                                                                                                                                                                                                           |
| a `workflow_dispatch` of ci.yml                                                                                                | the hook runs, and a red gate blocks that run's legs, the site deploy included                                                                                                                                                                                     |
| every other event                                                                                                              | the job skips, and `allowed-skips` names it so the gate stays green                                                                                                                                                                                                |
| the nightly schedule                                                                                                           | not ci.yml's: a nightly.yml the [nightly](modules/nightly.md) module seeds from now on calls the same file every night, an existing one [adds the sibling job itself](modules/nightly.md#customizing-the-starter), and a red tier files the nightly tracking issue |

- **The caller's contract:** every repository secret is passed through, as for the post-green hook, and permissions cap at `contents: read`. A job that reads an environment secret declares its `environment:`. A tier needing more permission gets its own workflow.

- **A pull request from a fork gets no secrets from GitHub** unless a private repository's Actions settings send them, and a fork's head branch can carry the release prefix, so a job that needs a secret skips or fails clearly when the secret is empty.

- **A newer push to the release PR cancels the calling run** (ci.yml's group cancels in progress on a pull request), so a job holding an outside resource releases it in a step that runs on cancellation (`if: always()`).

- **Outputs are the repository's own,** and the managed call ignores them. Every job inside gates: the caller's result aggregates every job of the workflow it calls.

- **No run on the release commit's push:** the PR head's run judged the gate, and a release PR behind main refreshes itself first ([what gates what](#what-gates-what)).

- **The no-op seed** costs a runner allocation on every release-PR run and dispatch until the repository replaces it. Replace it, do not append beside it.

- **No module and no label stream:** on the release PR the red check is the signal; on the schedule the nightly stream's open issue already blocks the release through release-health's tracking labels ([tracking-issues.md](modules/tracking-issues.md#release-gating)).

### The static legs

```text
checks + platform + release-gate -> all-green -> post-green (repo-owned hook) -> release -> update-release (hook) -> npm-latest -> publish-release
                                            \                                          \-> update-release-pr (hook)
                                             \                                          \-> npm-next
                                             \-> site, ordered behind publish-release
```

**The legs after the hook are STATIC:** every managed ci.yml carries the same `release`, `update-release`, `npm-latest`, `publish-release`, `update-release-pr`, `npm-next`, and `site` jobs, present in every run, and each skips where its module is not selected.

- Adding a module needs no change to ci.yml ([changing the module selection](new-repo.md#changing-the-module-selection)).
- How each leg's condition is spelled in the managed ci.yml, and which lanes the release cut holds, is [platform/post-green.md](platform/post-green.md#how-the-static-legs-gate).

**The `release` leg** needs the hook, which itself ran only past a green gate, so the repo's post-green work lands before the tag is minted. It then calls [fleet-release.yml](../.github/workflows/fleet-release.yml)`@stable` with the judged sha and the `platform` call's `tracking-labels` output. The called job takes two paths off release-health's `release-cut` output:

| Push               | Path                                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a release-PR merge | it cuts: release-please tags that merge commit (never the branch head) and drafts the release, whatever main does afterwards                                                                                                      |
| every other push   | it proposes or refreshes the release PR, and only while main's head is still the judged commit (release-health's `head-current` output): a run whose commit is no longer the head skips instead of racing the newer run's refresh |

- **A release merge whose own run went red** stays pending until that run is re-run, and the stale-label guard (release-health in `after-propose` mode, run once release-please proposed) names it on the next push.

- **Known limit:** two release PRs merged before either is cut are both tagged by the first cut run, since release-please builds every pending release PR.

- **Known limit:** when a release merge and an ordinary push land within one run's span, the ordinary run's release-PR refresh can abort green while the merged release PR still wears `autorelease: pending`; the first push after the cut has relabelled it tagged refreshes the PR again.

**Its outputs drive the release hooks** `update-release`, `publish-release`, and `update-release-pr`; [the release pipeline](new-repo.md#the-release-pipeline-release-please) owns what each one does, and why the two repo-owned hooks are seeded in every repository whatever its modules.

**The two npm legs** call [fleet-npm-publish.yml](../.github/workflows/fleet-npm-publish.yml)`@stable` with the judged sha ([npm.md](modules/npm.md)). `npm-next` runs when the `release` leg created or refreshed the release PR; `npm-latest` runs at a cut, and `publish-release` waits for it, so a failed npm publish leaves the GitHub release a draft. Neither runs in a fork.

**The `site` leg** calls [reusable-site.yml](../.github/workflows/reusable-site.yml)`@stable` with the judged sha, holding the `pages` lane ([site.md](modules/site.md)). The called workflow runs the repo-owned `.github/actions/site-build` hook from the checkout and reads the docs configuration from the repository's registration.

- The leg has no push clause: it runs on every main run whose gate passed, so the nightly schedule is the rebuild and a dispatch is the manual deploy, and no site workflow of its own exists.

- It is ordered behind `publish-release` as an ORDER and not a gate: its condition leads with `!cancelled()`, so it waits for the tag and the published release and then deploys whatever their results (a red hook skips the release, a red publish leaves it a draft; the deploy still runs). A release commit's own deploy serves its new tag and its published release.

### Opting a PR into an immediate fleet sync

One label on the PR, before it merges.

| Label               | Syncs now                                              | Notes                                                                                                                                        |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `fleet-sync:public` | every public managed repo                              | the default choice                                                                                                                           |
| `fleet-sync:all`    | the whole fleet, the same run the weekly cron performs | private repos burn paid Actions minutes, so the weekly sync normally carries them; only when necessary, with the repository owner's approval |

- **A direct push:** a commit no pull request produced carries no label and never syncs from its own merge.

- **A refused label** (two fleet-sync labels on one PR, or one the platform does not declare) turns `read-directives` red on the judged commit, and nothing syncs.

- **The fix for a refused label:** fix the merged PR's labels for the next run that covers the commit (every run reads [the whole range](platform/post-green.md#which-commits-a-run-reads)), dispatch the sync by hand (`gh workflow run sync-repos.yml -f repo=...`), or let the next merge carry a correct label.

- **Dispatch-only scopes:** `private`, repository slugs, and the `modules:<a>+<b>` filter ([the README's `repo=` table](../README.md#shipping-a-change)). The leg unions the labels of every commit in its range, and an intersecting token would misread there: a `public, modules:site` beside a `private` would read as every repo selecting site and drop the private repos the second asked for.

- **The settings apply and the label:** what a call applies, label or none, is [the `settings-fleet` leg's](platform/post-green.md#the-run-leg-by-leg).

- **How the leg reads the label,** which commits a run reads, and the bot that labels a platform PR by default are [platform/post-green.md](platform/post-green.md#how-the-leg-reads-the-label).
