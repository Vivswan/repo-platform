import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  blockSources,
  checkFilesConfig,
  type FileEntry,
  type FilesConfig,
  FilesConfigError,
  type ModuleData,
  type ModulePackage,
  type RegionKind,
  SOURCE_PREFIX,
} from "../../../../actions/plan/files_config.ts";
import { declaredLayers } from "../../../../actions/plan/reserved_labels.ts";
import {
  HASH_REGION_MARKERS,
  HTML_REGION_MARKERS,
  type RegionMarkers,
  substringCount,
} from "../../../../actions/shared/grammar.ts";
import { MANIFEST_NAME } from "../../../../actions/shared/platform.ts";
import { walkFiles } from "../walk.ts";
import {
  ALWAYS_DERIVED,
  blocksAnchorProblem,
  isPlaceholderName,
  PLACEHOLDER_NAMES,
  type PlaceholderName,
  type PlaceholderValues,
  unknownPlaceholders,
} from "./placeholders.ts";
import { readLayers } from "./settings_layers.ts";

export interface TrackingTuple {
  color: string;
  description: string;
}

/** A module package with the version its action's package.json pins, the one the writer holds a target's manifests
 *  to, and that manifest's path under the platform root: this repository syncs itself, so the manifest a pin is read
 *  from is its source, never a consumer. */
export interface PackagePin extends ModulePackage {
  module: string;
  version: string;
  source: string;
}

export interface WriterFilesConfig extends FilesConfig {
  defaults: PlaceholderValues;
  trackingTuples: Record<string, TrackingTuple>;
  packagePins: PackagePin[];
}

/** The registration may leave these unset, so a module must declare each default before a source may use it. */
const DEFAULTED: readonly PlaceholderName[] = PLACEHOLDER_NAMES.filter(
  (name) => !(ALWAYS_DERIVED as readonly string[]).includes(name),
);

/** An exact version, the only form a pin may take: a range would hold the fleet to nothing. */
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+$/;

export function mentionsMarkers(text: string, markers: RegionMarkers): boolean {
  return [markers.begin, markers.end].some((marker) => substringCount(text, marker) > 0);
}

export interface PackagePins {
  pins: PackagePin[];
  problems: string[];
}

