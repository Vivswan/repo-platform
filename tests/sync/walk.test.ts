import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { walkFiles } from "../../.github/scripts/sync/walk.ts";
import { tempDirs } from "../shared/temp_dir";

const temp = tempDirs();

test("walkFiles lists every regular file sorted, no symlink, and skips only the directory names it is given", () => {
  const root = temp.dir("walk-");
  mkdirSync(join(root, "docs"));
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "b.txt"), "b");
  writeFileSync(join(root, "docs", "a.md"), "a");
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "walked too");
  symlinkSync("b.txt", join(root, "link.txt"));
  symlinkSync("docs", join(root, "linked-dir"));
  expect(walkFiles(root)).toEqual(["b.txt", "docs/a.md", "node_modules/pkg/index.js"]);
  expect(walkFiles(root, new Set(["node_modules"]))).toEqual(["b.txt", "docs/a.md"]);
});
