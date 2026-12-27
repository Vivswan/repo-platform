import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import {
  fetchText,
  fetchUpstream,
  normalizeUpstream,
  UpstreamBodies,
  UpstreamFailure,
} from "../../../.github/scripts/sync/writer/upstream.ts";
import { parseFilesConfig, upstreamRefs } from "../../../actions/plan/files_config.ts";
import type { LoopbackServer } from "../../shared/loopback_server.ts";
import { serveUpstream } from "../../shared/upstream_server.ts";

const FIXTURES = join(import.meta.dir, "../../ci/sync_end_to_end/fixtures");
const config = parseFilesConfig(readFileSync(join(FIXTURES, "files.yml"), "utf-8"));
const refs = upstreamRefs(config.files);
const SHA = "0123456789abcdef0123456789abcdef01234567";
const ref = (path: string) => ({ repository: "github/gitignore", sha: SHA, path });
let served: LoopbackServer;
beforeAll(() => {
  served = serveUpstream(join(FIXTURES, "upstream"));
});
afterAll(() => served.stop());

// A test that spawns the writer without --upstream passes online and fails offline, so the roster is pinned. A spawner
// resolves the script path with join() or resolve(); a bare path literal is data (deliveredBySync's table names the
// writer).
test("every test that runs the writer, directly or through a script, passes --upstream, so no test reaches the real host", () => {
  const root = join(import.meta.dir, "../../..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf-8");
  const WRITER = ".github/scripts/sync/writer/sync.ts";
  const spawners = [
    WRITER,
    ...[...new Glob(".github/scripts/**/*.ts").scanSync(root)].filter(
      (rel) => rel !== WRITER && read(rel).includes("sync/writer/sync.ts"),
    ),
  ].map((rel) => rel.slice(rel.lastIndexOf("/") + 1));
  expect(spawners).toEqual(["sync.ts", "write_fleet_lint_tree.ts"]);
  const spawns = (text: string, name: string) =>
    new RegExp(`\\b(?:join|resolve)\\([^()]*/${name.replaceAll(".", "\\.")}",?\\s*\\)`).test(text);
  const tests = [...new Glob("tests/**/*.test.ts").scanSync(root)]
    .filter((rel) => spawners.some((name) => spawns(read(rel), name)))
    .sort();
  expect(tests.length).toBeGreaterThanOrEqual(4);
  expect(tests.filter((rel) => !read(rel).includes("--upstream"))).toEqual([]);
});

describe("normalizeUpstream", () => {
  test.each([
    ["CRLF line endings", "a\r\nb\r\n", "a\nb"],
    ["a bare CR inside a line, which is not a line ending", "Icon[\r]\n", "Icon[\r]"],
    ["trailing spaces and tabs on any line", "# c  \nx\t\n", "# c\nx"],
    ["surrounding blank lines, whitespace-only ones included", " \n\nx\n \t\n", "x"],
    [
      "an indented first line, which a trim would flatten",
      "  - name: x\n    v: 1\n",
      "  - name: x\n    v: 1",
    ],
  ])("%s", (_case, input, expected) => {
    expect(normalizeUpstream(input)).toBe(expected);
  });
});

/** fetchText with no wait between tries, so a test of the failure lines does not sleep. */
const atOnce = (url: string) => fetchText(url, {}, 0);

