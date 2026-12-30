// bun has no DOM, so happy-dom gives this file a document; the global is removed when the file ends.

import { afterAll, beforeEach, expect, test } from "bun:test";
import { type Element, type HTMLElement, Window } from "happy-dom";
import { HUES } from "../../../actions/pages-site/.vitepress/theme/tokens.ts";

interface Held {
  resolve: () => void;
  reject: (error: Error) => void;
}

const stub = {
  failLoad: false,
  hold: false,
  held: [] as Held[],
};
const calls = {
  loads: 0,
  registered: [] as unknown[][],
  initialize: [] as Record<string, unknown>[],
  renders: [] as string[],
};

const HTML_LABELS = { id: "html-labels" };
const window = new Window();
const page = window.document;
Object.assign(globalThis, { document: page });
afterAll(async () => {
  Reflect.deleteProperty(globalThis, "document");
  await window.happyDOM.close();
});

Bun.plugin({
  name: "mermaid-stub",
  setup(build) {
    build.module("@mermaid-js/plugin-html-labels", () => ({
      loader: "object",
      exports: { htmlLabels: HTML_LABELS },
    }));
    build.module("mermaid", () => {
      calls.loads += 1;
      if (stub.failLoad) throw new Error("offline");
      return {
        loader: "object",
        exports: {
          default: {
            async registerPlugins(plugins: unknown[]) {
              calls.registered.push(plugins);
            },
            initialize(config: Record<string, unknown>) {
              calls.initialize.push(config);
            },
            async render(id: string, source: string) {
              calls.renders.push(id);
              const ordinal = calls.renders.length;
              if (stub.hold) {
                await new Promise<void>((resolve, reject) => stub.held.push({ resolve, reject }));
              }
              if (source.endsWith("-->")) throw new Error("Parse error on line 2:\nA -->\n-----^");
              // Each render's SVG carries its ordinal, so a stale result landing is visible.
              return { svg: `<svg data-render="${ordinal}">${Bun.escapeHTML(source)}</svg>` };
            },
          },
        },
      };
    });
  },
});

const { renderAll } = await import(
  "../../../actions/pages-site/.vitepress/theme/mermaid-render.ts"
);

function mount(source: string): HTMLElement {
  const element = page.createElement("div");
  element.className = "fleet-mermaid";
  const pre = page.createElement("pre");
  pre.className = "fleet-mermaid-source";
  pre.textContent = source;
  element.append(pre);
  page.body.append(element);
  return element;
}

/** One child of a mount as `tag.class[label]:content`. A diagram's content is its markup, with the
 *  `&gt;` the DOM writes for an arrow in the SVG's text read back as `>`. */
function shape(element: Element): string {
  const tag = element.localName;
  const label = tag === "button" ? `[${element.getAttribute("aria-label")}]` : "";
  const markup = tag === "div" ? element.innerHTML.replaceAll("&gt;", ">") : "";
  return `${tag}.${element.className}${label}:${markup === "" ? element.textContent : markup}`;
}

const shapes = (element: Element) => [...element.children].map(shape);
const darkModes = () =>
  calls.initialize.map((config) => (config.themeVariables as { darkMode: boolean }).darkMode);

async function heldRenders(count: number): Promise<void> {
  for (let i = 0; i < 100 && stub.held.length < count; i += 1) await Bun.sleep(1);
  expect(stub.held).toHaveLength(count);
}

/** Between the phases of one test the stubs and the per-phase counters restart, but the render ordinals run on: a
 *  phase that redrew nothing still shows the previous phase's SVG, so a skipped redraw cannot pass as a fresh one. */
function nextPhase(): void {
  calls.initialize.length = 0;
  stub.failLoad = false;
  stub.hold = false;
  stub.held.length = 0;
}
beforeEach(() => {
  page.body.replaceChildren();
  page.documentElement.dataset.fleetHue = "2";
  calls.renders.length = 0;
  nextPhase();
});

