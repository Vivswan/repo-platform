// The theme's layout in a real browser over a built site (the harness is headless_chrome.ts): the diagram view a
// reader opens from a rendered mermaid mount, the lightbox an article image opens, and the width a prose cell keeps
// beside a long inline-code cell. All are browser facts no unit render can show: the view's natural size against the
// scaled-down column copy, focus and scroll lock across a modal dialog, a lightbox finishing under reduced motion,
// and the table's auto layout distributing a scroll wrapper's width.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, CDPSession, Page } from "puppeteer-core";
import {
  buildSite,
  commitAll,
  describeRun,
  initRepo,
  runnerTemp,
  siteConfig,
  TEST_TIMEOUT_MS,
} from "../../ci/pages_site_build/fixtures.ts";
import { harnessBound } from "../../shared/harness_bound.ts";
import { tempDirs } from "../../shared/temp_dir.ts";
import {
  accessibleNode,
  closeChrome,
  evaluate,
  launchChrome,
  newPage,
  serve,
} from "./headless_chrome.ts";

// The site under test and its fixture page, piece by piece:
//   DIAGRAM      twelve chained nodes draw far wider than the reading column, so the column copy is scaled down
//   CRUSH_TABLE  the reported shape, a 90-character code token beside twelve words of prose
//   WIDE_TABLE   six code columns, each a whole token, so the table can only overflow the column
//   PICTURE_SVG  1600px in a 648px column, so the lightbox has room to grow; the linked one stays its link's
//   IMAGES_MD    the broken one's only srcset candidate is a data URL that is not an image: deterministic, offline,
//                and outside the bundler's path resolution, which fails the build on a missing relative candidate
//   OTHER_MD     a second page with no diagram, one history step away

const REPOSITORY = "fixture-owner/fixture-repo";
const BASE = "/fixture-repo";
const PAGE = `${BASE}/latest/`;
const REM = 16;

const DIAGRAM = [
  "```mermaid",
  "flowchart LR",
  ...Array.from({ length: 12 }, (_, i) => `  n${i}["src/engine/module-${i}.ts stepOf(${i})"]`),
  `  ${Array.from({ length: 12 }, (_, i) => `n${i}`).join(" --> ")}`,
  "```",
].join("\n");

const LONG_TOKEN =
  "error[E0433]: failed to resolve: use of undeclared crate or module edges in an import path";
const PROSE = "Move the import, or add the edge under the section declaring it.";
const CRUSH_TABLE = ["| Message | Fix |", "|---|---|", `| \`${LONG_TOKEN}\` | ${PROSE} |`].join(
  "\n",
);

const WIDE_TABLE = [
  `| ${Array.from({ length: 6 }, (_, i) => `Column ${i}`).join(" | ")} |`,
  `|${"---|".repeat(6)}`,
  `| ${Array.from({ length: 6 }, (_, i) => `\`src/sections/contract/plan-${i}.ts\``).join(" | ")} |`,
].join("\n");

const PICTURE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000">' +
  '<rect width="1600" height="1000" fill="#345"/><circle cx="800" cy="500" r="300" fill="#fc6"/></svg>\n';
const IMAGES_MD =
  "![A picture](picture.svg)\n\n" +
  '<a href="./other.html"><picture><img src="./picture.svg" alt="A linked picture"></picture></a>\n\n' +
  "![A second picture](picture.svg)\n\n" +
  '<img src="./picture.svg" alt="">\n\n' +
  '<img src="./picture.svg">\n\n' +
  '<img src="./picture.svg" alt=" ">\n\n' +
  '<button type="button"><img src="./picture.svg" alt="A button picture"></button>\n\n' +
  '<img src="./picture.svg" srcset="data:image/svg+xml,x" alt="A broken picture">';

const DOCS_MD = `# Fixture\n\n${DIAGRAM}\n\n${IMAGES_MD}\n\n${CRUSH_TABLE}\n\n${WIDE_TABLE}\n`;
const OTHER_MD = "# Other\n\nNo diagram here.\n";

const WHEN_RENDERED = `new Promise((resolve) => {
  const settled = () => document.querySelector(".fleet-mermaid")?.dataset.state === "rendered";
  if (settled()) return resolve(true);
  new MutationObserver((_, observer) => {
    if (!settled()) return;
    observer.disconnect();
    resolve(true);
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-state"] });
})`;

interface Opened {
  label: string;
  open: boolean;
  column: number;
  natural: number;
  viewBox: number;
  locked: string;
  focusInside: boolean;
  stage: { x: number; y: number; width: number; height: number };
}

