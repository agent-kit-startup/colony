// Container-first layout contract (kit plan colony-ux-panes-bento-rail u1): what sizes content
// inside a centre view reads the view's own box (the named size container `cv` on
// `.pane-views > .view.cv` and `.ws-body > .cv`, or a nearer named container), never the window. A width or height
// @media may only size the shell chrome around the centre (an explicit allowlist below), so a
// new rule scoped to a view (`.cv-*`, `.mission-fold`, `.git-bento`, `.gg-*`, `.pr-*`, ...)
// fails here. Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const sheets = readdirSync(src).filter((f) => f.endsWith(".css")).sort();
const read = (f) => readFileSync(join(src, f), "utf8");

/** Comments and strings out (a brace in either must not count), same offsets not needed. */
function strip(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
}

/** A flat CSS parse: rules with their selector, at-rules with their prelude and children. */
function parse(css) {
  let i = 0;
  function block() {
    const out = [];
    let start = i;
    while (i < css.length) {
      const c = css[i];
      if (c === "}") {
        i++;
        return out;
      }
      if (c === ";") {
        i++;
        start = i;
        continue;
      }
      if (c === "{") {
        const head = css.slice(start, i).trim();
        i++;
        if (head.startsWith("@")) {
          const m = /^@([\w-]+)\s*([\s\S]*)$/.exec(head);
          out.push({ at: m[1], prelude: m[2].trim(), children: block() });
        } else {
          const from = i;
          skipBody();
          out.push({ selector: head, body: css.slice(from, i - 1) });
        }
        start = i;
        continue;
      }
      i++;
    }
    return out;
  }
  // A declaration block (no nesting in Colony's sheets; a nested brace is still balanced).
  function skipBody() {
    let depth = 1;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
      i++;
    }
  }
  return block();
}

/** A media prelude that reads the viewport's size (width, height, inline/block size, ratio). */
const sizeMedia = (prelude) => /\b(?:min-|max-)?(?:device-)?(?:width|height|inline-size|block-size|aspect-ratio)\b/.test(prelude);

/** Shell chrome around the centre: the only selectors a viewport-size @media may hold. */
const SHELL = /^#(?:shell|top|top-actions|rail|side|status|btn-[a-z-]+)(?:\[[^\]]*\])?(?::[a-z-]+(?:\([^)]*\))?)*$/;
const shellOnly = (selector) =>
  selector
    .split(",")
    .every((one) => one.trim().split(/\s*[>+~]\s*|\s+/).filter(Boolean).every((compound) => SHELL.test(compound)));

/** Every rule under a viewport-size @media whose selector is not shell chrome. */
function viewportSizedInCentre(css) {
  const bad = [];
  const walk = (nodes, media) => {
    for (const n of nodes) {
      if (n.at) walk(n.children, n.at === "media" && sizeMedia(n.prelude) ? n.prelude : media);
      else if (media && !shellOnly(n.selector)) bad.push(`@media ${media} { ${n.selector} }`);
    }
  };
  walk(parse(strip(css)), null);
  return bad;
}

test("no viewport-size @media sizes anything inside a centre view", () => {
  for (const f of sheets) assert.deepEqual(viewportSizedInCentre(read(f)), [], `src/${f}: use @container cv (the view's box) instead`);
});

test("the contract catches the rules it replaced, in any sheet shape", () => {
  // The five width rules of origin/main a28e88a (src/styles.css), in their own shapes.
  const old = [
    "@media (min-width: 1024px) {\n  .cv-mission { overflow: auto; }\n  .mission-fold > .hero { grid-area: now; }\n}",
    "@media (min-width: 1700px) { .git-bento > .bento-side, .git-bento > .bento-prod { grid-column: span 2; } }",
    "@media (max-width: 1100px) { .git-bento { grid-template-columns: minmax(0, 1fr); } }",
    "@media (max-width: 1100px) { .gg-author { display: none; } }",
    "@media (max-width: 1100px) { .cf-main { grid-template-columns: minmax(0, 1fr); } }",
    "@media screen and (width < 800px) { .pr-row > .pr-meta { display: none; } }",
    "@media (max-height: 700px) { #shell .cv-body { gap: 4px; } }",
  ];
  for (const css of old) assert.equal(viewportSizedInCentre(css).length > 0, true, css);
  // A comment with a brace inside a block, and a string with one, do not confuse the parse.
  assert.equal(viewportSizedInCentre("@media (max-width: 380px) { .a { b: c; } /* x { y } */\n.chats-sub { padding: 0; } }").length, 2);
  assert.deepEqual(viewportSizedInCentre('.x::after { content: "}"; } @media (max-width: 900px) { #btn-quick, #btn-editor { display: none; } }'), []);
  // Shell chrome and non-size media stay allowed.
  assert.deepEqual(viewportSizedInCentre("@media (max-width: 1100px) { #shell { --side-w: 190px; } }"), []);
  assert.deepEqual(viewportSizedInCentre("@media (prefers-reduced-motion: reduce) { .gate.flash { animation: none; } }"), []);
  assert.deepEqual(viewportSizedInCentre("@container cv (min-width: 820px) { .mission-fold { display: grid; } }"), []);
});

