// The Chats view's card fills its view (kit plan colony-ux-panes-bento-rail u9, U0-04/15/16):
// an auto-fill `.grid` around the one card held it to a single 380px+ track (536px of a
// 1119px centre at 1440), so its titles cut next to empty space. There is no layout engine
// here, so the contract is the chain that decides the card's inline size: the card is a
// direct child of `.cv-body` (a flex column that stretches its items), and no rule on the
// card, the view or its body sets a width, a cap or a grid track. With that chain the card's
// width is the view's width minus the body padding, whatever the pane. The rows reflow from
// the card's own inline size (`container: card / inline-size`). Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { elements } from "./test-dom.mjs";

const { ChatsView } = await import("../src/cockpit.ts");
const { chats } = await import("../src/chats.ts");

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const css = readdirSync(src)
  .filter((f) => f.endsWith(".css"))
  .map((f) => readFileSync(join(src, f), "utf8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, " ");

/** Every innermost rule (also the ones inside an @container/@media block) with its declarations. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1].split(",").map((s) => s.trim()).filter(Boolean),
  decls: Object.fromEntries(
    m[2]
      .split(";")
      .map((d) => d.split(":"))
      .filter((p) => p.length > 1)
      .map(([k, ...v]) => [k.trim(), v.join(":").trim()]),
  ),
}));

/** A selector whose subject (last compound) is this element. */
const subject = (sel, re) => re.test(sel.split(/\s*[>+~]\s*|\s+/).filter(Boolean).at(-1) ?? "");
const on = (re) => rules.filter((r) => r.selectors.some((s) => subject(s, re)));

/** What would give the card a width other than its container's. */
const SIZING = ["width", "max-width", "min-width", "inline-size", "max-inline-size", "min-inline-size", "flex", "flex-basis", "flex-grow", "flex-shrink", "grid-column", "grid-area", "justify-self", "align-self", "margin", "margin-left", "margin-right", "margin-inline", "zoom"];
const TRACKS = ["display", "grid-template-columns", "grid-template", "grid", "grid-auto-columns", "align-items", "flex-direction", "flex-wrap", "max-width", "width", "max-inline-size", "inline-size", "columns", "column-count", "column-width"];

function renderChats() {
  const host = new Proxy({}, { get: (_t, k) => (k === "workspaceRoot" ? () => "/w" : () => undefined) });
  chats.list = {
    dir: "/home/x/.claude/projects/-w",
    total: 3,
    sessions: [1, 2, 3].map((i) => ({ id: `0000000${i}-aaaa-bbbb-cccc-dddddddddddd`, title: `A long saved chat title number ${i}`, titleSource: "ai", modified: "2026-12-04T10:00:00Z", sizeBytes: 1000 * i })),
  };
  const v = new ChatsView(host);
  v.show();
  return v;
}

test("the Chats card is a direct child of the view body, with no grid around it", () => {
  const v = renderChats();
  const body = v.el.children[0];
  assert.ok(body.classList.contains("cv-body"), v.el.className);
  const cards = elements(v.el).filter((e) => e.classList.contains("chats-card"));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].parentNode, body, "the card sits straight in .cv-body, so it stretches to the view's inline size");
  const grids = elements(v.el).filter((e) => e.classList.contains("grid") && e !== body);
  assert.deepEqual(grids.map((g) => g.className), [], "no auto-fill .grid (one 380px+ track) between the view and its card");
  // The rows reflow from the card: the age and the id are their own cells.
  const row = elements(cards[0]).find((e) => e.classList.contains("chat-row"));
  assert.ok(row, "a saved chat row");
  assert.ok(elements(row).some((e) => e.classList.contains("chat-age")));
  assert.ok(elements(row).some((e) => e.classList.contains("chat-id")));
});

test("no rule sizes or caps the Chats card, the Chats view or its body", () => {
  const bad = [];
  for (const r of on(/\.chats-card\b/)) for (const k of SIZING) if (k in r.decls) bad.push(`${r.selectors.join(", ")} { ${k}: ${r.decls[k]} }`);
  for (const r of on(/\.cv-chats\b|\.cv-body\b/))
    if (r.selectors.some((s) => /\.cv-chats\b/.test(s)))
      for (const k of TRACKS) if (k in r.decls) bad.push(`${r.selectors.join(", ")} { ${k}: ${r.decls[k]} }`);
  assert.deepEqual(bad, []);
});

test("the shared chain stretches: .cv-body is a flex column that stretches, .card has no width or cap", () => {
  const body = on(/^\.cv-body$/).filter((r) => r.selectors.includes(".cv-body"));
  assert.ok(body.length, "a .cv-body rule");
  const d = Object.assign({}, ...body.map((r) => r.decls));
  assert.equal(d.display, "flex");
  assert.equal(d["flex-direction"], "column");
  assert.ok(!("align-items" in d) || /^(stretch|normal)$/.test(d["align-items"]), `.cv-body align-items: ${d["align-items"]}`);
  for (const k of ["width", "max-width", "max-inline-size", "inline-size"]) assert.ok(!(k in d), `.cv-body ${k}`);
  for (const r of rules.filter((x) => x.selectors.includes(".card")))
    for (const k of ["width", "max-width", "max-inline-size", "inline-size", "align-self", "flex-basis"]) assert.ok(!(k in r.decls), `.card { ${k}: ${r.decls[k]} }`);
});

test("the card stays an inline-size container and the rows drop the id, then the age, never the title", () => {
  const box = rules.find((r) => r.selectors.includes(".cv-chats .chats-card"));
  assert.ok(box, ".cv-chats .chats-card rule");
  assert.equal(box.decls.container, "card / inline-size");
  assert.match(css, /@container card \(max-width: 460px\)\s*\{\s*\.chat-row \.chat-id \{ display: none; \}/);
  assert.match(css, /@container card \(max-width: 360px\)\s*\{\s*\.chat-row \.chat-age \{ display: none; \}/);
  assert.ok(!rules.some((r) => r.selectors.some((s) => /\.chat-row/.test(s) && /\.grow\b/.test(s)) && r.decls.display === "none"), "the title cell is never hidden");
  // U0-16: the sub-labels are styled at every width, not only under a 380px card.
  const sub = [...css.matchAll(/@container[^{]*\{([^{}]*\{[^{}]*\})*[^{}]*\}/g)].some((m) => /\.chats-sub/.test(m[0]));
  assert.ok(!sub, ".chats-sub must sit outside any @container block");
  // The narrow run-kind rule comes after its 92px floor, or the floor always wins.
  const floor = css.indexOf(".run-row .run-kind { display: inline-flex");
  const narrow = css.search(/@container \(max-width: 380px\) \{ \.run-row \.run-kind \{ min-width: 0; \} \}/);
  assert.ok(floor >= 0 && narrow > floor, `floor at ${floor}, narrow rule at ${narrow}`);
});
