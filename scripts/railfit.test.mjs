// Rail labels read as whole words: the verdict over measured line boxes (src/railfit.ts).
// The COLONY_SMOKE step rail-labels-whole measures the real DOM. Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { railFitVerdict, railHidden } from "../src/railfit.ts";

const content = { left: 7.5, right: 68.5 };
const word = (w, ...lines) => ({ word: w, lines });

test("a single-line word inside the content box passes", () => {
  const fit = railFitVerdict(0, [{ label: "Workspace", content, words: [word("Workspace", { left: 9.6, right: 68.4 })] }]);
  assert.equal(fit.ok, true);
  assert.deepEqual(fit.labels, [{ label: "Workspace", broken: [], overflow: 0 }]);
});

test("a two-word label may wrap between its words", () => {
  const fit = railFitVerdict(0, [
    { label: "Flight Log", content, words: [word("Flight", { left: 23, right: 52 }), word("Log", { left: 28, right: 48 })] },
  ]);
  assert.equal(fit.ok, true);
});

test("a word laid out on two lines is broken inside the word", () => {
  const fit = railFitVerdict(0, [
    { label: "Processes", content, words: [word("Processes", { left: 8, right: 60 }, { left: 34, right: 40 })] },
  ]);
  assert.equal(fit.ok, false);
  assert.deepEqual(fit.labels[0].broken, ["Processes"]);
});

test("a line past the item's content box overflows", () => {
  const fit = railFitVerdict(0, [{ label: "Workspace", content, words: [word("Workspace", { left: 7.5, right: 74.3 })] }]);
  assert.equal(fit.ok, false);
  assert.equal(fit.labels[0].overflow, 5.8);
});

test("sub-pixel slack: 0.5px past the box still fits", () => {
  const fit = railFitVerdict(0, [{ label: "Workspace", content, words: [word("Workspace", { left: 7, right: 69 })] }]);
  assert.equal(fit.ok, true);
});

test("a rail that scrolls sideways fails even when every label fits", () => {
  const fit = railFitVerdict(3, [{ label: "Ship", content, words: [word("Ship", { left: 26, right: 49 })] }]);
  assert.equal(fit.ok, false);
  assert.equal(fit.railOverflowX, 3);
});

test("styles.css: rail labels never break inside a word, the rail fits Workspace", () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"), "utf8");
  const lbl = css.match(/^\.rail-item \.lbl \{([^}]*)\}/m);
  assert.ok(lbl, ".rail-item .lbl rule");
  assert.doesNotMatch(lbl[1], /overflow-wrap|word-break/);
  const railW = Number(css.match(/--rail-w: (\d+)px;/)[1]);
  // Workspace at 11px Adwaita Sans is 58.75px; the content box is --rail-w - 15px.
  assert.ok(railW - 15 >= 60.75, `--rail-w ${railW}px leaves under 2px over Workspace`);
});

// The rail at a small window height (u0 U0-19): the main group scrolls with a fade on an edge
// that has items out of view, and a cue there counts the items it hides.
const items = (n, h = 44, top = 7) => Array.from({ length: n }, (_, i) => ({ top: top + i * (h + 2), bottom: top + i * (h + 2) + h }));

test("every item in view: no fade, no cue", () => {
  assert.deepEqual(railHidden({ top: 0, bottom: 700 }, items(13), 18), { fadeTop: false, fadeBottom: false, above: 0, below: 0 });
  assert.deepEqual(railHidden({ top: 0, bottom: 700 }, [], 18), { fadeTop: false, fadeBottom: false, above: 0, below: 0 });
});

test("the h600 rail (13 items in 480px): the bottom cue counts the items out of view", () => {
  // Items end at 51, 97, ..., 465 (10th), 511 (11th): the 11th to 13th run past 480. The 10th
  // ends under the 18px cue (past 462) but its middle (443) is in view: it is not counted.
  const hid = railHidden({ top: 0, bottom: 480 }, items(13), 18);
  assert.equal(hid.fadeTop, false);
  assert.equal(hid.fadeBottom, true);
  assert.equal(hid.above, 0);
  assert.equal(hid.below, 3);
  // A taller cue covers the 10th item's middle too.
  assert.equal(railHidden({ top: 0, bottom: 480 }, items(13), 40).below, 4);
});

test("scrolled to the end: the top cue counts what scrolled away, the bottom has none", () => {
  // The last item ends at 473. Middles of the first four: -101, -55, -9, 37: three above 18.
  const all = items(13).map((r) => ({ top: r.top - 130, bottom: r.bottom - 130 }));
  const hid = railHidden({ top: 0, bottom: 480 }, all, 18);
  assert.equal(hid.fadeTop, true);
  assert.equal(hid.fadeBottom, false);
  assert.equal(hid.above, 3);
  assert.equal(hid.below, 0);
});

test("an edge that fades always gets a cue of at least 1", () => {
  // The last item runs 2px past the edge, its middle in view.
  const hid = railHidden({ top: 0, bottom: 100 }, [{ top: 0, bottom: 48 }, { top: 50, bottom: 102 }], 18);
  assert.deepEqual([hid.fadeBottom, hid.below], [true, 1]);
});

test("scrolled half way: both edges fade, each cue counts its own side", () => {
  const all = items(13).map((r) => ({ top: r.top - 60, bottom: r.bottom - 60 }));
  const hid = railHidden({ top: 0, bottom: 480 }, all, 18);
  assert.deepEqual([hid.fadeTop, hid.fadeBottom], [true, true]);
  assert.ok(hid.above >= 1 && hid.below >= 1 && hid.above + hid.below <= 13);
});

test("sub-pixel slack: an item 0.5px past the edge does not fade it", () => {
  const hid = railHidden({ top: 0, bottom: 100 }, [{ top: -0.4, bottom: 50 }, { top: 52, bottom: 100.5 }], 18);
  assert.deepEqual([hid.fadeTop, hid.fadeBottom, hid.above, hid.below], [false, false, 0, 0]);
});

test("styles.css: the cue takes no layout space and no pointer, and items scroll clear of it", () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"), "utf8");
  const rule = (sel) => css.split("\n").find((l) => l.startsWith(`${sel} {`)) ?? "";
  const cue = rule(".rail-cue");
  assert.match(cue, /height: 18px;/);
  assert.match(cue, /pointer-events: none;/);
  assert.match(cue, /background: var\(--bg-secondary\);/, "the rail's own background, no tint");
  assert.match(rule("#rail-cue-top"), /margin-bottom: -18px; border-bottom: 1px solid var\(--border\);/);
  assert.match(rule("#rail-cue-bottom"), /margin-top: -18px; border-top: 1px solid var\(--border\);/);
  assert.match(rule("#rail-scroll"), /scroll-padding-block: 18px;/);
  assert.match(rule(".rail-cue[hidden]"), /display: none;/);
  // The cue is never a rail item: the arrow keys, the label fit and the smoke list skip it.
  const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts"), "utf8");
  for (const id of ["rail-cue-top", "rail-cue-bottom"]) assert.match(main, new RegExp(`<div id="${id}" class="rail-cue" aria-hidden="true" hidden></div>`));
  assert.match(main, /const RAIL_CUE_PX = 18;/);
});