// The view test's page scripts, where the name does not say it all:
//   PROBES       Panzoom writes its transform on the next animation frame, so every measurement waits one out
//   BAR_AT_280   a bar that cannot wrap shrinks its buttons under their labels, so each label is measured inside its button
//   WHEN_TITLED  `go` runs after the observer is armed, for a history step the page must be watching before it starts

const PROBES = `(() => {
  const round = (n) => Math.round(n * 10) / 10;
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const view = () => document.querySelector(".fleet-mermaid-view");
  const isOpen = () => document.querySelector('.fleet-mermaid-view[data-state="open"]') !== null;
  const viewSvg = () => view().querySelector("svg");
  const columnSvg = () => document.querySelector(".fleet-mermaid > .fleet-mermaid-diagram > svg");
  const bar = (text) => [...view().querySelectorAll("button")].find((b) => b.textContent === text);
  window.__probe = {
    async open() {
      const button = document.querySelector(".fleet-mermaid > button.fleet-mermaid-zoom");
      const column = columnSvg().getBoundingClientRect().width;
      button.focus();
      button.click();
      await frame();
      const rect = viewSvg().getBoundingClientRect();
      const viewBox = viewSvg().getAttribute("viewBox").split(/[\\s,]+/).map(Number);
      const stage = view().querySelector(".fleet-mermaid-view-stage").getBoundingClientRect();
      return {
        label: button.getAttribute("aria-label"),
        open: isOpen(),
        column: round(column),
        natural: round(rect.width),
        viewBox: round(viewBox[2]),
        locked: getComputedStyle(document.body).overflow,
        focusInside: view().contains(document.activeElement),
        stage: { x: stage.left, y: stage.top, width: stage.width, height: stage.height },
      };
    },
    async width() { await frame(); return round(viewSvg().getBoundingClientRect().width); },
    async corner() { await frame(); const r = viewSvg().getBoundingClientRect(); return [round(r.left), round(r.top)]; },
    async press(text) { bar(text).click(); return window.__probe.width(); },
    pageWheel() {
      const stage = view().querySelector(".fleet-mermaid-view-stage");
      const rect = stage.getBoundingClientRect();
      stage.dispatchEvent(new WheelEvent("wheel", {
        deltaY: -1, deltaMode: WheelEvent.DOM_DELTA_PAGE, cancelable: true, bubbles: true,
        clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
      }));
      return window.__probe.width();
    },
    focusStage() { view().querySelector(".fleet-mermaid-view-stage").focus(); return document.activeElement.className; },
    ids() { return { column: columnSvg().id, view: viewSvg().id, open: isOpen() }; },
    closed() {
      return {
        open: isOpen(),
        focusOnOpener: document.activeElement === document.querySelector(".fleet-mermaid-zoom"),
        locked: getComputedStyle(document.body).overflow,
      };
    },
  };
  return true;
})()`;

const BAR_AT_280 = `new Promise((resolve) => requestAnimationFrame(() => {
  const bar = document.querySelector(".fleet-mermaid-view-bar").getBoundingClientRect();
  const buttons = [...document.querySelectorAll(".fleet-mermaid-view-bar > button")];
  const boxes = buttons.map((b) => b.getBoundingClientRect());
  resolve({
    buttons: boxes.length,
    allInside: boxes.every((b) => b.left >= bar.left - 0.5 && b.right <= bar.right + 0.5),
    labelsFit: buttons.every((b) => b.scrollWidth <= b.clientWidth),
    rows: new Set(boxes.map((b) => Math.round(b.top))).size,
  });
}))`;

const VIEW_ON_PAPER = `getComputedStyle(document.querySelector(".fleet-mermaid-view")).display`;

const WHEN_REDRAWN = (previous: string) => `new Promise((resolve) => {
  const redrawn = () => {
    const svg = document.querySelector(".fleet-mermaid > .fleet-mermaid-diagram > svg");
    return svg !== null && svg.id !== ${JSON.stringify(previous)};
  };
  if (redrawn()) return resolve(true);
  new MutationObserver((_, observer) => {
    if (!redrawn()) return;
    observer.disconnect();
    resolve(true);
  }).observe(document, { subtree: true, childList: true });
})`;

const WHEN_TITLED = (title: string, go = "") => `new Promise((resolve) => {
  const titled = () => document.querySelector("h1")?.textContent.startsWith(${JSON.stringify(title)}) === true;
  const observer = new MutationObserver(() => {
    if (!titled()) return;
    observer.disconnect();
    resolve(true);
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
  ${go};
  if (titled()) {
    observer.disconnect();
    resolve(true);
  }
})`;

interface Column {
  wrapper: number;
  cells: number[];
  codeLines: number;
  scrolls: boolean;
}

// On paper nothing scrolls, so every wrapped table must fit its wrapper.

