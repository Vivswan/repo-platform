// LICENSE.md is read byte to byte by the fleet's managed-files check, so a run fact rendered into it (a year read from
// the clock) would redden every repository receiving the fleet license at the year's turn, until a sync rewrote the
// file. The written file is the managed region holding the template with the copyright holder filled in, and nothing
// else of the run.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { placeholderTokens } from "../../.github/scripts/sync/writer/placeholders.ts";
import { parseFilesConfig } from "../../actions/plan/files_config.ts";
import { HTML_REGION_MARKERS } from "../../actions/shared/grammar.ts";
import type { LoopbackServer } from "../shared/loopback_server";
import { syncedCheckout } from "../shared/synced_checkout";
import { tempDirs } from "../shared/temp_dir";
import { spawnStubUpstream } from "../shared/upstream_server";

const temp = tempDirs();
const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const TEMPLATE = readFileSync(join(REPO_ROOT, "files/base/LICENSE.md"), "utf-8");

let upstream: LoopbackServer;
beforeAll(async () => {
  upstream = await spawnStubUpstream(
    parseFilesConfig(readFileSync(join(REPO_ROOT, "files.yml"), "utf-8")),
    temp.dir("license-upstream-"),
  );
});
afterAll(() => upstream.stop());

test("the written LICENSE.md is the region holding the template with the copyright holder alone filled in", () => {
  // Control: the holder is the template's one placeholder, so the one substitution below is the whole render.
  expect(placeholderTokens(TEMPLATE)).toEqual(["copyright_holder"]);

  const target = syncedCheckout({ target: temp.dir("license-"), upstream: upstream.host });
  const written = readFileSync(join(target, "LICENSE.md"), "utf-8");
  const { begin, end } = HTML_REGION_MARKERS;

  expect(written).toBe(`${begin}\n${TEMPLATE.replace("{{copyright_holder}}", "Owner")}${end}\n`);
  expect(written).toContain("\nRequired Notice: Copyright Owner\n");
});