test("each centre view is the named size container cv, and the views query it", () => {
  const css = read("styles.css");
  assert.match(css, /\.pane-views > \.view\.cv, \.ws-body > \.cv \{ container: cv \/ size; \}/);
  // Both hosts give the view an absolute, inset 0 box (size containment needs that).
  assert.match(css, /\.view \{ position: absolute; inset: 0; \}/);
  assert.match(css, /\.ws-body > \.cv \{ position: absolute; inset: 0; \}/);
  // Mission home: the 2x2 fold from an 820 x 560 view, one column below (no auto-fill middle).
  assert.match(css, /@container cv \(min-width: 820px\) and \(min-height: 560px\) \{[\s\S]*?\.mission-fold \{[^}]*grid-template-areas: "now attention" "flight queue"/);
  assert.match(css, /\.mission-fold \{ display: grid; grid-template-columns: minmax\(0, 1fr\);/);
  assert.doesNotMatch(css, /\.mission-fold \{[^}]*auto-fill/);
  // Git/CI bento: one column, two tracks from 900, the wide variant from 1500.
  assert.match(css, /@container cv \(min-width: 900px\) \{[\s\S]*?\.git-bento \{ grid-template-columns: minmax\(480px, 1\.4fr\) minmax\(400px, 1fr\); \}/);
  assert.match(css, /@container cv \(min-width: 1500px\) \{ \.git-bento \{ grid-template-columns: minmax\(0, 1\.6fr\) minmax\(560px, 1fr\); \} \}/);
});

/** The `@container prlist (max-width: Npx)` rules of hostreq.css: { max, selector, body }. */
function prlistRules() {
  const out = [];
  for (const n of parse(strip(read("hostreq.css")))) {
    if (n.at !== "container" || !/^prlist\b/.test(n.prelude)) continue;
    const m = /^prlist \(max-width: (\d+)px\)$/.exec(n.prelude);
    assert.ok(m, `prlist rules are max-width only: ${n.prelude}`);
    for (const r of n.children) if (r.selector) out.push({ max: Number(m[1]), selector: r.selector, body: r.body });
  }
  return out;
}
/** Selectors a prlist list `w` px wide hides (display: none). */
const prHidden = (w) => prlistRules().filter((r) => w <= r.max && /display:\s*none/.test(r.body)).map((r) => r.selector);
/** The widest list that still hides `cls`, or 0 when no rule hides it. */
const hideBelow = (cls) => Math.max(0, ...prlistRules().filter((r) => r.selector.endsWith(cls) && /display:\s*none/.test(r.body)).map((r) => r.max));

test("the PR list keeps author, age, checks, state and action at the Git tile widths (u4 fix of U0-03)", () => {
  const css = read("hostreq.css");
  // One shared template: the title is the only flexible track and takes the slack.
  const tpl = /\.pr-list \{[^}]*grid-template-columns: ([^;]+);/.exec(css)?.[1];
  assert.equal(tpl, "auto auto minmax(0, 1fr) auto auto auto auto");
  assert.match(css, /\.pr-row \{[^}]*grid-template-columns: subgrid;/);
  // The Git bento's Pull requests tile at 1440 (~410px), its narrow pane cases, and 1920 (~560px).
  for (const w of [320.5, 360, 400, 412, 480, 560, 680, 900]) {
    const hidden = prHidden(w);
    for (const cls of [".pr-by", ".pr-age", ".pr-checks", ".pr-state", ".pr-act", ".pr-title", ".pr-meta"]) {
      assert.equal(hidden.some((s) => s.endsWith(cls)), false, `${cls} hidden at ${w}px`);
    }
  }
  // Under 681px each row is two lines: title + action, then meta + checks + state.
  const two = prlistRules().filter((r) => r.max === 680);
  const at = (cls) => two.find((r) => r.selector === `.pr-row > ${cls}`)?.body ?? "";
  assert.match(at(".pr-title"), /grid-column: 3 \/ 6/);
  assert.match(at(".pr-meta"), /grid-row: 2/);
  assert.match(at(".pr-checks"), /grid-row: 2/);
  assert.match(at(".pr-state"), /grid-column: 6 \/ 8; grid-row: 2/);
  assert.match(at(".pr-act"), /grid-column: 6 \/ 8/);
  // Narrow tiles drop the author first, then the age, then the checks; never state/action/title.
  assert.equal(hideBelow(".pr-by"), 320);
  assert.equal(hideBelow(".pr-age"), 280);
  assert.equal(hideBelow(".pr-checks"), 240);
  for (const cls of [".pr-state", ".pr-act", ".pr-title", ".pr-num", ".pr-select"]) assert.equal(hideBelow(cls), 0, cls);
  assert.deepEqual(prHidden(300).sort(), [".pr-meta > .pr-by"]);
});