const MEASURE_PRINT = `[...document.querySelectorAll(".vp-doc .vp-table")].map((wrapper) =>
  wrapper.querySelector("table").getBoundingClientRect().width <= wrapper.getBoundingClientRect().width + 1
)`;

const MEASURE_TABLES = `(() => {
  const round = (n) => Math.round(n * 10) / 10;
  return [...document.querySelectorAll(".vp-doc .vp-table")].map((wrapper) => {
    const row = wrapper.querySelector("tbody tr");
    const code = row.querySelector("code");
    return {
      wrapper: round(wrapper.getBoundingClientRect().width),
      cells: [...row.children].map((cell) => round(cell.getBoundingClientRect().width)),
      codeLines: Math.round(code.getBoundingClientRect().height / parseFloat(getComputedStyle(code).lineHeight)),
      scrolls: wrapper.scrollWidth > wrapper.clientWidth + 1,
    };
  });
})()`;

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;

// Registered before tempDirs() so Chrome is gone before its profile directory is removed.
afterAll(async () => {
  if (browser !== undefined) await closeChrome(browser);
  server?.stop(true);
}, harnessBound(15_000));
const temp = tempDirs();

beforeAll(async () => {
  const workspace = temp.dir("theme-layout-fixture-");
  mkdirSync(join(workspace, "docs"));
  writeFileSync(join(workspace, "docs", "README.md"), DOCS_MD);
  writeFileSync(join(workspace, "docs", "other.md"), OTHER_MD);
  writeFileSync(join(workspace, "docs", "picture.svg"), PICTURE_SVG);
  writeFileSync(join(workspace, "README.md"), "# fixture\n");
  initRepo(workspace);
  commitAll(workspace, "fixture");
  const runner = runnerTemp(temp, `${BASE}/`);
  const result = buildSite(workspace, REPOSITORY, runner, {
    CONFIG: siteConfig({ site_title: "Fixture" }),
  });
  if (result.exitCode !== 0) throw new Error(`the fixture build failed: ${describeRun(result)}`);
  server = serve(runner.site, BASE);
  browser = await launchChrome(temp.dir("theme-layout-chrome-"));
}, TEST_TIMEOUT_MS);

/** Carbon's config starts every site dark and VitePress stores that choice, so the system preference reaches the
 *  page only for a reader whose stored choice is `auto` (what VitePress stores when a toggle lands on the system's
 *  own mode). The view test starts as that reader on a light system, whatever the host prefers. */

const FOLLOW_SYSTEM = 'localStorage.setItem("vitepress-theme-appearance", "auto")';

async function preferScheme(cdp: CDPSession, value: "light" | "dark"): Promise<void> {
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value }],
  });
}

/** A fresh page and the one session its media emulation goes through: Chromium replaces a session's whole emulated
 *  media set on every setEmulatedMedia, so puppeteer's emulateMediaType and emulateMediaFeatures, one key each,
 *  would drop each other's state. */
async function openPage(
  followSystem: "light" | null = null,
): Promise<{ page: Page; cdp: CDPSession }> {
  const page = await newPage(browser!);
  const cdp = await page.createCDPSession();
  if (followSystem !== null) {
    await page.evaluateOnNewDocument(FOLLOW_SYSTEM);
    await preferScheme(cdp, followSystem);
  }
  await page.goto(`http://127.0.0.1:${server!.port}${PAGE}`);
  await evaluate(page, WHEN_RENDERED);
  return { page, cdp };
}

