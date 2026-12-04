// The fleet gate runs each tool at the version its action pins, so a target's own copy of the package is held to that
// version here, by sync, and never bumped by the target: the lockfile beside it follows at delivery (sync/lockfiles.ts).
// A manifest is read as bun reads it (Bun.JSONC: comments, trailing commas, a byte order mark), the edit is
// jsonc-parser's, value only, so the manifest keeps its own layout, and a re-parse proves the edit reached the value.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { walkFiles } from "../walk.ts";
import type { PackagePin } from "./files_config.ts";

/** Installed packages carry manifests of their own, and .git is not the tree. */
const UNWALKED = new Set(["node_modules", ".git"]);

/** The fields a pin holds; a package named anywhere else in a manifest (an override, a peer range) is not one the
 *  gate runs, and is left as written. */
const FIELDS = ["dependencies", "devDependencies"] as const;

type Field = (typeof FIELDS)[number];

type Manifest = Partial<Record<Field, Record<string, unknown>>>;

/** One pin against one manifest; `unchanged` when the manifest already spelled the version. */
export interface PinRow {
  path: string;
  package: string;
  version: string;
  change: "updated" | "unchanged";
}

/** Every package.json of the target outside node_modules and .git, in path order. */
function manifestPaths(target: string): string[] {
  return walkFiles(target, UNWALKED).filter(
    (rel) => rel === "package.json" || rel.endsWith("/package.json"),
  );
}

/** The manifest as bun reads it; a file bun would not read as a JSON object is not a manifest the writer judges (a
 *  fixture, a template), and not one bun installs from either. */
function parseManifest(text: string): Manifest | null {
  let parsed: unknown;
  try {
    parsed = Bun.JSONC.parse(text);
  } catch {
    return null;
  }
  const object = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  return object ? (parsed as Manifest) : null;
}

/** The declared versions of `name` by field; a field without it, or with a non-string under it, is left out. */
function declared(manifest: Manifest, name: string): Map<Field, string> {
  const found = new Map<Field, string>();
  for (const field of FIELDS) {
    const value = manifest[field]?.[name];
    if (typeof value === "string") found.set(field, value);
  }
  return found;
}

/** The manifest's text with `version` under each of `fields`, and the proof: the re-parse reads it back there. */
function pinnedText(path: string, text: string, pin: PackagePin, fields: Field[]): string {
  let next = text;
  for (const field of fields) {
    next = applyEdits(next, modify(next, [field, pin.name], pin.version, {}));
  }

  const after = parseManifest(next);
  const read = after === null ? new Map<Field, string>() : declared(after, pin.name);
  if (!fields.every((field) => read.get(field) === pin.version)) {
    throw new Error(`${path}: '${pin.name}' could not be pinned to ${pin.version}`);
  }
  return next;
}

/** The rows of one manifest against every pin, and its text with each pin not yet at its version spelled in. */
function pinManifest(
  path: string,
  text: string,
  pins: PackagePin[],
): { rows: PinRow[]; next: string } {
  const rows: PinRow[] = [];
  const manifest = parseManifest(text);
  if (manifest === null) return { rows, next: text };

  let next = text;
  for (const pin of pins) {
    const versions = declared(manifest, pin.name);
    if (versions.size === 0) continue;

    const current = [...versions.values()].every((version) => version === pin.version);
    if (!current) next = pinnedText(path, next, pin, [...versions.keys()]);
    rows.push({
      path,
      package: pin.name,
      version: pin.version,
      change: current ? "unchanged" : "updated",
    });
  }
  return { rows, next };
}

/** Holds every manifest of the target that declares a pinned package at the pin's version, and returns one row per
 *  manifest and package it found declared. A manifest declaring none is never touched, the key is never added, and a
 *  path in `exempt` is not read: the caller names the pins' own sources there when the target is the platform. */
export function pinPackages(
  target: string,
  pins: PackagePin[],
  exempt: ReadonlySet<string> = new Set(),
): PinRow[] {
  const rows: PinRow[] = [];
  if (pins.length === 0) return rows;

  for (const path of manifestPaths(target)) {
    if (exempt.has(path)) continue;

    const text = readFileSync(join(target, path), "utf-8");
    const { rows: found, next } = pinManifest(path, text, pins);
    rows.push(...found);
    if (next !== text) writeFileSync(join(target, path), next);
  }
  return rows;
}
