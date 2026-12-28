// Named incident: a semgrep bump regenerated its lock in a workspace whose UV_INDEX named a private package mirror, and
// every registry and wheel URL came back on that mirror with the hashes unchanged, so nothing else noticed. A fleet
// runner cannot reach such a host, and `uv run --locked` fetches exactly the URLs the lock names.

import { expect, test } from "bun:test";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../shared/action_step";

const LOCKS = globSync("actions/*/uv.lock", { cwd: REPO_ROOT }).sort();
const PUBLIC_PYPI = ["files.pythonhosted.org", "pypi.org"];
const CONTROL_LOCK = [
  'source = { registry = "https://mirror.example.com/pypi/simple/" }',
  'url = "https://files.pythonhosted.org/packages/example.whl"',
].join("\n");

/** Every host `lock` names in an http(s) URL, each once, sorted. The lock is read as text, so any field is judged. */
function hostsNamed(lock: string): string[] {
  const hosts = (lock.match(/https?:\/\/[^"\s]+/g) ?? []).map((url) => new URL(url).hostname);
  return [...new Set(hosts)].sort();
}

test("every action's uv.lock names public PyPI alone, so a lock regenerated behind a private index never ships", () => {
  const judged = Object.fromEntries(
    LOCKS.map((lock) => [lock, hostsNamed(readFileSync(join(REPO_ROOT, lock), "utf8"))]),
  );

  expect(LOCKS.length).toBeGreaterThan(0);
  expect(hostsNamed(CONTROL_LOCK)).toEqual(["files.pythonhosted.org", "mirror.example.com"]);
  expect(judged).toEqual(Object.fromEntries(LOCKS.map((lock) => [lock, PUBLIC_PYPI])));
});
