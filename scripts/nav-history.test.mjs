// Back-forward history of the main pane (src/nav-history.ts). Node strips the types
// (Node 22.18 or later; src/nav-history.ts keeps to erasable syntax for that).
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { NavHistory } from "../src/nav-history.ts";
import { stripParts } from "../src/panes.ts";

const open = (...ids) => (id) => ids.includes(id);
const all = () => true;

test("back and forward walk the views the user opened", () => {
  const h = new NavHistory();
  h.visit("mission");
  h.visit("inbox");
  h.visit("git");
  assert.equal(h.back(all), "inbox");
  assert.equal(h.back(all), "mission");
  assert.equal(h.back(all), null);
  assert.equal(h.forward(all), "inbox");
  assert.equal(h.forward(all), "git");
  assert.equal(h.forward(all), null);
});

test("a new visit after going back drops the forward entries", () => {
  const h = new NavHistory();
  for (const id of ["mission", "inbox", "git"]) h.visit(id);
  h.back(all);
  h.visit("review");
  assert.equal(h.canForward(all), false);
  assert.equal(h.back(all), "inbox");
});

test("visiting the current entry again records nothing", () => {
  const h = new NavHistory();
  h.visit("mission");
  h.visit("mission");
  assert.equal(h.canBack(all), false);
});

test("back skips entries whose tab is closed", () => {
  const h = new NavHistory();
  for (const id of ["mission", "/r/a.ts", "inbox"]) h.visit(id);
  assert.equal(h.back(open("mission", "inbox")), "mission");
});

test("canBack and canForward ignore closed tabs", () => {
  const h = new NavHistory();
  h.visit("/r/a.ts");
  h.visit("mission");
  assert.equal(h.canBack(open("mission")), false);
  assert.equal(h.canBack(all), true);
  assert.equal(h.canForward(all), false);
});

test("forget removes a closed tab and keeps the position on the same entry", () => {
  const h = new NavHistory();
  for (const id of ["mission", "/r/a.ts", "inbox", "/r/a.ts", "git"]) h.visit(id);
  h.back(all); // on the second /r/a.ts
  h.back(all); // on inbox
  h.forget("/r/a.ts");
  assert.equal(h.current(), "inbox");
  assert.equal(h.back(all), "mission");
  assert.equal(h.forward(all), "inbox");
  assert.equal(h.forward(all), "git");
});

test("forget merges the neighbours it leaves side by side", () => {
  const h = new NavHistory();
  for (const id of ["mission", "/r/a.ts", "mission", "inbox"]) h.visit(id);
  h.forget("/r/a.ts");
  assert.equal(h.back(all), "mission");
  assert.equal(h.back(all), null);
});

test("forgetting the current entry moves to the most recent entry before it", () => {
  const h = new NavHistory();
  for (const id of ["mission", "inbox", "/r/a.ts"]) h.visit(id);
  h.forget("/r/a.ts");
  assert.equal(h.current(), "inbox");
  assert.equal(h.back(all), "mission");
});

test("forgetting the first entry while on it moves to the next one", () => {
  const h = new NavHistory();
  for (const id of ["/r/a.ts", "mission"]) h.visit(id);
  h.back(all);
  h.forget("/r/a.ts");
  assert.equal(h.current(), "mission");
  assert.equal(h.canBack(all), false);
});

test("the history keeps the last entries only", () => {
  const h = new NavHistory(3);
  for (const id of ["a", "b", "c", "d"]) h.visit(id);
  assert.equal(h.back(all), "c");
  assert.equal(h.back(all), "b");
  assert.equal(h.back(all), null);
});

test("reset starts an empty history", () => {
  const h = new NavHistory();
  for (const id of ["mission", "inbox"]) h.visit(id);
  h.reset();
  assert.equal(h.current(), null);
  assert.equal(h.canBack(all), false);
  h.visit("mission");
  assert.equal(h.canBack(all), false);
});

// The tab strip (kit ADR 2026-10-24 amend 2026-11-11 point 3, as amended by the operator call
// on u0 U0-09, 2026-12-05): Back / Forward, then exactly one view label when the pane shows a
// view (never more, never a tab: no close, no drag, not in the strip's order), then the
// document tabs. No view switch is drawn in it: a rail group with several views switches
// inside its view.
const views = new Set(["mission", "git", "cicd", "settings", "overview"]);
const isView = (id) => views.has(id);

test("a pane showing a view gets one view label; a pane showing a document gets none", () => {
  const strip = { order: ["/r/a.ts", "run:3"] };
  assert.deepEqual(stripParts(strip, "git", isView), { view: "git", docs: ["/r/a.ts", "run:3"] });
  assert.deepEqual(stripParts(strip, "/r/a.ts", isView), { view: null, docs: ["/r/a.ts", "run:3"] });
  assert.deepEqual(stripParts({ order: [] }, null, isView), { view: null, docs: [] });
  assert.deepEqual(stripParts({ order: [] }, "settings", isView), { view: "settings", docs: [] });
});

