import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AFTER_SYNC_FILE } from "../../.github/scripts/sync/after_sync.ts";
import {
  BODY_CAP,
  boundedReport,
  closedFences,
  failureBody,
  prBody,
  prTitle,
  tail,
} from "../../.github/scripts/sync/deliver.ts";
import {
  buildReport,
  holdReasons,
  renderReport,
  type SyncOutcome,
  type SyncReport,
} from "../../.github/scripts/sync/writer/report.ts";
import { FAILURE_ISSUE_TITLE } from "../../actions/shared/platform.ts";
import { argvStub } from "../shared/argv_stub";
import { boundedSpawnSync } from "../shared/bounded_spawn";
import {
  type FakeGithubServer,
  type FakeReply,
  type FakeRoutes,
  type FakeWrite,
  spawnFakeGithub,
} from "../shared/fake_github";
import { FIXTURE_GITCONFIG, fixtureGit } from "../shared/fixture_git";
import { tempDirs } from "../shared/temp_dir";
import {
  committedDiff,
  MISSING_PATH,
  MISSING_PATH_LINE,
  quietReport,
  WRITTEN_DIFF,
  writtenTree,
} from "../shared/written_tree";

const temp = tempDirs();
const SCRIPT = join(import.meta.dir, "../../.github/scripts/sync/deliver.ts");
const TARGET = "Vivswan/hidden-server";
const PAT = "ghp_SENTINEL";
const BUILD = "abcdef0123456789abcdef0123456789abcdef01";
const REPORT = "## Sync report\n\n| Build |\n| --- |\n| x |\n";
const REPO = `repos/${TARGET}`;
const AUTOMATION = "automation/repo-platform";
const DELETE_BRANCH = `DELETE ${REPO}/git/refs/heads/${AUTOMATION}`;
const BRANCH_REF = `${REPO}/git/ref/heads/${AUTOMATION}`;
const REAL_GIT = Bun.which("git") ?? "git";

const GIT_LINES = [
  // Both stubs log into the fake API's request log under the run's name, so one file holds a run's calls in order.
  'printf "%s\\tgit %s\\n" "$STUB_RUN" "$*" >>"$STUB_SEQUENCE"',
  // With STUB_REAL_GIT set, every call but the network ones (push, ls-remote) runs the real git over the fixture checkout.
  'if [ -n "${STUB_REAL_GIT:-}" ]; then case " $* " in *" push "*|*" ls-remote "*) ;; *) exec "$STUB_REAL_GIT" "$@" ;; esac; fi',
  'case "$*" in',
  '  *" add -f -- "*) if [ "${STUB_ADD_FAIL:-}" = 1 ]; then echo "fatal: unable to stage" >&2; exit 128; fi ;;',
  '  *" diff --cached --name-only -z --no-renames") if [ -n "${STUB_DIRTY:-}" ]; then printf "x\\0"; fi; if [ -n "${STUB_DIRTY_REGISTRATION:-}" ]; then printf ".repo-platform.yml\\0"; fi ;;',
  '  *" rev-parse HEAD") echo "${STUB_HEAD_SHA:-}" ;;',
  '  *" symbolic-ref HEAD") case "${STUB_HEAD:-refs/heads/main}" in',
  '    error) echo "fatal: not a git repository: target" >&2; exit 128 ;;',
  '    detached) echo "fatal: ref HEAD is not a symbolic ref" >&2; exit 128 ;;',
  "    empty) ;;",
  '    *) echo "${STUB_HEAD:-refs/heads/main}" ;;',
  "  esac ;;",
  '  *" ls-remote "*) if [ -n "${STUB_TIP:-}" ]; then printf "%s\\trefs/heads/automation/repo-platform\\n" "$STUB_TIP"; fi ;;',
  '  *" push "*) if [ "${STUB_PUSH_FAIL:-}" = 1 ]; then echo "fatal: unable to access \'https://x-access-token:${STUB_PAT}@github.com/o/r.git/\': 403" >&2; exit 1; fi ;;',
  "esac",
];
const GH_LINES = [
  // Auto-merge is the one thing still asked of gh.
  'printf "%s\\tgh %s\\n" "$STUB_RUN" "$*" >>"$STUB_SEQUENCE"',
  'if [ "${STUB_GH_FAIL:-}" = 1 ]; then echo "gh: HTTP 502" >&2; exit 1; fi',
];

/** A row of the pulls listing: `head` and `base` are repository ids, equal for the target's own branch. */
interface Pull {
  number: number;
  auto_merge: object | null;
  head: { ref: string; repo: { id: number } | null };
  base: { repo: { id: number } };
}
const ownPull = (number: number, armed = false): Pull => ({
  number,
  auto_merge: armed ? { merge_method: "squash" } : null,
  head: { ref: AUTOMATION, repo: { id: 1 } },
  base: { repo: { id: 1 } },
});
const forkPull = (number: number): Pull => ({
  ...ownPull(number, true),
  head: { ref: AUTOMATION, repo: { id: 2 } },
});
const report = (number: number, state: string) => ({ number, state, title: FAILURE_ISSUE_TITLE });
const OK: FakeReply = { status: 200, body: {} };

/** The run's inputs, past the outcome flags:
 *    addModules   the plan's add_modules output, as the row's step env carries it
 *    checkoutLog  the clone log checkout_target.ts left behind, when any
 *    written      builds a real checkout under root/target and answers the writer's summary over it; git then runs for real
 *    pulls        the target's open pull requests, none when absent
 *    issues       the issues the token's account filed in the target, oldest first, none when absent
 *    replies      answers a route in the default's place */
interface Options {
  hold?: boolean;
  manual?: boolean;
  branch?: string;
  addModules?: string;
  public?: boolean;
  writer?: "success" | "failure" | "skipped";
  checkout?: "success" | "failure";
  checkoutLog?: string;
  afterSync?: "success" | "failure" | "skipped";
  stub?: Record<string, string>;
  written?: (root: string) => SyncReport;
  summaryText?: string;
  pulls?: Pull[];
  issues?: object[];
  replies?: FakeRoutes;
}

