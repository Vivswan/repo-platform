// Every pinned upstream file files.yml names is fetched from the raw-content host once per run and before any file is
// written: a sync that cannot see its upstream writes nothing, and two syncs render the same bytes until the refresh
// workflow moves the pin.

import { refKey, type UpstreamRef } from "../../../../actions/plan/files_config.ts";
import { PLATFORM_NAME } from "../../../../actions/shared/platform.ts";

/** The host every pinned upstream ref is read from; `--upstream` swaps it. */
export const RAW_HOST = "https://raw.githubusercontent.com";

/** Tries per GET: a transient failure (no response, a cut body, a 5xx) is tried again, any other status fails at once. */
const FETCH_ATTEMPTS = 3;

/** The backoff unit: 1 and 4 units of wait between the tries, the REST client's shape. */
const RETRY_BASE_MS = 1_000;

export type Fetch = (url: string, headers?: Record<string, string>) => Promise<string>;

/** A GET that yielded no 200 body. check.ts tells it from the writer's refusals: the bytes were never judged. */
export class UpstreamFailure extends Error {}

/** One GET's outcome: the body, a failure worth another try, or one that is not. */
type Attempt =
  | { kind: "body"; text: string }
  | { kind: "transient" | "final"; failure: UpstreamFailure };

/** CRLF and trailing whitespace would fail the fleet's text gates on the rendered file; only the blank lines around the
 *  body go, so an indented first line (a YAML list item) keeps its indentation, and the renderer owns every newline. */
export function normalizeUpstream(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/** Every message is fixed text: fetch()'s own rejection text is runtime-generated, and this is the run's one error annotation. */
async function attemptText(url: string, headers: Record<string, string>): Promise<Attempt> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "user-agent": `${PLATFORM_NAME}-sync`, ...headers },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    const failure = new UpstreamFailure(
      `GET ${url} failed before a response (network, TLS, or timeout)`,
    );
    return { kind: "transient", failure };
  }

  // 200 alone: a 204 or 206 is "ok" to fetch and would render an empty or partial block.
  if (response.status !== 200) {
    const failure = new UpstreamFailure(`GET ${url} failed: HTTP ${response.status}`);
    return { kind: response.status >= 500 ? "transient" : "final", failure };
  }

  try {
    return { kind: "body", text: await response.text() };
  } catch {
    return {
      kind: "transient",
      failure: new UpstreamFailure(`GET ${url} failed while its body was read`),
    };
  }
}

/** The body of a 200, within FETCH_ATTEMPTS tries; `retryBaseMs` is the backoff unit, 0 in tests. */
export async function fetchText(
  url: string,
  headers: Record<string, string> = {},
  retryBaseMs: number = RETRY_BASE_MS,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptText(url, headers);
    if (outcome.kind === "body") return outcome.text;

    if (outcome.kind === "final") throw outcome.failure;

    if (attempt === FETCH_ATTEMPTS) {
      throw new UpstreamFailure(`${outcome.failure.message} after ${FETCH_ATTEMPTS} attempts`);
    }

    await Bun.sleep(retryBaseMs * attempt * attempt);
  }
}

/** Normalized bodies by refKey; every ref files.yml names is present, so a lookup cannot miss for a ref the grammar admitted. */
export class UpstreamBodies {
  constructor(private readonly bodies: ReadonlyMap<string, string>) {}

  body(ref: UpstreamRef): string {
    const body = this.bodies.get(refKey(ref));
    if (body === undefined) throw new Error(`${refKey(ref)} was not fetched`);
    return body;
  }
}

export async function fetchUpstream(
  refs: UpstreamRef[],
  host: string,
  fetchImpl: Fetch = fetchText,
): Promise<UpstreamBodies> {
  const bodies = new Map<string, string>();
  for (const ref of refs) {
    const key = refKey(ref);
    if (!bodies.has(key)) bodies.set(key, normalizeUpstream(await fetchImpl(`${host}/${key}`)));
  }
  return new UpstreamBodies(bodies);
}