// First, before any run has loaded the package: a load that fails is not
// cached, so the next run imports again (bun re-runs the stub's factory). mermaid 13 draws SVG text labels until
// the HTML labels extension is registered, so the pass registers it with the load, once.
test("no mount never loads mermaid; a failed load is every mount's error and the next run loads again, registering the HTML labels extension once", async () => {
  await renderAll(true);
  expect(calls.loads).toBe(0);
  const first = mount("graph LR");
  const second = mount("graph TD");
  stub.failLoad = true;
  await renderAll(true);
  expect(calls.loads).toBe(1);
  expect(calls.registered).toEqual([]);
  for (const element of [first, second]) {
    expect(shapes(element)[1]).toBe("p.fleet-mermaid-error:The diagram did not render: offline");
    expect(element.dataset.state).toBe("error");
  }
  expect(calls.renders).toEqual([]);
  stub.failLoad = false;
  await renderAll(true);
  await renderAll(false);
  expect(calls.loads).toBe(2);
  expect(calls.registered).toEqual([[HTML_LABELS]]);
  expect(shapes(first)).toEqual([
    "pre.fleet-mermaid-source:graph LR",
    'div.fleet-mermaid-diagram:<svg data-render="3">graph LR</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  expect(shapes(second)).toEqual([
    "pre.fleet-mermaid-source:graph TD",
    'div.fleet-mermaid-diagram:<svg data-render="4">graph TD</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  expect([first.dataset.state, second.dataset.state]).toEqual(["rendered", "rendered"]);
});

// `securityLevel: strict` keeps callbacks and unsafe URLs out of labels, and mermaid 13's render draws nothing into
// the page; a broken diagram is the theme's to show, source kept.
test("renders each mount in the mode's theme and hue, keeps a broken one's source with the error's first line", async () => {
  const good = mount("graph LR\n  A --> B");
  const bad = mount("graph LR\n  A -->");
  await renderAll(true);
  expect(shapes(good)).toEqual([
    "pre.fleet-mermaid-source:graph LR\n  A --> B",
    'div.fleet-mermaid-diagram:<svg data-render="1">graph LR\n  A --> B</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  expect(good.dataset.state).toBe("rendered");
  expect(shapes(bad)).toEqual([
    "pre.fleet-mermaid-source:graph LR\n  A -->",
    "p.fleet-mermaid-error:The diagram did not render: Parse error on line 2:",
  ]);
  expect(bad.dataset.state).toBe("error");
  // One id per mount per run: the run's number, then the mount's index.
  expect(calls.renders.map((id) => id.replace(/^fleet-mermaid-\d+-/, ""))).toEqual(["0", "1"]);
  expect(new Set(calls.renders.map((id) => id.replace(/-\d+$/, ""))).size).toBe(1);
  expect(calls.initialize).toHaveLength(1);
  const config = calls.initialize[0];
  expect(config.securityLevel).toBe("strict");
  const variables = config.themeVariables as { darkMode: boolean; nodeBorder: string };
  expect(variables.darkMode).toBe(true);
  expect(variables.nodeBorder).toBe(HUES[2].dark.hue);
});

// mermaid writes the render id on the SVG root, so every run mints new ids and a redraw is told apart from the
// diagram it replaced.
test("a re-render replaces the diagram or the error in place under new ids, so the mount never stacks two", async () => {
  const good = mount("graph LR\n  A --> B");
  const bad = mount("graph LR\n  A -->");
  await renderAll(true);
  const firstIds = [...calls.renders];
  bad.children[0].textContent = "graph LR\n  A --> C";
  await renderAll(false);
  expect(darkModes()).toEqual([true, false]);
  expect(calls.renders.slice(2).filter((id) => firstIds.includes(id))).toEqual([]);
  expect(shapes(good)).toEqual([
    "pre.fleet-mermaid-source:graph LR\n  A --> B",
    'div.fleet-mermaid-diagram:<svg data-render="3">graph LR\n  A --> B</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  expect(shapes(bad)).toEqual([
    "pre.fleet-mermaid-source:graph LR\n  A --> C",
    'div.fleet-mermaid-diagram:<svg data-render="4">graph LR\n  A --> C</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  expect(bad.dataset.state).toBe("rendered");
  good.children[0].textContent = "graph LR\n  B -->";
  await renderAll(false);
  expect(shapes(good)).toEqual([
    "pre.fleet-mermaid-source:graph LR\n  B -->",
    "p.fleet-mermaid-error:The diagram did not render: Parse error on line 2:",
  ]);
  expect(good.dataset.state).toBe("error");
});

// A pass stops at its next await once a newer one starts (a toggle mid-render, a navigation), so the newest theme
// lands last; without the check after render, a slow stale draw or its error overwrites the fresh diagram.
test("a run overtaken before it draws never initializes or renders; one overtaken mid-draw writes neither its late diagram nor its late error over the newer one", async () => {
  const element = mount("graph LR");
  const stale = renderAll(true);
  const fresh = renderAll(false);
  await Promise.all([stale, fresh]);
  expect(darkModes()).toEqual([false]);
  expect(calls.renders).toHaveLength(1);
  expect(shapes(element)).toEqual([
    "pre.fleet-mermaid-source:graph LR",
    'div.fleet-mermaid-diagram:<svg data-render="1">graph LR</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);

  nextPhase();
  stub.hold = true;
  const staleHeld = renderAll(true);
  await heldRenders(1);
  const freshHeld = renderAll(false);
  await heldRenders(2);
  stub.held[1].resolve();
  await freshHeld;
  expect(shapes(element)).toEqual([
    "pre.fleet-mermaid-source:graph LR",
    'div.fleet-mermaid-diagram:<svg data-render="3">graph LR</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  stub.held[0].resolve();
  await staleHeld;
  expect(shapes(element)).toEqual([
    "pre.fleet-mermaid-source:graph LR",
    'div.fleet-mermaid-diagram:<svg data-render="3">graph LR</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  const staleFailing = renderAll(true);
  await heldRenders(3);
  const newest = renderAll(false);
  await heldRenders(4);
  stub.held[3].resolve();
  await newest;
  stub.held[2].reject(new Error("late failure"));
  await staleFailing;
  expect(shapes(element)).toEqual([
    "pre.fleet-mermaid-source:graph LR",
    'div.fleet-mermaid-diagram:<svg data-render="5">graph LR</svg>',
    "button.fleet-mermaid-zoom[Zoom the diagram]:Zoom",
  ]);
  expect(element.dataset.state).toBe("rendered");
  expect(darkModes()).toEqual([true, false, true, false]);
});