/** What the run left behind:
 *    summary    the job summary (GITHUB_STEP_SUMMARY), empty unless a branch delivery wrote its report there
 *    gh         the gh stub's calls
 *    writes     every API write, in order, with what it sent
 *    issueBody  the body of the failure report filed or reopened, null when none was
 *    sequence   every git, gh, and API call in order: a read by its path and query, a write led by its method */
interface Run {
  exitCode: number;
  stdout: string;
  stderr: string;
  verdict: string | null;
  log: string;
  git: string[][];
  gh: string[][];
  writes: FakeWrite[];
  issueBody: string | null;
  sequence: string[];
  summary: string;
  target: string;
}

let api: FakeGithubServer;
let runs = 0;
beforeAll(async () => {
  api = await spawnFakeGithub({}, join(temp.dir("deliver-api-"), "api.log"));
});
afterAll(() => api.stop());

/** The target as GitHub answers for it: every write lands unless the run's `replies` say otherwise. */
function routesFor(options: Options): FakeRoutes {
  return {
    user: [{ status: 200, body: { login: "token-bot" } }],
    [`${REPO}/issues`]: [{ status: 200, body: options.issues ?? [] }],
    [`POST ${REPO}/issues`]: [{ status: 201, body: {} }],
    [`PATCH ${REPO}/issues/*`]: [OK],
    [`POST ${REPO}/issues/*/comments`]: [{ status: 201, body: {} }],
    [`${REPO}/pulls`]: [{ status: 200, body: options.pulls ?? [] }],
    [`POST ${REPO}/pulls`]: [{ status: 201, body: { number: 7 } }],
    [`PATCH ${REPO}/pulls/*`]: [OK],
    [DELETE_BRANCH]: [{ status: 204 }],
    ...options.replies,
  };
}

/** The after-sync step's outcome as the workflow reports it: skipped once the checkout or the writer did not succeed. */
function afterSyncOutcome(options: Options): string {
  if (options.afterSync !== undefined) return options.afterSync;
  return options.checkout === "failure" || (options.writer ?? "success") !== "success"
    ? "skipped"
    : "success";
}

function run(options: Options = {}): Run {
  const root = temp.dir("deliver-");
  const runnerTemp = join(root, "temp");
  mkdirSync(runnerTemp);
  const target = join(root, "target");
  mkdirSync(target);
  writeFileSync(join(runnerTemp, "migrated.txt"), "");
  writeFileSync(join(runnerTemp, AFTER_SYNC_FILE), "");
  const summary = options.written?.(root) ?? quietReport(BUILD, options.hold ?? false);
  writeFileSync(join(runnerTemp, "summary.json"), options.summaryText ?? JSON.stringify(summary));
  writeFileSync(join(runnerTemp, "sync.log"), REPORT);
  if (options.checkoutLog !== undefined) {
    writeFileSync(join(runnerTemp, "checkout.log"), options.checkoutLog);
  }
  const name = `run-${++runs}`;
  api.routes(name, routesFor(options));
  const summaryFile = join(root, "step-summary.md");
  writeFileSync(summaryFile, "");
  let eventPath = "";
  if (options.branch !== undefined) {
    eventPath = join(root, "event.json");
    writeFileSync(eventPath, JSON.stringify({ inputs: { repo: TARGET, branch: options.branch } }));
  }
  const git = argvStub(root, "git", GIT_LINES);
  const gh = argvStub(root, "gh", GH_LINES);
  const result = boundedSpawnSync(["bun", SCRIPT], {
    cwd: root,
    env: {
      PATH: `${git.bin}:${process.env.PATH}`,
      HOME: process.env.HOME,
      RUNNER_TEMP: runnerTemp,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_STEP_SUMMARY: summaryFile,
      TARGET,
      TARGET_PRIVATE: options.public === true ? "false" : "true",
      TARGET_DIR: target,
      PAT,
      GH_TOKEN: PAT,
      GITHUB_API_URL: `${api.host}/${name}`,
      GITHUB_RETRY_BASE_MS: "0",
      STUB_PAT: PAT,
      STUB_SEQUENCE: api.log,
      STUB_RUN: name,
      BUILD,
      RUN_URL: "https://github.com/Vivswan/repo-platform/actions/runs/1",
      GITHUB_REPOSITORY: "Vivswan/repo-platform",
      MANUAL: options.manual === true ? "true" : "false",
      ADD_MODULES: options.addModules ?? "",
      CHECKOUT_OUTCOME: options.checkout ?? "success",
      WRITER_OUTCOME: options.writer ?? "success",
      AFTER_SYNC_OUTCOME: afterSyncOutcome(options),
      GIT_CONFIG_GLOBAL: FIXTURE_GITCONFIG,
      ...(options.written === undefined ? {} : { STUB_REAL_GIT: REAL_GIT }),
      ...(options.stub ?? {}),
    },
  });
  const verdictFile = join(runnerTemp, "verdict.txt");
  const writes = api.writes(name);
  const filed = writes.find(
    (write) =>
      write.path === `POST ${REPO}/issues` ||
      (write.path.startsWith(`PATCH ${REPO}/issues/`) && fields(write).state === "open"),
  );
  return {
    ...result,
    verdict: existsSync(verdictFile) ? readFileSync(verdictFile, "utf-8").trim() : null,
    log: readFileSync(join(runnerTemp, "deliver.log"), "utf-8"),
    git: git.calls(),
    gh: gh.calls(),
    writes,
    issueBody: filed === undefined ? null : fields(filed).body,
    sequence: api.calls(name),
    summary: readFileSync(summaryFile, "utf-8"),
    target,
  };
}

/** A write's JSON fields. */
function fields(write: FakeWrite): Record<string, string> {
  return write.body as Record<string, string>;
}

/** The sequence's API calls alone. */
function apiCalls(result: Run): string[] {
  return result.sequence.filter((line) => !/^(git|gh) /.test(line));
}

const calls = (list: string[][], ...lead: string[]) =>
  list.filter((argv) => {
    const words = argv[1] === "-C" ? argv.slice(3) : argv.slice(1);
    return lead.every((word, index) => words[index] === word);
  });
const silent = (result: Run) => {
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
};