// A synthetic click on the button is the reader's; the wheel, the drag, and Escape go through the browser's input
// path, which is what decides whether the stage's listener, the pointer capture, and reka's Escape layer see them.
test("the zoom button opens the diagram at its natural size in a modal view that zooms and pans by wheel, drag, and keys, follows a theme flip, and hands focus back on Escape", async () => {
  const { page, cdp } = await openPage("light");
  try {
    await evaluate(page, PROBES);
    const opened = await evaluate<Opened>(page, "window.__probe.open()");
    expect(opened).toEqual({
      label: "Zoom the diagram",
      open: true,
      column: opened.column,
      natural: opened.viewBox,
      viewBox: opened.viewBox,
      locked: "hidden",
      focusInside: true,
      stage: opened.stage,
    });
    expect(opened.natural).toBeGreaterThan(opened.column * 2);

    const zoomedIn = await evaluate<number>(page, 'window.__probe.press("Zoom in")');
    const zoomedOut = await evaluate<number>(page, 'window.__probe.press("Zoom out")');
    const reset = await evaluate<number>(page, 'window.__probe.press("Reset")');
    expect(zoomedIn).toBeGreaterThan(opened.natural);
    expect(zoomedOut).toBeLessThan(zoomedIn);
    expect(reset).toBe(opened.natural);

    const { stage } = opened;
    const center = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
    await page.mouse.move(center.x, center.y);
    await page.mouse.wheel({ deltaY: -120 });
    // A 280px viewport: the bar wraps onto a second row, so no button loses its label or the bar.
    await page.setViewport({ width: 280, height: 600 });
    expect(await evaluate<Record<string, unknown>>(page, BAR_AT_280)).toEqual({
      buttons: 4,
      allInside: true,
      labelsFit: true,
      rows: 2,
    });
    await page.setViewport(null);
    const wheeled = await evaluate<number>(page, "window.__probe.width()");
    expect(wheeled).toBeGreaterThan(reset);

    const before = await evaluate<[number, number]>(page, "window.__probe.corner()");
    await page.mouse.down();
    await page.mouse.move(center.x + 100, center.y + 50);
    await page.mouse.up();
    const after = await evaluate<[number, number]>(page, "window.__probe.corner()");
    expect([after[0] - before[0], after[1] - before[1]]).toEqual([100, 50]);

    // A notch is a notch: a page-unit wheel zooms exactly as far as the 120px pixel-unit one did.
    const pageWheeled = await evaluate<number>(page, "window.__probe.pageWheel()");
    expect(pageWheeled / wheeled).toBeCloseTo(wheeled / reset, 2);

    // Without a pointer the stage takes focus and the arrows scroll it (right reveals the right side, so the
    // copy shifts left); minus zooms out. ARIA lets no name onto a generic element, so the stage's key
    // instructions reach assistive technology only under a role that takes one.
    expect(await evaluate<string>(page, "window.__probe.focusStage()")).toBe(
      "fleet-mermaid-view-stage",
    );
    const stageNode = await accessibleNode(page, ".fleet-mermaid-view-stage");
    expect(stageNode.role).not.toBe("generic");
    expect(stageNode.name).toMatch(/arrow keys/);
    // The view's own name comes through reka's hidden title, not an aria-label on the content.
    expect(await accessibleNode(page, ".fleet-mermaid-view")).toEqual({
      role: "dialog",
      name: "Diagram at full size",
    });
    const beforeKeys = await evaluate<[number, number]>(page, "window.__probe.corner()");
    await page.keyboard.press("ArrowRight");
    const afterKeys = await evaluate<[number, number]>(page, "window.__probe.corner()");
    expect(afterKeys[0]).toBeLessThan(beforeKeys[0]);
    expect(afterKeys[1]).toBe(beforeKeys[1]);
    await page.keyboard.press("-");
    expect(await evaluate<number>(page, "window.__probe.width()")).toBeLessThan(pageWheeled);
    // A chord stays the browser's (Alt+ArrowLeft is Back), so it moves nothing.
    const beforeChord = await evaluate<[number, number]>(page, "window.__probe.corner()");
    await page.keyboard.down("Alt");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.up("Alt");
    expect(await evaluate<[number, number]>(page, "window.__probe.corner()")).toEqual(beforeChord);

    // The system appearance flipping under an open view: the pass redraws the mount, and the view follows.
    const ids = await evaluate<{ column: string; view: string }>(page, "window.__probe.ids()");
    expect(ids.view).toBe(ids.column);
    const beforeFlip = await evaluate<number>(page, "window.__probe.width()");
    await preferScheme(cdp, "dark");
    await evaluate(page, WHEN_REDRAWN(ids.column));
    const flipped = await evaluate<{ column: string; view: string; open: boolean }>(
      page,
      "window.__probe.ids()",
    );
    expect(flipped).toEqual({ column: flipped.column, view: flipped.column, open: true });
    expect(flipped.column).not.toBe(ids.column);
    expect(await evaluate<number>(page, "window.__probe.width()")).toBe(beforeFlip);

    await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
    expect(await evaluate<string>(page, VIEW_ON_PAPER)).toBe("none");
    await cdp.send("Emulation.setEmulatedMedia", { media: "" });

    await page.keyboard.press("Escape");
    expect(await evaluate<Record<string, unknown>>(page, "window.__probe.closed()")).toEqual({
      open: false,
      focusOnOpener: true,
      locked: "visible",
    });
  } finally {
    await page.close();
  }
});

