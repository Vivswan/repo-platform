import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { boundedSpawnSync } from "../shared/bounded_spawn";
import { tempDirs } from "../shared/temp_dir";

/** Scratch directories, removed with the suite. */
const temp = tempDirs();

/** The runner under test. */
const AFTER_SYNC = new URL("../../.github/scripts/sync/after_sync.ts", import.meta.url).pathname;

/** A registration with no command; the tests append theirs. */
const REGISTRATION = "modules: []\nproject:\n  name: Demo\n  slug: demo\n  description: A demo\n";

/** A command of the checkout that writes one file, reports two paths (one twice, one line CRLF), speaks on stderr without a final newline, then exits as told. */
const command = (exit: number) =>
  [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("moved.txt", process.cwd());',
    'console.log("moved.txt\\r\\nshared.md\\nmoved.txt");',
    'process.stderr.write("after err");',
    `process.exit(${exit});`,
    "",
  ].join("\n");

function checkout(afterSync: string | null, exit = 0): string {
  const root = temp.dir("after-sync-checkout-");
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(
    join(root, ".repo-platform.yml"),
    afterSync === null ? REGISTRATION : `${REGISTRATION}after_sync: ${afterSync}\n`,
  );
  writeFileSync(join(root, "after.ts"), command(exit));
  return root;
}

function run(checkout: string, runnerTemp: string) {
  return boundedSpawnSync([process.execPath, AFTER_SYNC, checkout], {
    env: { ...process.env, RUNNER_TEMP: runnerTemp },
  });
}

describe("after_sync.ts", () => {
  // The after-sync contract of docs/platform/sync/operator.md: the command runs in the checkout, its stderr stays
  // out of the report (the runner's own stderr is empty on success, the log file holds it), its stdout is the
  // paths the delivery stages (deduplicated, NUL-separated), and the runner's own stdout is
  // the report's section.
  test("a declared command runs in the checkout; its paths are listed once each and its section reports them", () => {
    const root = checkout("bun after.ts");
    const runnerTemp = temp.dir("after-sync-temp-");
    expect(run(root, runnerTemp)).toEqual({
      exitCode: 0,
      stdout: "\n### After sync\n\n`bun after.ts` wrote:\n\n- `moved.txt`\n- `shared.md`\n",
      stderr: "",
    });
    expect(readFileSync(join(runnerTemp, "after-sync.log"), "utf-8")).toBe("after err");
    expect(readFileSync(join(root, "moved.txt"), "utf-8")).toBe(root);
    expect(readFileSync(join(runnerTemp, "after-sync.txt"), "utf-8")).toBe(
      "moved.txt\0shared.md\0",
    );
  });

  test("a registration without the key runs nothing and leaves an empty list", () => {
    const root = checkout(null);
    const runnerTemp = temp.dir("after-sync-temp-");
    expect(run(root, runnerTemp)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(existsSync(join(root, "moved.txt"))).toBe(false);
    expect(readFileSync(join(runnerTemp, "after-sync.txt"), "utf-8")).toBe("");
  });

  test("a command that prints nothing is reported as having written nothing", () => {
    const root = checkout("bun quiet.ts");
    writeFileSync(join(root, "quiet.ts"), "");
    const runnerTemp = temp.dir("after-sync-temp-");
    expect(run(root, runnerTemp)).toEqual({
      exitCode: 0,
      stdout: "\n### After sync\n\n`bun quiet.ts` wrote nothing.\n",
      stderr: "",
    });
    expect(readFileSync(join(runnerTemp, "after-sync.txt"), "utf-8")).toBe("");
  });

  test("a command whose executable the checkout cannot start is named, and no list is written", () => {
    const root = checkout("no-such-after-sync-binary after.ts");
    const runnerTemp = temp.dir("after-sync-temp-");
    const result = run(root, runnerTemp);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /^the after-sync command no-such-after-sync-binary after\.ts could not start: /,
    );
    expect(existsSync(join(runnerTemp, "after-sync.txt"))).toBe(false);
  });

  // A failed command's paths are never staged: the list is not written, and the step ends with the command's exit;
  // its stderr reaches the writer's log here, the one place the failure report quotes, on a line of its own.
  test("a failing command ends the run with its exit, its stderr passed through, and no list written", () => {
    const root = checkout("bun after.ts", 3);
    const runnerTemp = temp.dir("after-sync-temp-");
    expect(run(root, runnerTemp)).toEqual({
      exitCode: 3,
      stdout: "",
      stderr: "after err\nthe after-sync command bun after.ts exited with 3\n",
    });
    expect(readFileSync(join(runnerTemp, "after-sync.log"), "utf-8")).toBe("after err");
    expect(existsSync(join(runnerTemp, "after-sync.txt"))).toBe(false);
  });
});