describe("deliver.ts", () => {
  const merges = (result: Run) => calls(result.gh, "pr", "merge").map((argv) => argv.slice(3));
  const DISARM = ["12", "-R", TARGET, "--disable-auto"];
  const CLOSE: FakeWrite[] = [
    {
      path: `POST ${REPO}/issues/12/comments`,
      body: { body: `superseded: the target already matches build ${BUILD}` },
    },
    { path: `PATCH ${REPO}/pulls/12`, body: { state: "closed" } },
    { path: DELETE_BRANCH, body: null },
  ];

  // A stale sync PR must never merge: an armed one is disarmed BEFORE it is closed, every open one is closed with
  // the reason and its branch deleted, and nothing is pushed, edited, or armed.
  test.each<{ reason: string; options: Options; merge: string[][]; close: FakeWrite[] }>([
    { reason: "no open PR: nothing beyond the lookup", options: {}, merge: [], close: [] },
    {
      reason: "an open PR never armed is closed without a disarm call",
      options: { pulls: [ownPull(12)] },
      merge: [],
      close: CLOSE,
    },
    {
      reason: "an open armed PR is disarmed, then closed as obsolete",
      options: { pulls: [ownPull(12, true)] },
      merge: [DISARM],
      close: CLOSE,
    },
    {
      // GitHub answers 422 for a ref that is already gone: a deletion that landed must not file a failure for a close that worked.
      reason:
        "the branch's deletion landed but its reply was lost, and the retry answers 422 for a ref that is gone",
      options: {
        pulls: [ownPull(12)],
        replies: { [DELETE_BRANCH]: [{ status: 502 }, { status: 422 }] },
      },
      merge: [],
      close: [...CLOSE, CLOSE[2]],
    },
  ])("a tree the build already matches is unchanged: $reason", ({ options, merge, close }) => {
    const result = run(options);
    silent(result);
    expect(result.exitCode).toBe(0);
    expect(result.verdict).toBe("unchanged");
    expect(merges(result)).toEqual(merge);
    expect(result.writes).toEqual(close);
    expect(calls(result.git, "push")).toEqual([]);
    const disarmAt = result.sequence.findIndex((line) => line.includes("--disable-auto"));
    const closeAt = result.sequence.findIndex((line) => line.startsWith("POST "));
    if (merge.length > 0) expect(closeAt).toBeGreaterThan(disarmAt);
    if (close.length > 0) expect(result.log).toContain("closed the obsolete sync pull request #12");
  });

  // A fork's branch of the same name could impersonate the sync PR, and GitHub answers every open pull request when it
  // cannot read the listing's head filter: only the target's own automation branch is disarmed, closed, or refreshed.
  test.each<{ reason: string; options: Options; verdict: string; merge: string[][] }>([
    {
      reason:
        "a fork's PR beside the target's own: the fork's is skipped and the target's is the one closed",
      options: { pulls: [forkPull(9), ownPull(12, true)] },
      verdict: "unchanged",
      merge: [DISARM],
    },
    {
      reason: "a fork's PR alone is no sync PR: a change opens the target's own",
      options: { stub: { STUB_DIRTY: "1" }, pulls: [forkPull(9)] },
      verdict: "opened",
      merge: [["7", "-R", TARGET, "--squash", "--auto"]],
    },
    {
      reason: "the target's PR from another branch is no sync PR: a change opens the target's own",
      options: {
        stub: { STUB_DIRTY: "1" },
        pulls: [{ ...ownPull(9, true), head: { ref: "feat/other", repo: { id: 1 } } }],
      },
      verdict: "opened",
      merge: [["7", "-R", TARGET, "--squash", "--auto"]],
    },
  ])("a listed pull request that is not the sync's, $reason", ({ options, verdict, merge }) => {
    const result = run(options);
    silent(result);
    expect(result.verdict).toBe(verdict);
    expect(merges(result)).toEqual(merge);
    expect(result.sequence.filter((line) => /[ /]9( |$)/.test(line))).toEqual([]);
  });

  // Each step of the cleanup fails closed with its own reason and nothing runs after it; a listing GitHub did not
  // really give (an outage, another shape) is a failure too, never "no PR".
  const ARMED: Options = { pulls: [ownPull(12, true)] };
  const BRANCH_REF_PRESENT: FakeReply = {
    status: 200,
    body: {
      ref: `refs/heads/${AUTOMATION}`,
      node_id: "REF_node",
      url: `https://api.github.test/${BRANCH_REF}`,
      object: {
        type: "commit",
        sha: BUILD,
        url: `https://api.github.test/${REPO}/git/commits/${BUILD}`,
      },
    },
  };
  test.each<{ reason: string; options: Options; failure: string; last: string }>([
    {
      reason: "the listing answers 502",
      options: { replies: { [`${REPO}/pulls`]: [{ status: 502 }] } },
      failure: "listing the sync pull request failed",
      last: `${REPO}/pulls?`,
    },
    {
      reason: "the listing is not a list",
      options: { replies: { [`${REPO}/pulls`]: [{ status: 200, body: { number: 12 } }] } },
      failure: "listing the sync pull request failed",
      last: `${REPO}/pulls?`,
    },
    {
      reason: "the disarm fails",
      options: { ...ARMED, stub: { STUB_GH_FAIL: "1" } },
      failure: "disarming the sync pull request's auto-merge failed",
      last: "gh pr merge",
    },
    {
      reason: "the closing comment is refused",
      options: { ...ARMED, replies: { [CLOSE[0].path]: [{ status: 403 }] } },
      failure: "closing the obsolete sync pull request failed",
      last: CLOSE[0].path,
    },
    {
      reason: "the close answers 502",
      options: { ...ARMED, replies: { [CLOSE[1].path]: [{ status: 502 }] } },
      failure: "closing the obsolete sync pull request failed",
      last: CLOSE[1].path,
    },
    {
      reason:
        "the branch's deletion is refused (a 422: a rule protects the branch, which is still there)",
      options: {
        ...ARMED,
        replies: { [DELETE_BRANCH]: [{ status: 422 }], [BRANCH_REF]: [BRANCH_REF_PRESENT] },
      },
      failure: "closing the obsolete sync pull request failed",
      last: BRANCH_REF,
    },
    {
      reason:
        "the branch's deletion answers 422 and the ref cannot be read (a 502): unknown is not gone",
      options: {
        ...ARMED,
        replies: { [DELETE_BRANCH]: [{ status: 422 }], [BRANCH_REF]: [{ status: 502 }] },
      },
      failure: "closing the obsolete sync pull request failed",
      last: BRANCH_REF,
    },
  ])(
    "an unchanged tree whose obsolete-PR cleanup fails ($reason) files the failure and stops there",
    ({ options, failure, last }) => {
      const result = run(options);
      silent(result);
      expect(result.verdict).toBe("failed");
      expect(result.issueBody).toContain(failure);
      // The failure report opens by reading the token's account: the call before it is the one that failed.
      const before = result.sequence[result.sequence.indexOf("user") - 1];
      expect(before.startsWith(last)).toBe(true);
    },
  );

  // The push authenticates alone (the checkout kept no token) under a lease, so a concurrent writer fails loudly;
  // squash is the fleet's merge method; the token must reach neither the log nor the body; a manual run never
  // arms auto-merge, since the operator asked to look; and an add_modules run never arms either, stages the
  // registration beside the writer's paths, and says in the body whether the registration is in the diff.
  test.each<{
    manual: boolean;
    addModules?: string;
    registrationChanged?: boolean;
    merge: string[][];
    log: string | null;
    line?: string;
  }>([
    { manual: false, merge: [["7", "-R", TARGET, "--squash", "--auto"]], log: null },
    { manual: true, merge: [], log: "manual run" },
    {
      manual: false,
      addModules: "site,nightly",
      registrationChanged: true,
      merge: [],
      log: "the run adds modules to the registration",
      line: "Dispatched with `add_modules=site,nightly`: `.repo-platform.yml` now selects them, and auto-merge stays off so the selection is reviewed.",
    },
    {
      manual: false,
      addModules: "site",
      registrationChanged: false,
      merge: [],
      log: "the run adds modules to the registration",
      line: "Dispatched with `add_modules=site`: every name was already selected, so `.repo-platform.yml` is unchanged. Auto-merge stays off as on every add_modules run.",
    },
  ])(
    "a clean change opens the PR whose body carries the report (manual: $manual, add_modules: $addModules, registration changed: $registrationChanged)",
    ({ manual, addModules, registrationChanged = false, merge, log, line }) => {
      const result = run({
        manual,
        addModules,
        stub: { STUB_DIRTY: "1", ...(registrationChanged ? { STUB_DIRTY_REGISTRATION: "1" } : {}) },
      });
      silent(result);
      expect(result.verdict).toBe("opened");
      expect(result.git.map((argv) => argv.slice(3, 5).join(" "))).toContain("commit -q");
      const staged = calls(result.git, "add")[0].slice(6);
      expect(staged.includes(":(literal).repo-platform.yml")).toBe(addModules !== undefined);
      const push = calls(result.git, "push")[0];
      expect(push).toContain("--force-with-lease=automation/repo-platform:");
      expect(push).toContain(`https://x-access-token:${PAT}@github.com/${TARGET}.git`);
      expect(result.writes.map((write) => write.path)).toEqual([`POST ${REPO}/pulls`]);
      const { body, ...create } = fields(result.writes[0]);
      expect(create).toEqual({ title: prTitle(BUILD), head: AUTOMATION, base: "main" });
      expect(body).toContain(`build \`${BUILD}\``);
      expect(body).toContain(REPORT.trimEnd());
      expect(body.includes("Dispatched with `add_modules=")).toBe(line !== undefined);
      if (line !== undefined) expect(body).toContain(line);
      expect(merges(result)).toEqual(merge);
      if (log !== null) expect(result.log).toContain(log);
      expect(result.log).not.toContain(PAT);
      expect(body).not.toContain(PAT);
      expect(result.summary).toBe("");
    },
  );

  // The branch path: the module PR's own branch gets the files, so no sync PR, no auto-merge, and the failure issue is
  // neither closed nor consulted; the report the PR body would carry goes to the job summary instead.
  describe("a dispatched branch", () => {
    const BRANCH = "feat/add-site";
    const TIP = "2222222222222222222222222222222222222222";
    const onBranch = { STUB_HEAD: `refs/heads/${BRANCH}`, STUB_HEAD_SHA: TIP };

    test("a change is one commit on the checkout's branch, pushed with a lease on the cloned tip, with no gh or API call at all", () => {
      const result = run({ branch: BRANCH, public: true, stub: { ...onBranch, STUB_DIRTY: "1" } });
      silent(result);
      expect(result.exitCode).toBe(0);
      expect(result.verdict).toBe("pushed");
      expect(result.gh).toEqual([]);
      expect(apiCalls(result)).toEqual([]);
      expect(calls(result.git, "checkout")).toEqual([]);
      expect(result.git.map((argv) => argv[3])).toEqual([
        "config",
        "config",
        "add",
        "diff",
        "symbolic-ref",
        "rev-parse",
        "commit",
        "push",
      ]);
      const push = calls(result.git, "push")[0];
      expect(push.slice(3)).toEqual([
        "push",
        "--quiet",
        `--force-with-lease=${BRANCH}:${TIP}`,
        `https://x-access-token:${PAT}@github.com/${TARGET}.git`,
        `HEAD:refs/heads/${BRANCH}`,
      ]);
      expect(result.log).not.toContain(PAT);
      expect(result.summary).toContain(`Build \`${BUILD}\` pushed onto \`${BRANCH}\``);
      expect(result.summary).toContain(REPORT.trimEnd());
      // The masker holds the name: a spelled one would render as `***` in the summary, the run link's included on a self-sync.
      expect(result.summary).not.toContain("hidden-server");
      expect(result.summary).not.toContain("repo-platform/actions");
    });

    test("a private target's summary withholds the report and the branch: both are the repository's own", () => {
      const result = run({ branch: BRANCH, stub: { ...onBranch, STUB_DIRTY: "1" } });
      expect(result.verdict).toBe("pushed");
      expect(result.summary).toContain("withheld");
      expect(result.summary).not.toContain(BRANCH);
      expect(result.summary).not.toContain(TARGET);
      expect(result.summary).not.toContain("| x |");
    });

    test("a branch already matching the build is unchanged, and no PR or issue is looked up", () => {
      const result = run({ branch: BRANCH, stub: onBranch });
      silent(result);
      expect(result.verdict).toBe("unchanged");
      expect(result.gh).toEqual([]);
      expect(apiCalls(result)).toEqual([]);
      expect(calls(result.git, "push")).toEqual([]);
      expect(result.summary).toBe("");
    });

    test("a refused branch push files the failure issue, as every delivery failure does", () => {
      const result = run({
        branch: BRANCH,
        stub: { ...onBranch, STUB_DIRTY: "1", STUB_PUSH_FAIL: "1" },
      });
      silent(result);
      expect(result.verdict).toBe("failed");
      expect(result.issueBody).toContain("pushing the branch failed");
      expect(result.issueBody).not.toContain(PAT);
      expect(result.summary).toBe("");
    });
  });

  // A target whose own .gitignore covers a managed path (an excepted, ignored .bun-version whose exception the PR
  // removes): `git add --all` skipped it, the run went green with the manifest naming a file the commit lacked, and
  // the validator went red on the target's next PR. The commit changes exactly the rows the summary says changed on
  // disk plus what the rungs and the after-sync command reported: a bracketed path stages itself and not the sibling its glob form matches, a
  // released record's absent file is not asked of git, and a row naming a path git cannot find fails the run.
  test.each<{
    reason: string;
    written: (root: string) => SyncReport;
    verdict: string;
    diff: string[] | null;
    issue: string[];
  }>([
    {
      reason:
        "the ignored file, the bracketed file, the rung's edit, and the after-sync command's edit are in the commit beside the manifest",
      written: (root) => writtenTree(root, BUILD),
      verdict: "opened",
      diff: WRITTEN_DIFF,
      issue: [],
    },
    {
      reason: "a written row git cannot find fails the delivery with git's line naming the path",
      written: (root) => {
        const summary = writtenTree(root, BUILD);
        summary.written.push({
          path: MISSING_PATH,
          class: "managed",
          change: "created",
          detail: "",
        });
        return summary;
      },
      verdict: "failed",
      diff: null,
      issue: ["staging the written paths failed in the checkout", MISSING_PATH_LINE],
    },
  ])("over a real checkout, $reason", ({ written, verdict, diff, issue }) => {
    const result = run({ written });
    silent(result);
    expect(result.verdict).toBe(verdict);
    if (diff === null) {
      expect(fixtureGit(result.target, ["log", "--format=%s"])).toBe("base");
    } else {
      expect(committedDiff(result.target)).toEqual(diff);
      expect(fixtureGit(result.target, ["log", "-1", "--format=%s"])).toBe(prTitle(BUILD));
      expect(fixtureGit(result.target, ["symbolic-ref", "HEAD"])).toBe(
        "refs/heads/automation/repo-platform",
      );
    }
    for (const text of issue) expect(result.issueBody).toContain(text);
  });

  // The incoming revision may need review, so an armed PR is disarmed before the branch moves under it, and the
  // base follows the checkout's branch (a renamed default branch). Drifted, auto-merge would fire on an unreviewed hold.
  test("an existing armed PR is disarmed before the push, refreshed onto the checkout's branch, and left disarmed when the report holds", () => {
    const result = run({
      hold: true,
      pulls: [ownPull(12, true)],
      stub: { STUB_DIRTY: "1", STUB_TIP: "0123456789012345678901234567890123456789" },
    });
    silent(result);
    expect(result.verdict).toBe("refreshed");
    const disarmAt = result.sequence.findIndex((line) => line.includes("--disable-auto"));
    const pushAt = result.sequence.findIndex((line) => / push /.test(line));
    expect(disarmAt).toBeGreaterThanOrEqual(0);
    expect(pushAt).toBeGreaterThan(disarmAt);
    expect(calls(result.git, "push")[0]).toContain(
      "--force-with-lease=automation/repo-platform:0123456789012345678901234567890123456789",
    );
    expect(result.writes.map((write) => write.path)).toEqual([`PATCH ${REPO}/pulls/12`]);
    const { body, ...refresh } = fields(result.writes[0]);
    expect(refresh).toEqual({ title: prTitle(BUILD), base: "main" });
    expect(body).toContain(REPORT.trimEnd());
    expect(merges(result)).toEqual([DISARM]);
    expect(result.log).toContain("holds the PR for review");
  });

  // A failed step still ends the row with a verdict and an issue carrying that step's own log (the writer's report,
  // the checkout's clone log); nothing is committed or pushed, and a failed clone's directory is not asked anything.
  test.each<{
    reason: string;
    options: Options;
    says: string[];
    gitAsked: boolean;
  }>([
    {
      reason: "a failed writer",
      options: { writer: "failure" },
      says: ["the writer exited with an error", REPORT.trimEnd()],
      gitAsked: true,
    },
    {
      reason: "a failed after-sync command",
      options: { afterSync: "failure" },
      says: ["the after-sync command exited with an error", REPORT.trimEnd()],
      gitAsked: true,
    },
    {
      reason: "a failed checkout",
      options: {
        checkout: "failure",
        writer: "skipped",
        checkoutLog: "$ git clone -> exit 128\nfatal: could not read from remote\n",
      },
      says: ["the target checkout failed", "## Checkout log", "fatal: could not read from remote"],
      gitAsked: false,
    },
  ])(
    "$reason files the issue with its log and records the failed verdict, touching no tree",
    ({ options, says, gitAsked }) => {
      const result = run(options);
      silent(result);
      expect(result.exitCode).toBe(0);
      expect(result.verdict).toBe("failed");
      expect(result.writes.map((write) => write.path)).toEqual([`POST ${REPO}/issues`]);
      expect(fields(result.writes[0]).title).toBe(FAILURE_ISSUE_TITLE);
      for (const line of says) expect(result.issueBody).toContain(line);
      expect(calls(result.git, "commit")).toEqual([]);
      expect(calls(result.git, "push")).toEqual([]);
      if (!gitAsked) expect(result.git).toEqual([]);
    },
  );

  // symbolic-ref, not rev-parse --abbrev-ref: a tag named main answers heads/main under the latter. A ref outside
  // refs/heads/, an empty answer, and a git error are all refused with git's own words in the report, and every
  // git failure before the commit files with its reason and stops there.
  test.each<{
    read: string;
    stub: Record<string, string>;
    reason: string;
    logged: string;
    git: string[];
  }>([
    {
      read: "fails at git add",
      stub: { STUB_ADD_FAIL: "1" },
      reason: "staging the written paths failed in the checkout",
      logged: "$ git add -> exit 128\nfatal: unable to stage",
      git: ["config", "config", "add"],
    },
    {
      read: "errors",
      stub: { STUB_HEAD: "error" },
      reason: "git symbolic-ref failed in the target",
      logged: "$ git symbolic-ref -> exit 128\nfatal: not a git repository: target",
      git: ["config", "config", "add", "diff", "symbolic-ref"],
    },
    {
      read: "finds HEAD detached",
      stub: { STUB_HEAD: "detached" },
      reason: "git symbolic-ref failed in the target",
      logged: "$ git symbolic-ref -> exit 128\nfatal: ref HEAD is not a symbolic ref",
      git: ["config", "config", "add", "diff", "symbolic-ref"],
    },
    {
      read: "answers a ref outside refs/heads/",
      stub: { STUB_HEAD: "refs/remotes/origin/main" },
      reason: "the target checkout is not on a branch",
      logged: "$ git symbolic-ref -> exit 0",
      git: ["config", "config", "add", "diff", "symbolic-ref"],
    },
    {
      read: "answers nothing on exit 0",
      stub: { STUB_HEAD: "empty" },
      reason: "the target checkout is not on a branch",
      logged: "$ git symbolic-ref -> exit 0",
      git: ["config", "config", "add", "diff", "symbolic-ref"],
    },
  ])(
    "a checkout whose branch read $read files that failure, with git's words, before any branch or commit",
    ({ stub, reason, logged, git }) => {
      const result = run({ stub: { STUB_DIRTY: "1", ...stub } });
      silent(result);
      expect(result.verdict).toBe("failed");
      expect(result.issueBody).toContain(
        `The repo-platform sync for this repository failed: ${reason}.`,
      );
      expect(result.issueBody).toContain(`## Delivery log\n\n\`\`\`text\n`);
      expect(result.issueBody).toContain(`${logged}\nfiling the failure report: ${reason}`);
      expect(result.git.map((argv) => argv[3])).toEqual(git);
    },
  );

  // git prints the token URL in its 403; the redaction is the one thing between the PAT and a public issue body.
  test("a refused push files the issue with git's redacted error and reopens an existing report", () => {
    const result = run({
      issues: [report(41, "closed")],
      stub: { STUB_DIRTY: "1", STUB_PUSH_FAIL: "1" },
    });
    silent(result);
    expect(result.verdict).toBe("failed");
    expect(result.writes.map((write) => write.path)).toEqual([`PATCH ${REPO}/issues/41`]);
    expect(result.issueBody).toContain("pushing the automation branch failed");
    expect(result.issueBody).toContain("https://***@github.com/o/r.git");
    expect(result.issueBody).not.toContain(PAT);
    expect(result.log).not.toContain(PAT);
  });

  // GitHub lists issues created-ascending, pull requests among them; the open report is the one being watched, so it
  // outranks an older closed one, whether the delivery closes it or reopens it, and a pull request or an issue of
  // another title is never the report.
  const MIXED = [
    { ...report(5, "open"), pull_request: {} },
    { ...report(6, "open"), title: "another issue" },
    report(8, "closed"),
    report(12, "open"),
  ];
  test.each<{
    reason: string;
    stub: Record<string, string>;
    issues: object[];
    verdict: string;
    patches: string[][];
  }>([
    {
      reason: "a clean delivery closes the one open report",
      stub: {},
      issues: [report(41, "open")],
      verdict: "opened",
      patches: [["41", "closed"]],
    },
    {
      reason: "a clean delivery",
      stub: {},
      issues: MIXED,
      verdict: "opened",
      patches: [["12", "closed"]],
    },
    {
      reason: "a failed delivery",
      stub: { STUB_PUSH_FAIL: "1" },
      issues: MIXED,
      verdict: "failed",
      patches: [["12", "open"]],
    },
  ])(
    "$reason addresses the open failure report, never the older closed one",
    ({ stub, issues, verdict, patches }) => {
      const result = run({ issues, stub: { STUB_DIRTY: "1", ...stub } });
      silent(result);
      expect(result.verdict).toBe(verdict);
      expect(
        result.writes
          .filter((write) => write.path.startsWith(`PATCH ${REPO}/issues/`))
          .map((write) => [write.path, fields(write).state]),
      ).toEqual(patches.map(([number, state]) => [`PATCH ${REPO}/issues/${number}`, state]));
    },
  );

  // The failed verdict is written only once the issue exists; otherwise verdict.ts's row step goes red instead of
  // reading a stale verdict as a delivery.
  // What would drift silently: a summary the delivery cannot read crashing the step, with a stack in the public log
  // and no verdict, instead of the failure issue every other failure files.
  test.each([
    { what: "not JSON", summaryText: "{" },
    { what: "JSON of another shape", summaryText: '{"hold": false}' },
  ])("a summary that is $what files the failure and says nothing publicly", ({ summaryText }) => {
    const result = run({ summaryText });
    silent(result);
    expect({ exitCode: result.exitCode, verdict: result.verdict }).toEqual({
      exitCode: 0,
      verdict: "failed",
    });
    expect(result.issueBody).toContain("failed: the writer's summary is not a sync report.");
  });

  // The delivery log is tailed into the target's issue and GitHub's error body can quote anything: the log carries the
  // call and its status alone.
  test.each<{ reason: string; replies: FakeRoutes; logged: string }>([
    {
      reason: "the issue write refused",
      replies: {
        [`POST ${REPO}/issues`]: [{ status: 403, body: { message: "REFUSAL-TEXT for token-bot" } }],
      },
      logged: "$ GET user -> ok\n$ GET issues -> ok\n$ POST issues -> HTTP 403\n",
    },
    {
      reason: "the report's lookup unanswered",
      replies: { [`${REPO}/issues`]: [{ status: 502, body: { message: "REFUSAL-TEXT" } }] },
      logged: "$ GET user -> ok\n$ GET issues -> HTTP 502\n",
    },
  ])(
    "a failure the target cannot take ($reason) leaves no verdict and exits red",
    ({ replies, logged }) => {
      const result = run({ writer: "failure", replies });
      silent(result);
      expect(result.exitCode).toBe(1);
      expect(result.verdict).toBeNull();
      expect(result.log).toBe(
        `filing the failure report: the writer exited with an error\n${logged}`,
      );
    },
  );
});