describe("fetchUpstream", () => {
  test("fetches every ref once from the host, normalized, and a ref named twice once", async () => {
    const urls: string[] = [];
    const bodies = await fetchUpstream([...refs, ...refs], served.host, (url) => {
      urls.push(url);
      return fetchText(url);
    });
    const paths = [
      "Global/Windows.gitignore",
      "Global/macOS.gitignore",
      "Global/Linux.gitignore",
      "Node.gitignore",
      "Bun.gitignore",
    ];
    expect(urls).toEqual(paths.map((path) => `${served.host}/github/gitignore/${SHA}/${path}`));
    expect(paths.map((path) => bodies.body(ref(path)))).toEqual([
      "Thumbs.db",
      ".DS_Store\nIcon[\r]",
      "*~",
      "*.log",
      "bun.lockb",
    ]);
    expect(() => bodies.body(ref("Rust.gitignore"))).toThrow(
      `github/gitignore/${SHA}/Rust.gitignore was not fetched`,
    );
    expect(() => new UpstreamBodies(new Map()).body(ref("x"))).toThrow(
      `github/gitignore/${SHA}/x was not fetched`,
    );
  });

  // Every failure is an UpstreamFailure, the class check.ts tells from the writer's refusals: one branch throwing a
  // plain Error would read as a refusal, and the fleet's check as findings, again.
  async function failing(promise: Promise<unknown>, message: string): Promise<void> {
    await expect(promise).rejects.toBeInstanceOf(UpstreamFailure);
    await expect(promise).rejects.toHaveProperty("message", message);
  }

  test("a path the host does not serve rejects with the fixed HTTP line, before any body is kept", async () => {
    await failing(
      fetchUpstream([ref("Node.gitignore"), ref("Gone.gitignore")], served.host),
      `GET ${served.host}/github/gitignore/${SHA}/Gone.gitignore failed: HTTP 404`,
    );
  });

  test("a 2xx that is not 200 rejects too: an empty 204 body would render a heading over nothing", async () => {
    const noContent = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 204 }),
    });
    try {
      await failing(
        fetchUpstream(refs, `http://127.0.0.1:${noContent.port}`),
        `GET http://127.0.0.1:${noContent.port}/github/gitignore/${SHA}/Global/Windows.gitignore failed: HTTP 204`,
      );
    } finally {
      noContent.stop(true);
    }
  });

  test("a body that breaks off after the headers rejects with the fixed body line", async () => {
    // A raw socket: Bun.serve computes Content-Length from the Response, so only a socket can announce 100 bytes and send 6.
    let connections = 0;
    const truncating = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open() {
          connections++;
        },
        data(socket) {
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nThumbs");
          socket.end();
        },
      },
    });
    try {
      await failing(
        fetchUpstream(refs, `http://127.0.0.1:${truncating.port}`, atOnce),
        `GET http://127.0.0.1:${truncating.port}/github/gitignore/${SHA}/Global/Windows.gitignore failed while its body was read after 3 attempts`,
      );
      expect(connections).toBe(3);
    } finally {
      truncating.stop(true);
    }
  });

  test("a host that does not answer rejects with the fixed network line, never the runtime's text", async () => {
    const dead = serveUpstream(join(FIXTURES, "upstream"));
    dead.stop();
    await failing(
      fetchUpstream(refs, dead.host, atOnce),
      `GET ${dead.host}/github/gitignore/${SHA}/Global/Windows.gitignore failed before a response (network, TLS, or timeout) after 3 attempts`,
    );
  });

  // The raw-content host answered 503 to one pinned file on four runs in two days: without the retries each such flake
  // costs a re-run by hand, and with them a real outage still fails on the third try.
  describe("a transient failure is tried again, a final one is not", () => {
    /** A host answering `statuses` in order, then 200 "ok"; `calls` is how many requests it saw. */
    function answering(statuses: number[]) {
      let calls = 0;
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          const status = statuses[calls] ?? 200;
          calls++;
          return status === 200 ? new Response("ok") : new Response("down", { status });
        },
      });
      return {
        url: `http://127.0.0.1:${server.port}/x`,
        calls: () => calls,
        stop: () => server.stop(true),
      };
    }

    test("a 503 twice, then 200: the body, on the third request", async () => {
      const host = answering([503, 503]);
      try {
        expect(await fetchText(host.url, {}, 0)).toBe("ok");
        expect(host.calls()).toBe(3);
      } finally {
        host.stop();
      }
    });

    test("a 503 every time: the fixed line naming the attempts, after three requests with 1 and 4 units of wait between", async () => {
      const host = answering([503, 503, 503, 503]);
      const sleep = spyOn(Bun, "sleep").mockImplementation(() => Promise.resolve());
      try {
        await failing(
          fetchText(host.url, {}, 5),
          `GET ${host.url} failed: HTTP 503 after 3 attempts`,
        );
        expect(host.calls()).toBe(3);
        expect(sleep.mock.calls).toEqual([[5], [20]]);
      } finally {
        sleep.mockRestore();
        host.stop();
      }
    });

    test("a 404 is final: one request, the plain line", async () => {
      const host = answering([404, 200]);
      try {
        await failing(fetchText(host.url, {}, 0), `GET ${host.url} failed: HTTP 404`);
        expect(host.calls()).toBe(1);
      } finally {
        host.stop();
      }
    });
  });
});