// The view is appended to <body>, outside the content VitePress swaps on a route change, so a reader who leaves the
// page through history (the browser's Back or Forward, which the modal cannot make inert) would otherwise keep the
// old diagram over the new page with its scroll locked.
test("the view closes when the reader leaves its page through history", async () => {
  const { page, cdp } = await openPage();
  try {
    await evaluate(page, "document.querySelector('a[href*=\"other\"]').click()");
    await evaluate(page, WHEN_TITLED("Other"));
    await evaluate(page, "history.back()");
    await evaluate(page, WHEN_TITLED("Fixture"));
    await evaluate(page, WHEN_RENDERED);
    await evaluate(page, PROBES);
    expect(await evaluate<{ open: boolean }>(page, "window.__probe.open()")).toMatchObject({
      open: true,
    });
    await evaluate(page, "history.forward()");
    await evaluate(page, WHEN_TITLED("Other"));
    expect(await evaluate<Record<string, unknown>>(page, "window.__probe.closed()")).toMatchObject({
      open: false,
      locked: "visible",
    });

    // A finished lightbox left through history: the content update starts medium-zoom's fading close, and the
    // page stays inert under the fade until the close lands. The fade is the 300ms one, so a release in any task
    // between the two has room to show. Under reduced motion the close would land on the next frame.
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    await evaluate(page, WHEN_TITLED("Fixture", "history.back()"));
    await evaluate(page, WHEN_ATTACHED);
    expect(await evaluate<Record<string, boolean | number>>(page, LEAVE_OPEN_LIGHTBOX)).toEqual({
      inertAtOpen: true,
      inertChangesBeforeClosed: 0,
      inertAfterClose: false,
      overlayAfterClose: false,
    });
  } finally {
    await page.close();
  }
});

// What OPEN_LIGHTBOX measures, where the field name does not say:
//   atNavCorner      what a click on the nav bar's title would hit: the lightbox, or the nav still above it
//   linkedAttached   a linked image belongs to its link, so medium-zoom must leave it alone
//   buttonAttached   an image inside a native button belongs to that button, as a linked one belongs to its link
//   printedOriginal  on paper, with the lightbox open, whether the original image still shows
//   decorative       an image with an empty, missing, or blank alt has no name to be a button under: neither attached nor a button
//   layoutInert      the page behind the overlay is inert while the lightbox is up
interface Lightbox {
  inline: number;
  zoomed: number;
  opened: boolean;
  overlay: { color: string; opacity: string };
  atNavCorner: string;
  linkedAttached: boolean;
  buttonAttached: boolean;
  printedOriginal: string;
  decorative: { attached: boolean; tabindex: string | null; role: string | null }[];
  layoutInert: boolean;
}

/** Opens the first article image and measures once medium-zoom reports the open finished. */
const OPEN_LIGHTBOX = `new Promise((resolve) => {
  const img = document.querySelector(".vp-doc :not(a) > img");
  const inline = img.getBoundingClientRect().width;
  img.addEventListener("medium-zoom:opened", () => {
    const zoomed = document.querySelector(".medium-zoom-image--opened");
    const overlay = getComputedStyle(document.querySelector(".medium-zoom-overlay"));
    resolve({
      inline: Math.round(inline),
      zoomed: Math.round(zoomed.getBoundingClientRect().width),
      opened: document.body.classList.contains("medium-zoom--opened"),
      overlay: { color: overlay.backgroundColor, opacity: overlay.opacity },
      atNavCorner: (() => {
        const title = document.querySelector(".VPNavBarTitle a").getBoundingClientRect();
        return document.elementFromPoint(title.left + 4, title.top + 4).className;
      })(),
      linkedAttached: document.querySelector(".vp-doc a img").classList.contains("medium-zoom-image"),
      buttonAttached: document.querySelector(".vp-doc button img").classList.contains("medium-zoom-image"),
      printedOriginal: "",
      decorative: [
        document.querySelector('.vp-doc img[alt=""]'),
        document.querySelector(".vp-doc img:not([alt])"),
        document.querySelector('.vp-doc img[alt=" "]'),
      ].map((img) => ({
        attached: img.classList.contains("medium-zoom-image"),
        tabindex: img.getAttribute("tabindex"),
        role: img.getAttribute("role"),
      })),
      layoutInert: document.querySelector(".Layout").hasAttribute("inert"),
    });
  }, { once: true });
  img.focus();
  img.click();
})`;

/** The original image's visibility, read under print media with the lightbox up. */
const PRINTED_ORIGINAL = `getComputedStyle(document.querySelector(".vp-doc img")).visibility`;

/** Whether any focusable behind the overlay (the skip link, the nav, the article's links and images) takes focus: what a Tab would land on. */
const FOCUS_BEHIND_OVERLAY = `[...document.querySelectorAll(".Layout a, .Layout button, .Layout [tabindex]")].some((el) => {
  el.focus();
  return document.activeElement === el;
})`;

/** Whether the first image takes a focus() aimed at it: the tabindex image-zoom.ts gave it. */
const FOCUS_IMAGE = `(() => {
  const img = document.querySelector(".vp-doc img");
  img.focus();
  return document.activeElement === img;
})()`;