test("no view is ever a document tab, even one left in the strip's order", () => {
  const parts = stripParts({ order: ["mission", "/r/a.ts", "cicd"] }, "mission", isView);
  assert.deepEqual(parts.docs, ["/r/a.ts"]);
  assert.equal(parts.view, "mission");
});

test("the document tabs are the same set whichever view or document is shown", () => {
  const strip = { order: ["/r/a.ts", "/r/b.md"] };
  const sets = ["git", "/r/a.ts", "cicd", "/r/b.md", null].map((shown) => stripParts(strip, shown, isView).docs.join());
  assert.equal(new Set(sets).size, 1);
});

test("the tab strip draws no view switch and its view label is no tab; Ship and Workspace switch inside their views", async () => {
  const fs = await import("node:fs/promises");
  const read = (p) => fs.readFile(new URL(`../${p}`, import.meta.url), "utf8");
  const main = await read("src/main.ts");
  const from = main.indexOf("function renderTabs()");
  const renderTabs = main.slice(from, main.indexOf("\nfunction showTab(", from));
  assert.ok(from > 0 && renderTabs.length > 200, "renderTabs found");
  assert.ok(!/RAIL|tablist|view-switch|showTab\("(git|cicd)"\)/.test(renderTabs), "renderTabs reads no rail group and draws no switch");
  assert.match(renderTabs, /const parts = stripParts\(p\.strip, p\.shown, \(id\) => !!tabs\.get\(id\)\?\.pinned\);/, "views and documents split by stripParts");
  assert.match(renderTabs, /const docs = parts\.docs\n/, "the document tabs are parts.docs only");
  assert.match(renderTabs, /const label = viewTab \? \[viewLabel\(viewTab\)\] : \[\];/, "at most one view label");
  assert.match(renderTabs, /rest\.replaceChildren\(\.\.\.label, \.\.\.\(docs\.length \? \[h\("span", \{ class: "tab-sep" \}\)\] : \[\]\), docBar\)/, "the strip is the view label, the separator and the document tabs");
  assert.equal((renderTabs.match(/viewLabel\(/g) ?? []).length, 1, "one view label per strip");
  // The label is not a tab: a span with its own class, no data-tab (drag, close and the tab CSS
  // key on .tab and data-tab), no close, no listener.
  const vl = main.slice(main.indexOf("function viewLabel("), main.indexOf("\n}\n", main.indexOf("function viewLabel(")));
  assert.match(vl, /h\("span", \{ class: "view-label",/);
  assert.ok(!/class: "[^"]*\btab\b|dataset\.tab|data-tab|tab-close|addEventListener|draggable/.test(vl), vl);
  assert.match(main, /closest<HTMLElement>\("\.pane-tabs \.tab\[data-tab\]"\)/, "a drag starts on a document tab only");
  // Ship's two views are the members of its rail item, each wrapped with the inner switch.
  const views = /id: "ship",[^\n]*views: \[([^\]]*)\]/.exec(main)?.[1].replace(/["\s]/g, "");
  assert.equal(views, "git,cicd");
  const shipViews = main.slice(main.indexOf("const SHIP_VIEWS"), main.indexOf("];", main.indexOf("const SHIP_VIEWS")));
  assert.deepEqual([...shipViews.matchAll(/id: "([a-z]+)"/g)].map((m) => m[1]), ["git", "cicd"]);
  assert.match(main, /groupSection\("Ship", SHIP_VIEWS, info\.id, body/);
  assert.ok(!/\binner\??: /.test(main.slice(main.indexOf("interface RailItem"), main.indexOf("const CTRL_DIGITS"))), "no group is special-cased as inner");
  // The switch marks its current member with the 1px border colour only.
  const css = await read("src/styles.css");
  assert.ok(!css.includes("view-switch"), "the strip switch styles are gone");
  const active = css.split("\n").filter((l) => l.startsWith(".ws-nav-btn.active"));
  assert.equal(active.length, 1);
  assert.ok(/border-color/.test(active[0]) && !/background|border-left|inset|box-shadow/.test(active[0]), active[0]);
  // The view label: the focused pane's marks it with the 1px border colour of its box only.
  const label = css.split("\n").filter((l) => /\.view-label\b/.test(l) && l.includes("{"));
  assert.ok(label.length >= 2, "view label styles");
  for (const l of label) assert.ok(!/background|border-left|border-bottom|inset|box-shadow|text-decoration|outline/.test(l), l);
  assert.ok(label.some((l) => /^\.view-label \{[^\n]*border: 1px solid transparent;/.test(l)), "border reserved at rest");
  assert.ok(label.some((l) => /^\.pane\.focused \.view-label \{ border-color: var\(--blue\); \}$/.test(l)), "focused pane: border colour only");
});