describe("failureBody", () => {
  // CommonMark: a fence closes on a run at least as long, so each fence must exceed the longest run the log quotes.
  test("fences each log tail past its longest backtick run and skips empty logs", () => {
    const body = failureBody({
      runUrl: "u",
      build: BUILD,
      reason: "r",
      checkoutLog: "",
      syncLog: "a ````` b\n",
      deliverLog: "",
    });
    expect(body).toContain("``````text\na ````` b\n``````");
    expect(body).not.toContain("Delivery log");
    expect(body).not.toContain("Checkout log");
  });

  // The failure issue carries the END of a long log, where git and the writer put their last words; keeping the
  // head instead would drop the diagnostic and the issue would still read as complete.
  test("tail keeps the last bytes of a long log and says how much it dropped", () => {
    const dir = temp.dir("deliver-tail-");
    const file = join(dir, "log");
    writeFileSync(file, `${"x".repeat(50)}END`);
    expect(tail(file, 10)).toBe("... (43 earlier bytes not shown)\nxxxxxxxEND");
    expect(tail(join(dir, "missing"))).toBe("");
  });

  // UTF-8: a byte cut can land inside a character, and the quote would then open with U+FFFD in place of it.
  test("tail starts on a character boundary when the byte cut lands inside one", () => {
    const file = join(temp.dir("deliver-tail-"), "log");
    writeFileSync(file, "path/\u00e9t\u00e9 \u{1F600}END");
    expect([8, 7, 6, 5, 4].map((bytes) => tail(file, bytes))).toEqual([
      "... (10 earlier bytes not shown)\n \u{1F600}END",
      "... (11 earlier bytes not shown)\n\u{1F600}END",
      "... (15 earlier bytes not shown)\nEND",
      "... (15 earlier bytes not shown)\nEND",
      "... (15 earlier bytes not shown)\nEND",
    ]);
  });
});