/** How long a probe waits for medium-zoom to report an open finished before it reports that none did. */
const OPEN_BOUND_MS = harnessBound(5_000);

/** Arms the wait for the first image's lightbox to finish opening and returns once it listens, so a key pressed
 *  after this cannot open the lightbox unheard; KEY_OPENED reads what the wait saw. */
const ARM_KEY_OPENED = `(() => {
  window.__keyOpened = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ opened: false }), ${OPEN_BOUND_MS});
    document.querySelector(".vp-doc img").addEventListener("medium-zoom:opened", () => {
      clearTimeout(timer);
      const img = document.querySelector(".vp-doc img");
      const copy = document.querySelector(".medium-zoom-image--opened");
      resolve({
        opened: true,
        originalTabIndex: img.getAttribute("tabindex"),
        copyTabIndex: copy.getAttribute("tabindex"),
        copyRole: copy.getAttribute("role"),
      });
    }, { once: true });
  });
  return true;
})()`;

/** Whether the lightbox finished opening after the key press, and what the original and its copy carry. */
const KEY_OPENED = "window.__keyOpened";

/** Whether focus is back on the first image: what a close hands back to its opener. */
const FOCUS_ON_IMAGE = `document.activeElement === document.querySelector(".vp-doc img")`;

/** Opens the first image by a click, then closes it as a reader scrolling on does: a scroll past medium-zoom's offset; resolves at `closed` with where the scroll ended up. */
const SCROLL_CLOSE = `new Promise((resolve) => {
  const img = document.querySelector(".vp-doc img");
  img.addEventListener("medium-zoom:opened", () => {
    const target = Math.round(img.getBoundingClientRect().bottom + window.scrollY + 300);
    img.addEventListener("medium-zoom:closed", () => {
      requestAnimationFrame(() => resolve({ target, scrollY: Math.round(window.scrollY), focused: document.activeElement === img }));
    }, { once: true });
    window.scrollTo(0, target);
  }, { once: true });
  img.focus();
  img.click();
})`;

/** Resolves once the overlay has left the document, with the page's inert state. */
const WHEN_OVERLAY_GONE = `new Promise((resolve) => {
  const state = () => ({
    overlay: document.querySelector(".medium-zoom-overlay") !== null,
    layoutInert: document.querySelector(".Layout").hasAttribute("inert"),
  });
  if (!state().overlay) return resolve(state());
  new MutationObserver((_, observer) => {
    if (state().overlay) return;
    observer.disconnect();
    resolve(state());
  }).observe(document.body, { childList: true });
})`;

/** Clicks the first image and leaves for the other page inside the opening transition; resolves once medium-zoom reports the close on the (by then detached) image. */
const LEAVE_OPENING_LIGHTBOX = `new Promise((resolve) => {
  const img = document.querySelector(".vp-doc img");
  let opened = false;
  img.addEventListener("medium-zoom:opened", () => { opened = true; }, { once: true });
  img.addEventListener("medium-zoom:closed", () => {
    resolve({
      opened,
      inert: document.querySelector(".Layout").hasAttribute("inert"),
      overlay: document.querySelector(".medium-zoom-overlay") !== null,
      navigated: !img.isConnected && document.querySelector("h1").textContent.startsWith("Other"),
    });
  }, { once: true });
  // medium-zoom reads the transition's duration as the open starts and again as the close starts. The sheet
  // covers the first read alone, so the open outlasts a slow page module and the close is timed from the normal 300ms.
  const slowOpen = document.createElement("style");
  slowOpen.textContent = ".medium-zoom-image { transition-duration: 10s !important }";
  document.head.append(slowOpen);
  img.click();
  slowOpen.remove();
  document.querySelector('a[href*="other"]').click();
})`;

/** Resolves once medium-zoom has attached the page's images, which follows the render by a tick. */
const WHEN_ATTACHED = `new Promise((resolve) => {
  const attached = () => document.querySelector(".vp-doc img.medium-zoom-image") !== null;
  if (attached()) return resolve(true);
  new MutationObserver((_, observer) => {
    if (!attached()) return;
    observer.disconnect();
    resolve(true);
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ["class"] });
})`;

/** Leaves an open lightbox by Forward and reports whether the page stayed inert from the open until medium-zoom's closed event, and came back after it. */
const LEAVE_OPEN_LIGHTBOX = `new Promise((resolve) => {
  const img = document.querySelector(".vp-doc img");
  const layout = document.querySelector(".Layout");
  img.addEventListener("medium-zoom:opened", () => {
    const inertAtOpen = layout.hasAttribute("inert");
    let inertChangesBeforeClosed = 0;
    const observer = new MutationObserver((records) => { inertChangesBeforeClosed += records.length; });
    observer.observe(layout, { attributes: true, attributeFilter: ["inert"] });
    img.addEventListener("medium-zoom:closed", () => {
      // medium-zoom dispatches closed from its own handler, so the theme's release in it is still an undelivered
      // record here. disconnect drops it. A release in an earlier task was delivered, and counted.
      observer.disconnect();
      resolve({
        inertAtOpen,
        inertChangesBeforeClosed,
        inertAfterClose: layout.hasAttribute("inert"),
        overlayAfterClose: document.querySelector(".medium-zoom-overlay") !== null,
      });
    }, { once: true });
    history.forward();
  }, { once: true });
  img.click();
})`;

