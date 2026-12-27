import { describe, expect, test } from "bun:test";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  placeholderValues,
  readRegistration,
} from "../../../.github/scripts/sync/writer/registration.ts";
import type { Registration } from "../../../actions/plan/registration.ts";
import { tempDirs } from "../../shared/temp_dir";

const temp = tempDirs();
const SLUG = { owner: "OwnerOrg", name: "my-repo" };
const PROJECT = { name: "My Repo", slug: "myrepo", description: "Does things" };
const PROJECT_YAML = "project: {name: My Repo, slug: myrepo, description: Does things}\n";

describe("placeholderValues", () => {
  // The facts every LICENSE and README render from: the owner and its lower-case form come from the operator's
  // slug, and the holder defaults to the owner with their GitHub page (the address the license points readers at).
  // Nothing comes from the clock: the fleet's managed-files check reads each file byte to byte, so a rendered year
  // would redden every repository receiving the fleet license at the year's turn.
  test.each([
    {
      reason: "a set copyright holder, a public repository",
      copyright_holder: "Owner Inc",
      isPrivate: false,
      expected: "Owner Inc",
    },
    {
      reason: "an unset copyright holder is the owner with their GitHub page, a private repository",
      copyright_holder: undefined,
      isPrivate: true,
      expected: "OwnerOrg (https://github.com/OwnerOrg)",
    },
  ])("$reason", ({ copyright_holder, isPrivate, expected }) => {
    const registration = { modules: [], project: { ...PROJECT, copyright_holder } };
    expect(placeholderValues(registration, SLUG, isPrivate)).toEqual({
      project_name: "My Repo",
      project_slug: "myrepo",
      description: "Does things",
      github_username: "OwnerOrg",
      github_username_lower: "ownerorg",
      copyright_holder: expected,
      private: String(isPrivate),
    });
  });

  // Precedence: flipped, a repository's own label name would be ignored silently and its nightly issues filed
  // under the fleet default; a default alone fills the name. A name neither side gives has no value, and sync.ts
  // refuses a source that uses it.
  test("the registration's own labels win over the module defaults, a default alone fills the name, and a name neither side gives has no value", () => {
    const base = {
      project_name: "My Repo",
      project_slug: "myrepo",
      description: "Does things",
      github_username: "OwnerOrg",
      github_username_lower: "ownerorg",
      copyright_holder: "OwnerOrg (https://github.com/OwnerOrg)",
      private: "false",
    };
    const defaults = {
      fuzzer_label: "fuzz-nightly",
      fuzzer_label_color: "B60205",
      fuzzer_label_description: "Automated nightly fuzz failure",
      nightly_label: "nightly-failure",
      site_label: "docs-link-rot",
    };
    const unlabeled = { modules: [], project: PROJECT };
    expect(placeholderValues(unlabeled, SLUG, false)).toEqual(base);
    expect(placeholderValues(unlabeled, SLUG, false, defaults)).toEqual({
      ...base,
      ...defaults,
    });
    const registration = { ...unlabeled, labels: { fuzzer: "fuzz", site: "rot" } };
    expect(placeholderValues(registration, SLUG, false, defaults)).toEqual({
      ...base,
      ...defaults,
      fuzzer_label: "fuzz",
      site_label: "rot",
    });
  });
});

describe("readRegistration", () => {
  // The registration is the second file the writer trusts as a file (manifest.test.ts pins the first): a link is
  // never read through, and a missing or malformed document is a hard error, not a hold. The grammar's messages
  // are the plan's (tests/actions/plan/registration.test.ts); an unknown module name is judged later by the
  // selector with the plan's words.
  test.each<{ reason: string; text?: string; linked?: boolean; expected: string | Registration }>([
    { reason: "a missing file", expected: "missing from the target repository" },
    { reason: "a link to a valid document", linked: true, expected: "not a regular file" },
    {
      reason: "an unknown top-level key",
      text: `modules: [bun]\n${PROJECT_YAML}projekt: {name: x}\n`,
      expected: ".repo-platform.yml: (top level): Unrecognized key",
    },
    {
      reason: "a duplicated module",
      text: `modules: [bun, bun]\n${PROJECT_YAML}`,
      expected: '.repo-platform.yml: modules.1: duplicate entry "bun"',
    },
    {
      reason: "no module selection",
      text: PROJECT_YAML,
      expected: ".repo-platform.yml: modules: no module selection found",
    },
    {
      reason: "no project block",
      text: "modules: [bun]\n",
      expected: ".repo-platform.yml: project: Invalid input: expected object, received undefined",
    },
    {
      reason: "a module name files.yml does not know",
      text: `modules: [bun, not-a-module]\n${PROJECT_YAML}`,
      expected: { modules: ["bun", "not-a-module"], project: PROJECT },
    },
    {
      reason: "a valid document",
      text: `modules: [bun, site]\n${PROJECT_YAML}`,
      expected: { modules: ["bun", "site"], project: PROJECT },
    },
  ])("$reason", ({ text, linked, expected }) => {
    const target = temp.dir("writer-registration-");
    if (linked === true) {
      writeFileSync(join(target, "elsewhere.yml"), `modules: [bun]\n${PROJECT_YAML}`);
      symlinkSync("elsewhere.yml", join(target, ".repo-platform.yml"));
    }
    if (text !== undefined) writeFileSync(join(target, ".repo-platform.yml"), text);
    if (typeof expected === "string") {
      expect(() => readRegistration(target)).toThrow(expected);
    } else {
      expect(readRegistration(target)).toEqual(expected);
    }
  });
});
