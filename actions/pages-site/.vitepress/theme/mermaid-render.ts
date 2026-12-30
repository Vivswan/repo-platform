// mermaid loads on the first mount ever seen, so a page without one costs no mermaid bytes; the pass runs again on
// every appearance flip because mermaid bakes the theme's colors into the SVG. Kept apart from the component in
// mermaid.ts so the pass is testable without VitePress.

import { MERMAID_CLASS, MERMAID_SOURCE_CLASS } from "../mermaid.ts";
import { mermaidThemeVariables } from "./mermaid-theme.ts";
import { attachZoom, closeZoomOutside, detachZoom } from "./mermaid-zoom.ts";
import { HUES } from "./tokens.ts";

type Mermaid = typeof import("mermaid")["default"];

export const MERMAID_DIAGRAM_CLASS = "fleet-mermaid-diagram";
export const MERMAID_ERROR_CLASS = "fleet-mermaid-error";

let loading: Promise<Mermaid> | undefined;
let generation = 0;

/** mermaid with its HTML labels extension registered: mermaid 13's core draws every label as SVG text, and the
 *  extension draws them as HTML measured in the page's own face, as mermaid 12 did, mounting them when the render's
 *  `bindFunctions` runs over the inserted SVG. */
function loadMermaid(): Promise<Mermaid> {
  loading ??= Promise.all([import("mermaid"), import("@mermaid-js/plugin-html-labels")]).then(
    async ([{ default: mermaid }, { htmlLabels }]) => {
      await mermaid.registerPlugins([htmlLabels]);
      return mermaid;
    },
  );
  return loading;
}

function directChild(mount: HTMLElement, className: string): HTMLElement | null {
  return mount.querySelector<HTMLElement>(`:scope > .${className}`);
}

/** The mount's child of `className`, made on first use so a re-render
 *  replaces the previous diagram or error rather than stacking one more. */
function ensureChild(mount: HTMLElement, tag: "div" | "p", className: string): HTMLElement {
  const found = directChild(mount, className);
  if (found !== null) return found;

  const made = document.createElement(tag);
  made.className = className;
  mount.append(made);
  return made;
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0].trim() || "unknown error";
}

function fail(mount: HTMLElement, error: unknown): void {
  directChild(mount, MERMAID_DIAGRAM_CLASS)?.remove();
  detachZoom(mount);
  ensureChild(mount, "p", MERMAID_ERROR_CLASS).textContent =
    `The diagram did not render: ${firstLine(error)}`;
  mount.dataset.state = "error";
}

/** mermaid loaded and the theme applied, or null when the run was overtaken or the import failed (every mount then
 *  shows the failure). An import that failed offline is not cached: the next run tries again. No wait for the theme's
 *  mono face here: mermaid asks the browser for a diagram's faces itself and gives them three seconds before it
 *  measures, so a second wait would only add to that deadline. */
async function themedMermaid(
  run: number,
  themeVariables: ReturnType<typeof mermaidThemeVariables>,
  mounts: HTMLElement[],
): Promise<Mermaid | null> {
  try {
    const mermaid = await loadMermaid();
    if (run !== generation) return null;

    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables,
    });
    return mermaid;
  } catch (error) {
    loading = undefined;
    if (run !== generation) return null;

    for (const mount of mounts) fail(mount, error);

    return null;
  }
}

/** A run that a later one overtakes (a toggle mid-render, a navigation) stops at its next await, so the newest theme
 *  always lands last. */
export async function renderAll(dark: boolean): Promise<void> {
  const run = ++generation;
  const mounts = [...document.querySelectorAll<HTMLElement>(`.${MERMAID_CLASS}`)];
  closeZoomOutside(mounts);
  if (mounts.length === 0) return;

  const sources = mounts.map(
    (mount) => directChild(mount, MERMAID_SOURCE_CLASS)?.textContent ?? "",
  );
  const slot = Number(document.documentElement.dataset.fleetHue);
  const themeVariables = mermaidThemeVariables(dark ? "dark" : "light", HUES[slot] ?? HUES[0]);
  const mermaid = await themedMermaid(run, themeVariables, mounts);
  if (mermaid === null) return;

  for (const [index, mount] of mounts.entries()) {
    try {
      const { svg, bindFunctions } = await mermaid.render(
        `fleet-mermaid-${run}-${index}`,
        sources[index],
      );
      if (run !== generation) return;

      const diagram = ensureChild(mount, "div", MERMAID_DIAGRAM_CLASS);
      diagram.innerHTML = svg;
      bindFunctions?.(diagram);
      directChild(mount, MERMAID_ERROR_CLASS)?.remove();
      attachZoom(mount, diagram);
      mount.dataset.state = "rendered";
    } catch (error) {
      if (run !== generation) return;
      fail(mount, error);
    }
  }
}