/** Clicks the broken-srcset image and reports the lightbox once its open finishes, or at the bound without one. */
const OPEN_BROKEN = `new Promise((resolve) => {
  const img = document.querySelector(".vp-doc img[srcset]");
  const state = (opened) => ({
    inert: document.querySelector(".Layout").hasAttribute("inert"),
    overlay: document.querySelector(".medium-zoom-overlay") !== null,
    opened,
  });
  const timer = setTimeout(() => resolve(state(false)), ${OPEN_BOUND_MS});
  img.addEventListener("medium-zoom:opened", () => {
    clearTimeout(timer);
    resolve(state(true));
  }, { once: true });
  img.click();
})`;

/** A focus() aimed at the second image while the first is up: the inert page refuses it. */
const FOCUS_SECOND_IMAGE = `(() => {
  const second = document.querySelectorAll(".vp-doc img:not(a img)")[1];
  second.focus();
  return document.activeElement === second;
})()`;

/** Resolves once medium-zoom reports the close, with the motion preference it ran under. */
const WHEN_LIGHTBOX_CLOSED = `new Promise((resolve) => {
  const img = document.querySelector(".vp-doc :not(a) > img");
  const closed = () => ({
    overlay: document.querySelector(".medium-zoom-overlay") !== null,
    hidden: img.classList.contains("medium-zoom-image--hidden"),
    motion: matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "no-preference",
    layoutInert: document.querySelector(".Layout").hasAttribute("inert"),
  });
  if (!closed().overlay) return resolve(closed());
  img.addEventListener("medium-zoom:closed", () => resolve(closed()), { once: true });
})`;

// The reduced-motion sheet stops every transition, and medium-zoom then finishes an open or close on the next frame
// with no transitionend to wait for; the second pass runs under that preference.
test("an article image opens by click or Enter in a lightbox over the nav, larger than inline, page inert, focus back after; a linked or unnamed image does not; the original prints; Escape closes it, under reduced motion too", async () => {
  const { page, cdp } = await openPage();
  try {
    // The control: with no lightbox up the same probe finds something behind the (absent) overlay to focus.
    expect(await evaluate<boolean>(page, FOCUS_BEHIND_OVERLAY)).toBe(true);
    for (const motion of ["no-preference", "reduce"]) {
      const features = [{ name: "prefers-reduced-motion", value: motion }];
      await cdp.send("Emulation.setEmulatedMedia", { features });
      const lightbox = await evaluate<Lightbox>(page, OPEN_LIGHTBOX);
      await cdp.send("Emulation.setEmulatedMedia", { media: "print", features });
      lightbox.printedOriginal = await evaluate<string>(page, PRINTED_ORIGINAL);
      await cdp.send("Emulation.setEmulatedMedia", { media: "", features });
      expect(lightbox).toEqual({
        inline: lightbox.inline,
        zoomed: lightbox.zoomed,
        opened: true,
        overlay: { color: lightbox.overlay.color, opacity: "1" },
        atNavCorner: "medium-zoom-overlay",
        linkedAttached: false,
        buttonAttached: false,
        printedOriginal: "visible",
        decorative: [
          { attached: false, tabindex: null, role: null },
          { attached: false, tabindex: null, role: null },
          { attached: false, tabindex: null, role: null },
        ],
        layoutInert: true,
      });
      // A real Tab is not pressed: with the whole page inert it leaves the document for the browser's own UI, and a
      // headless page that lost focus stalls its transitions.
      expect(await evaluate<boolean>(page, FOCUS_BEHIND_OVERLAY)).toBe(false);
      expect(lightbox.zoomed).toBeGreaterThan(lightbox.inline * 1.5);
      expect(lightbox.overlay.color).not.toBe("rgba(0, 0, 0, 0)");
      await page.keyboard.press("Escape");
      expect(await evaluate<Record<string, unknown>>(page, WHEN_LIGHTBOX_CLOSED)).toEqual({
        overlay: false,
        hidden: false,
        motion,
        layoutInert: false,
      });
      // The probe focused then clicked, a pointer's order on a focusable image; the close hands focus back.
      expect(await evaluate<boolean>(page, FOCUS_ON_IMAGE)).toBe(true);
    }
    expect(await evaluate<boolean>(page, FOCUS_IMAGE)).toBe(true);
    expect(await accessibleNode(page, ".vp-doc img")).toEqual({
      role: "button",
      name: "A picture",
    });
    // The wait is armed before the key and reads the open's finish, not the body class medium-zoom sets a frame
    // into the open: the Escape below is to close a finished lightbox, not to cancel an opening one.
    await evaluate(page, ARM_KEY_OPENED);
    await page.keyboard.press("Enter");
    // The original is what medium-zoom clones (a srcset image gets a second, later copy), so it carries no
    // button attributes while it is hidden behind its copy.
    expect(await evaluate<Record<string, unknown>>(page, KEY_OPENED)).toEqual({
      opened: true,
      originalTabIndex: null,
      copyTabIndex: null,
      copyRole: null,
    });
    // The second image, behind the overlay, refuses focus, so the Enter lands on the body and the pending focus
    // return is untouched.
    expect(await evaluate<boolean>(page, FOCUS_SECOND_IMAGE)).toBe(false);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    expect(await evaluate<Record<string, unknown>>(page, WHEN_LIGHTBOX_CLOSED)).toEqual({
      overlay: false,
      hidden: false,
      motion: "reduce",
      layoutInert: false,
    });
    // medium-zoom hid the original while its copy was up, which drops focus to <body>.
    expect(await evaluate<boolean>(page, FOCUS_ON_IMAGE)).toBe(true);

    // Leaving the page inside the opening transition: the content update closes the lightbox before its open
    // finishes, and the close frees the new page. `opened` proves the other page landed inside the open.
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    expect(await evaluate<Record<string, boolean>>(page, LEAVE_OPENING_LIGHTBOX)).toEqual({
      opened: false,
      inert: false,
      overlay: false,
      navigated: true,
    });
  } finally {
    await page.close();
  }
});