function actionDependency(manifest: string, name: string): string | null {
  if (!existsSync(manifest)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf-8")) as {
      dependencies?: Record<string, unknown>;
    };
    const version = parsed.dependencies?.[name];
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/** Each declared package's version, read from `actions/<action>/package.json` under the platform root. A manifest that
 *  is missing, unparseable, or pins the package to anything but one exact version is a problem beside the grammar's,
 *  as is a placeholder no module may declare: one the writer does not derive, or one every run already sets. */
export function packagePins(config: FilesConfig, root: string): PackagePins {
  const pins: PackagePin[] = [];
  const problems: string[] = [];
  for (const [module, data] of Object.entries<ModuleData>(config.modules)) {
    (data.packages ?? []).forEach((item, index) => {
      const where = `modules.${module}.packages[${index}]`;
      const manifest = `actions/${item.action}/package.json`;
      const version = actionDependency(join(root, manifest), item.name);
      const found: string[] = [];
      if (
        item.placeholder !== undefined &&
        !DEFAULTED.includes(item.placeholder as PlaceholderName)
      ) {
        found.push(`${where}: placeholder '${item.placeholder}' is not one a module declares`);
      }
      if (version === null || !EXACT_VERSION_RE.test(version)) {
        found.push(
          `${where}: ${manifest} must pin '${item.name}' under dependencies to one exact version`,
        );
      }
      problems.push(...found);
      if (found.length === 0 && version !== null) {
        pins.push({ ...item, module, version, source: manifest });
      }
    });
  }
  return { pins, problems };
}

/** One module's claim on a placeholder's default: `where` names the data that made it, for the problem line. */
interface Declaration {
  name: string;
  value: string;
  module: string;
  where: string;
}

/** A tracking label backs `<key>_label`, and its color and description when declared; a stream no placeholder
 *  names declares a name the registry below ignores. */
function labelDeclarations(config: FilesConfig): Declaration[] {
  const found: Declaration[] = [];
  for (const [module, data] of Object.entries<ModuleData>(config.modules)) {
    if (data.tracking_label === undefined) continue;

    const { key, default: value, color, description } = data.tracking_label;
    const where = `modules.${module}.tracking_label`;
    found.push({ name: `${key}_label`, value, module, where });
    if (color !== undefined) {
      found.push({ name: `${key}_label_color`, value: color, module, where });
    }
    if (description !== undefined) {
      found.push({ name: `${key}_label_description`, value: description, module, where });
    }
  }
  return found;
}

/** A package pin's placeholder is the pinned version. */
function pinDeclarations(pins: PackagePin[]): Declaration[] {
  const found: Declaration[] = [];
  for (const pin of pins) {
    if (pin.placeholder === undefined) continue;

    found.push({
      name: pin.placeholder,
      value: pin.version,
      module: pin.module,
      where: `modules.${pin.module}.packages (${pin.name})`,
    });
  }
  return found;
}

export interface PlaceholderDefaults {
  defaults: PlaceholderValues;
  problems: string[];
}

/** Problems are returned, not thrown, so the load reports them beside the grammar's. */
export function placeholderDefaults(
  config: FilesConfig,
  pins: PackagePin[] = [],
): PlaceholderDefaults {
  const problems: string[] = [];
  const defaults: PlaceholderValues = {};
  const by: Partial<Record<PlaceholderName, string>> = {};
  for (const { name, value, module, where } of [
    ...labelDeclarations(config),
    ...pinDeclarations(pins),
  ]) {
    if (!isPlaceholderName(name)) continue;

    const earlier = by[name];
    if (earlier !== undefined) {
      problems.push(
        `${where}: names the {{${name}}} default a second time (modules.${earlier} already does)`,
      );
      continue;
    }
    by[name] = module;
    defaults[name] = value;
  }
  for (const name of config.placeholders) {
    if (!isPlaceholderName(name)) {
      problems.push(`placeholders: '${name}' is not one the writer derives`);
    } else if (DEFAULTED.includes(name) && defaults[name] === undefined) {
      problems.push(`placeholders: no module declares the default for {{${name}}}`);
    }
  }
  return { defaults, problems };
}

export interface TrackingTuples {
  tuples: Record<string, TrackingTuple>;
  problems: string[];
}

/** The settings render writes each tracking label's tuple, so the tuple is required only when the data file renders settings. */
export function trackingTuples(config: FilesConfig): TrackingTuples {
  const tuples: Record<string, TrackingTuple> = {};
  const problems: string[] = [];
  for (const [module, data] of Object.entries<ModuleData>(config.modules)) {
    const tracking = data.tracking_label;
    if (tracking === undefined) continue;
    if (tracking.color !== undefined && tracking.description !== undefined) {
      tuples[module] = { color: tracking.color, description: tracking.description };
    } else if (config.settings !== null) {
      problems.push(
        `modules.${module}.tracking_label: needs a color and a description - the settings render writes the label with them`,
      );
    }
  }
  return { tuples, problems };
}

/** How the entries read one source; the blocks anchor is allowed only when every entry reading it splices blocks (`withBlocks === entries`). */
interface SourceUse {
  regions: Set<RegionKind>;
  entries: number;
  withBlocks: number;
}

function useOf(sources: Map<string, SourceUse>, source: string): SourceUse {
  return sources.getOrInsertComputed(source, () => ({
    regions: new Set(),
    entries: 0,
    withBlocks: 0,
  }));
}

/** One more entry reading the source; a split entry's region is one the source may not mention. */
function countRead(use: SourceUse, entry: FileEntry): void {
  use.entries += 1;
  if (entry.class === "split") use.regions.add(entry.region);
}

/** Every tree source by path with how the entries read it; a fetched source is not in the tree and is left out. */
function sourceUses(config: FilesConfig): Map<string, SourceUse> {
  const sources = new Map<string, SourceUse>();
  const allModules = Object.keys(config.modules);
  for (const entry of config.files) {
    if ("render" in entry) continue;
    // A fetched source is not in the tree; renderRegion refuses a body mentioning the markers at render time.
    if (typeof entry.source === "string") {
      const own = useOf(sources, entry.source);
      countRead(own, entry);
      if (entry.blocks !== undefined) own.withBlocks += 1;
    }
    // A block file is spliced into the source, so it is read like one but may not carry the anchor itself.
    for (const { source } of blockSources(config, entry, allModules)) {
      if (typeof source !== "string") continue;
      countRead(useOf(sources, source), entry);
    }
  }
  return sources;
}

/** A split source must not mention its own markers: the writer adds them, and a second pair leaves the file without an honest slice.
 *  A source shared with a managed entry keeps the constraint. */
function sourceProblems(config: FilesConfig, text: string, use: SourceUse): string[] {
  const problems: string[] = [];
  const spliced = use.withBlocks === use.entries;
  const allowed = spliced ? [...config.placeholders, "blocks"] : config.placeholders;
  const unknown = unknownPlaceholders(text, allowed);
  if (unknown.length > 0) {
    problems.push(`uses unlisted placeholder(s) ${unknown.map((n) => `{{${n}}}`).join(", ")}`);
  }
  const anchor = spliced ? blocksAnchorProblem(text) : null;
  if (anchor !== null) problems.push(anchor);
  for (const region of use.regions) {
    if (mentionsMarkers(text, region === "hash" ? HASH_REGION_MARKERS : HTML_REGION_MARKERS)) {
      problems.push(`mentions the ${region} region markers the writer adds itself`);
    }
  }
  return problems;
}

/** The tree may carry nothing the config never reads.
 *  Otherwise a block file of a module that left, or a layer file dropped from the declaration, would sit there unnoticed. */
export function verifySources(config: FilesConfig, tree: string, label = "files.yml"): void {
  const problems: string[] = [];
  const sources = sourceUses(config);
  for (const [source, use] of [...sources].sort()) {
    const abs = join(tree, source);
    if (!existsSync(abs)) {
      problems.push(`source ${SOURCE_PREFIX}${source} is missing from the tree`);
      continue;
    }
    const text = readFileSync(abs, "utf-8");
    for (const problem of sourceProblems(config, text, use)) {
      problems.push(`source ${SOURCE_PREFIX}${source} ${problem}`);
    }
  }
  const layers = new Set(declaredLayers(config));
  // A missing tree has each source reported missing above.
  for (const rel of existsSync(tree) ? walkFiles(tree) : []) {
    if (!sources.has(rel) && !layers.has(rel)) {
      problems.push(`${SOURCE_PREFIX}${rel} is read by no entry, block name, or settings layer`);
    }
  }
  problems.push(...readLayers(config, tree).problems);
  if (problems.length > 0) throw new FilesConfigError(label, problems);
}

/** The writer writes the manifest last, over whatever sits at its path, so an entry there would be written, recorded, and then silently replaced. */
export function manifestPathProblems(config: FilesConfig): string[] {
  return config.files.some((entry) => entry.path === MANIFEST_NAME)
    ? [`${MANIFEST_NAME} is the manifest the writer itself writes and cannot be a files entry`]
    : [];
}

/** The document is judged before the tree so a forbidden entry is reported as such, not as a missing source. The
 *  package pins are read beside the data file: `files.yml` sits at the platform root, where `actions/` is. */
export function loadFilesConfig(filesPath: string, tree: string): WriterFilesConfig {
  const label = "files.yml";
  const { config, problems } = checkFilesConfig(readFileSync(filesPath, "utf-8"), label);
  const packages = packagePins(config, dirname(resolve(filesPath)));
  const { defaults, problems: placeholderProblems } = placeholderDefaults(config, packages.pins);
  const tracking = trackingTuples(config);
  const all = [
    ...packages.problems,
    ...placeholderProblems,
    ...tracking.problems,
    ...problems,
    ...manifestPathProblems(config),
  ];
  if (all.length > 0) throw new FilesConfigError(label, all);
  verifySources(config, tree);
  return { ...config, defaults, trackingTuples: tracking.tuples, packagePins: packages.pins };
}
