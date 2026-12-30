// Where this repository's third-party pins sit, read once for the tests that judge them (the delivery-pin census, the
// Dependabot exclusions): the root workflows, parted into this repository's own and the copies the self-sync writes
// from files/, and the composite action manifests. Two walks cannot then disagree on which root workflow is whose.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isManaged } from "../../actions/shared/managed_header";
import { actionManifestPaths } from "../../scripts/lib/action_steps";
import { REPO_ROOT } from "./action_step";

/** Every workflow at this repository's root, with its text as checked out. */
export const ROOT_WORKFLOWS = walk(".github/workflows").map((path) => ({
  path,
  text: readFileSync(join(REPO_ROOT, path), "utf-8"),
}));

/** The root workflows the self-sync writes, which Dependabot leaves alone: the sync moves their pins. */
export const MANAGED_ROOT_COPIES = ROOT_WORKFLOWS.filter(managedRootCopy).map((site) => site.path);

/** The root workflows this repository's own Dependabot bumps. */
export const OWN_ROOT_WORKFLOWS = ROOT_WORKFLOWS.filter((site) => !managedRootCopy(site)).map(
  (site) => site.path,
);

/** The composite action manifests, the other site this repository's own Dependabot bumps. */
export const MANIFESTS = actionManifestPaths(join(REPO_ROOT, "actions"));

/** Every regular file under `rel`, by its path from the repository root; a symbolic link is no file. */
export function walk(rel: string): string[] {
  return readdirSync(join(REPO_ROOT, rel), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(REPO_ROOT, join(entry.parentPath, entry.name)))
    .sort();
}

/** True for a root workflow the self-sync wrote from its files/ source, which the managed header marks. */
export function managedRootCopy(site: { path: string; text: string }): boolean {
  return site.path.startsWith(".github/workflows/") && isManaged(site.text);
}