// A scroll past medium-zoom's offset closes the lightbox; the focus return must not scroll the image back into view
// and undo the reader's scroll. Its own tab: the lightbox test's later route-change scenario wedged headless Chrome
// when this ran before it in the same tab.
test("a lightbox closed by scrolling away hands focus back without scrolling the image into view", async () => {
  const { page } = await openPage();
  try {
    await evaluate(page, WHEN_ATTACHED);
    const scrolled = await evaluate<{ target: number; scrollY: number; focused: boolean }>(
      page,
      SCROLL_CLOSE,
    );
    expect(scrolled).toEqual({
      target: scrolled.target,
      scrollY: scrolled.target,
      focused: true,
    });
  } finally {
    await page.close();
  }
});

// medium-zoom loads a high-resolution clone of a srcset image; when the chosen candidate fails it opens on the copy
// of the original, so the lightbox finishes its open and closes like any other.
test("an image whose srcset candidate fails still opens, and the next content update closes it and frees the page", async () => {
  const { page } = await openPage();
  try {
    await evaluate(page, WHEN_ATTACHED);
    expect(await evaluate<Record<string, boolean>>(page, OPEN_BROKEN)).toEqual({
      inert: true,
      overlay: true,
      opened: true,
    });
    await evaluate(
      page,
      WHEN_TITLED("Other", "document.querySelector('a[href*=\"other\"]').click()"),
    );
    expect(await evaluate<Record<string, unknown>>(page, WHEN_OVERLAY_GONE)).toEqual({
      overlay: false,
      layoutInert: false,
    });
  } finally {
    await page.close();
  }
});

// Auto layout hands a column its longest word once the table is wider than the wrapper, so a whole 90-character token
// left its prose neighbour a dozen lines of two words each; the token now counts whole only up to a share of the
// wrapper and wraps inside past it, while a table of whole tokens still scrolls in the wrapper.
test("a prose cell beside a long code token keeps a readable width, a table of many code columns scrolls in its wrapper, and on paper both fit the page", async () => {
  const { page, cdp } = await openPage();
  try {
    const [crush, wide] = await evaluate<Column[]>(page, MEASURE_TABLES);
    expect(crush.cells).toHaveLength(2);
    expect(crush.cells[1]).toBeGreaterThanOrEqual(14 * REM);
    expect(crush.cells[0] + crush.cells[1]).toBeLessThanOrEqual(crush.wrapper);
    expect(crush.codeLines).toBeGreaterThanOrEqual(2);
    expect(crush.scrolls).toBe(false);
    expect(wide.scrolls).toBe(true);
    expect(wide.codeLines).toBe(1);
    await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
    expect(await evaluate<boolean[]>(page, MEASURE_PRINT)).toEqual([true, true]);
  } finally {
    await page.close();
  }
});