describe("closedFences", () => {
  // markdown-it has no "closed" flag on a fence token; deliver.ts reads it from the token's line span against its
  // content, and the closer it appends is the opener's own run. The library's closing rule itself is not pinned.
  test.each([
    { text: "```\nx", closed: "```\nx\n```", reason: "a three-backtick fence left open" },
    { text: "```diff", closed: "```diff\n```", reason: "a fence cut right after its opener" },
    {
      text: "````diff\n ```\nx",
      closed: "````diff\n ```\nx\n````",
      reason: "a four-backtick fence: the quoted three cannot close it",
    },
    { text: "```\nx\n```", closed: "```\nx\n```", reason: "a closed fence" },
    { text: "no fence", closed: "no fence", reason: "no fence" },
  ])("$reason", ({ text, closed }) => {
    expect(closedFences(text)).toBe(closed);
  });
});

describe("boundedReport", () => {
  const review =
    "\n### Review\n\nHold for review: **yes**\n\n- local edits replaced in README.md\n";
  const MARKER = "\n\n> [!WARNING]\n> ";
  const CUT = / characters of this section were cut to fit GitHub's body limit\.\n/;
  const omitted = (text: string) =>
    [...text.matchAll(/> (\d+) characters of this section were cut/g)].map((m) => Number(m[1]));
  const longLine = `+${"x".repeat(70_000)}`;
  const longDiff = `## Sync report\n\n### Replaced local edits\n\n\`\`\`diff\n${longLine}\n\`\`\``;

  // GitHub refuses a body past 65,536 characters after the branch is pushed, so the report is cut on a line
  // boundary; the marker and the Review section must render as Markdown, so the fence is closed first. A report
  // under the cap is untouched (the control).
  test("a report over the cap is cut on a line boundary, its Review section kept whole", () => {
    expect(boundedReport(`## Sync report\n${review}`)).toBe(`## Sync report\n${review}`);
    const report = `${longDiff}${review}`;
    const bounded = boundedReport(report);
    expect(bounded.length).toBeLessThanOrEqual(BODY_CAP);
    expect(bounded.startsWith("## Sync report\n\n### Replaced local edits")).toBe(true);
    expect(bounded).not.toContain(longLine);
    expect(bounded).toContain("```diff\n```\n\n> [!WARNING]");
    expect(omitted(bounded)).toEqual([`\n${longLine}\n\`\`\``.length]);
    expect(bounded.endsWith(review)).toBe(true);
    const body = prBody({
      operator: "o/r",
      build: BUILD,
      runUrl: "u",
      report,
      addModules: "",
      registrationChanged: false,
    });
    expect(body.length).toBeLessThan(65_536);
  });

  // The ranking: the Review section takes its room first, then the tables and notes, then the diffs; a section
  // with no room left leaves no trace rather than a dangling heading, and one marker stands for each cut section.
  // An `accounted` row reads that marker's exact count back from the cut section's kept prefix.
  const reasons = (count: number) =>
    Array.from({ length: count }, (_, i) => `- mirror skills/${i}/LICENSE.md refused`).join("\n");
  const header = "## Sync report\n";
  const written = "\n### Written\n\n| Path |\n| --- |\n| `a` |\n";
  const replaced = `\n### Replaced local edits\n\n\`\`\`diff\n${"+d\n".repeat(200)}\`\`\`\n`;
  const retired = `\n### Retired\n\n| Path |\n| --- |\n${"| `r` |\n".repeat(20)}`;
  const bigReview = `\n### Review\n\nHold for review: **yes**\n\n${reasons(1_750)}\n`;
  test.each<{
    reason: string;
    report: string;
    cap: number;
    head: string;
    tail: string | RegExp;
    present: string[];
    absent: string[];
    accounted?: (bounded: string) => number;
  }>([
    {
      reason:
        "an oversized Review section behind an oversized diff keeps its heading and leading reasons; the diff leaves no trace",
      report: `${longDiff}${bigReview}`,
      cap: BODY_CAP,
      head: header,
      tail: CUT,
      present: [
        "\n### Review\n\nHold for review: **yes**\n\n- mirror skills/0/LICENSE.md refused\n",
        "- mirror skills/1000/LICENSE.md refused\n",
      ],
      absent: [longLine, "Replaced local edits"],
    },
    {
      reason: "the tables and notes take their room before the diffs when both cannot fit",
      report: `${header}${written}${replaced}${retired}${review}`,
      cap: header.length + written.length + retired.length + review.length + 200,
      head: `${header}${written}\n### Replaced local edits\n\n\`\`\`diff\n+d\n`,
      tail: `${retired}${review}`,
      present: [],
      absent: [],
      // The kept lines, the closing fence, and the marker are all that stand for the diff section, and the marker
      // accounts for the rest of it.
      accounted: (bounded) => {
        const section = bounded.slice(
          header.length + written.length,
          -(retired.length + review.length),
        );
        const kept = section.slice(0, section.indexOf(MARKER)).replace(/\n```$/, "");
        expect(replaced.startsWith(kept)).toBe(true);
        return replaced.length - kept.length;
      },
    },
    {
      reason: "a Review section that alone exceeds the cap is cut too",
      report: `## Sync report\n\n### Review\n\nHold for review: **yes**\n\n${reasons(3000)}\n`,
      cap: BODY_CAP,
      head: "## Sync report\n\n### Review\n\nHold for review: **yes**",
      tail: CUT,
      present: [],
      absent: [],
    },
  ])("$reason", ({ report, cap, head, tail, present, absent, accounted }) => {
    expect(report.length).toBeGreaterThan(cap);
    const bounded = boundedReport(report, cap);
    expect(bounded.length).toBeLessThanOrEqual(cap);
    expect(bounded.startsWith(head)).toBe(true);
    if (typeof tail === "string") expect(bounded.endsWith(tail)).toBe(true);
    else expect(bounded).toMatch(new RegExp(`${tail.source}$`));
    for (const text of present) expect(bounded).toContain(text);
    for (const text of absent) expect(bounded).not.toContain(text);
    expect(omitted(bounded)).toHaveLength(1);
    if (accounted !== undefined) expect(omitted(bounded)).toEqual([accounted(bounded)]);
  });

  // Cross-file with report.ts: the section split on "\n### " and the REVIEW_HEADING and REPLACED_HEADING
  // constants must match renderReport's headings, and the hold reasons (what the reviewer reads) survive any cut.
  test("a rendered report keeps every hold reason, table, and note whole; only the diffs are cut", () => {
    const outcome: SyncOutcome = {
      build: BUILD,
      modules: ["bun"],
      private: false,
      written: Array.from({ length: 40 }, (_, i) => ({
        path: `docs/page-${i}.md`,
        class: "managed",
        change: "updated",
        detail: "",
      })),
      replaced: Array.from({ length: 3 }, (_, i) => ({
        path: `src/file-${i}.ts`,
        diff: `--- src/file-${i}.ts\n+++ src/file-${i}.ts\n@@ -1,1 +1,1 @@\n-${"y".repeat(30_000)}\n+${"z".repeat(30_000)}`,
      })),
      retired: [{ path: "old.yml", outcome: "held", detail: "edited locally" }],
      notes: ["unknown module dropped: unknown-one"],
      mirrors: [],
      templates: {},
    };
    const report = renderReport(buildReport(outcome));
    expect(report.length).toBeGreaterThan(BODY_CAP);
    const bounded = boundedReport(report);
    expect(bounded.length).toBeLessThanOrEqual(BODY_CAP);
    for (const reason of holdReasons(outcome)) expect(bounded).toContain(`- ${reason}\n`);
    for (const row of outcome.written) {
      expect(bounded).toContain(`| \`${row.path}\` | managed | updated |`);
    }
    expect(bounded).toContain("| `old.yml` | held | edited locally |");
    expect(bounded).toContain("- unknown module dropped: unknown-one");
    expect(bounded).toContain("#### `src/file-0.ts`");
    expect(bounded).not.toContain("z".repeat(30_000));
    expect(omitted(bounded)).toHaveLength(1);
    expect(omitted(bounded)[0]).toBeGreaterThan(report.length - BODY_CAP);
  });

  // The exhaustive sweep over every cap: a half heading or a dangling heading is exactly the silent drift a
  // boundary bug produces, and this is the case that holds the Review-first ranking.
  test("a cut section keeps its whole heading line or leaves no trace, at every cap", () => {
    const wide = `\n### Written\n\n| Path |\n| --- |\n${"| `a` |\n".repeat(30)}`;
    const report = `${header}${wide}${review}`;
    const seen = { dropped: 0, headed: 0 };
    for (let cap = header.length + review.length; cap < report.length; cap++) {
      const bounded = boundedReport(report, cap);
      expect(bounded.length).toBeLessThanOrEqual(cap);
      expect(bounded.startsWith(header)).toBe(true);
      expect(bounded.endsWith(review)).toBe(true);
      if (bounded === `${header}${review}`) {
        seen.dropped++;
      } else {
        expect(bounded.startsWith(`${header}\n### Written\n`)).toBe(true);
        expect(omitted(bounded)).toHaveLength(1);
        seen.headed++;
      }
    }
    expect(seen.dropped).toBeGreaterThan(0);
    expect(seen.headed).toBeGreaterThan(0);
  });

  // Cross-file with markdown_code.ts fenced (one backtick longer than any quoted run) against deliver.ts closedFences:
  // three backticks would leave the marker and the Review section rendering as code.
  test("a cut inside a four-backtick fence (a diff quoting a fence line) is closed with four backticks", () => {
    const outcome: SyncOutcome = {
      build: BUILD,
      modules: ["bun"],
      private: false,
      written: [],
      replaced: [
        {
          path: "README.md",
          diff: `--- README.md\n+++ README.md\n@@ -1,3 +1,3 @@\n \`\`\`\n-old\n+${"x".repeat(70_000)}\n \`\`\``,
        },
      ],
      retired: [],
      notes: [],
      mirrors: [],
      templates: {},
    };
    const report = renderReport(buildReport(outcome));
    expect(report).toContain("````diff\n");
    const bounded = boundedReport(report);
    expect(bounded.length).toBeLessThanOrEqual(BODY_CAP);
    expect(bounded).toContain("@@ -1,3 +1,3 @@\n ```\n-old\n````\n\n> [!WARNING]");
    expect(bounded.endsWith(review)).toBe(true);
  });
});
