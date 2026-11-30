// The Colony bar panel's logic (packaging/omarchy/missionkit.colony/Model.js, a QML
// `.pragma library` file) under node: reading `colony status --bar` with and without
// schemaVersion, hostile status text, what the keyboard reaches, and the argv of each command.
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const src = await readFile(new URL("../packaging/omarchy/missionkit.colony/Model.js", import.meta.url), "utf8");
assert.ok(src.startsWith(".pragma library\n"));
// The file declares plain top-level functions and vars; expose them as one object.
const names = [...src.matchAll(/^(?:function|var) ([A-Za-z_]+)/gm)].map((m) => m[1]);
const M = new Function(`${src.replace(/^\.pragma library\n/, "")}\nreturn { ${names.join(", ")} };`)();

const v1 = {
  schemaVersion: 1,
  text: "1",
  tooltip: "alpha: 1 gate, 2 runs\nbeta: 0 gates, 0 runs",
  class: "gate",
  gates: 1,
  runs: 2,
  windows: 2,
  windowList: [
    {
      pid: 10,
      folder: "alpha",
      path: "/w/alpha",
      gates: 1,
      runs: 2,
      control: true,
      mission: { plan: "colony-local-models", done: 5, total: 7, next: "l5 — Colony bar widget" },
      launches: [
        { tab: "run:3", kind: "run", label: "#3 colony-local-models", state: "gate" },
        { tab: "term:2", kind: "chat", label: "claude", state: "running" },
      ],
    },
    { pid: 11, folder: "beta", path: "/w/beta", gates: 0, runs: 0, control: false, mission: null, launches: [{ tab: "run:1", kind: "run", label: "x", state: "running" }] },
  ],
};

test("schemaVersion 1: windows with their mission and launches", () => {
  const m = M.parse(JSON.stringify(v1));
  assert.equal(m.ok, true);
  assert.equal(m.versioned, true);
  assert.deepEqual([m.gates, m.runs, m.windows], [1, 2, 2]);
  assert.equal(m.tooltip, v1.tooltip);
  assert.equal(m.list.length, 2);
  assert.deepEqual(m.list[0].mission, { plan: "colony-local-models", done: 5, total: 7, next: "l5 — Colony bar widget" });
  assert.equal(M.progress(m.list[0].mission), "5/7");
  assert.equal(m.list[0].launches.length, 2);
  assert.equal(M.summary(m), "1 gate waits · 2 live runs");
});

test("an older colony (no schemaVersion): counts only; Run plan and Run queue stay off", () => {
  const old = M.parse(JSON.stringify({ text: "", tooltip: "alpha: 0 gates, 1 run", class: "running", gates: 0, runs: 1, windows: 1, windowList: v1.windowList }));
  assert.equal(old.versioned, false);
  assert.equal(old.list.length, 0, "no per-window list without schemaVersion");
  assert.equal(old.windows, 1);
  assert.deepEqual(M.rows(old).map((r) => r.key), ["command:inbox", "command:open"]);
  // Nothing running: only Open Colony (it starts Colony).
  const none = M.parse(JSON.stringify({ schemaVersion: 1, text: "", tooltip: "Colony is not running", class: "none", gates: 0, runs: 0, windows: 0, windowList: [] }));
  assert.equal(M.summary(none), "Not running");
  assert.deepEqual(M.rows(none).map((r) => r.key), ["command:open"]);
  // Not JSON at all.
  const bad = M.parse("colony: command not found");
  assert.equal(bad.ok, false);
  assert.equal(bad.tooltip, "Colony: status unavailable");
  assert.deepEqual(M.rows(bad).map((r) => r.key), ["command:open"]);
});

test("hostile status text stays one capped line; bad tabs, kinds, states and pids are dropped", () => {
  const evil = structuredClone(v1);
  evil.windowList[0].folder = "<img src=https://example.invalid/t>\n\u0007x";
  evil.windowList[0].mission.next = "y".repeat(1000);
  evil.windowList[0].launches = [
    { tab: "run:1; rm -rf ~", kind: "run", label: "bad tab", state: "running" },
    { tab: "run:2", kind: "shell", label: "bad kind", state: "running" },
    { tab: "run:3", kind: "run", label: "bad state", state: "ended" },
    { tab: "run:4", kind: "run", label: "a\u2028b\r\nc", state: "running" },
  ];
  evil.windowList.push({ pid: "12", folder: "string pid" }, { pid: -1 }, null);
  const m = M.parse(JSON.stringify(evil));
  assert.equal(m.list.length, 2);
  assert.equal(m.list[0].name, "<img src=https://example.invalid/t> x", "kept as text; PanelBody draws it as PlainText");
  assert.equal(m.list[0].mission.next.length, 160);
  assert.deepEqual(m.list[0].launches, [{ tab: "run:4", kind: "run", label: "a b c", state: "running" }]);
  const many = structuredClone(v1);
  many.windowList = Array.from({ length: 20 }, (_, i) => ({ ...v1.windowList[0], pid: 100 + i }));
  assert.equal(M.parse(JSON.stringify(many)).list.length, M.MAX_WINDOWS);
});

test("the keyboard reaches each focusable launch row, then the enabled commands; move clamps", () => {
  const m = M.parse(JSON.stringify(v1));
  const rows = M.rows(m);
  // beta's launch row is shown but not reachable: its window has no control socket (older Colony).
  assert.deepEqual(rows.map((r) => r.key), ["launch:10:run:3", "launch:10:term:2", "command:run-plan", "command:run-queue", "command:inbox", "command:open"]);
  assert.equal(M.move(rows, "", 0), "launch:10:run:3");
  assert.equal(M.move(rows, "launch:10:run:3", -1), "launch:10:run:3");
  assert.equal(M.move(rows, "launch:10:run:3", 1), "launch:10:term:2");
  assert.equal(M.move(rows, "command:open", 1), "command:open");
  assert.equal(M.move(rows, "gone", 1), "launch:10:run:3");
  assert.equal(M.move([], "x", 1), "");
  // More launches than drawn: only the drawn ones are reachable.
  const lots = structuredClone(v1);
  lots.windowList[0].launches = Array.from({ length: 12 }, (_, i) => ({ tab: `term:${i}`, kind: "chat", label: `c${i}`, state: "running" }));
  assert.equal(M.rows(M.parse(JSON.stringify(lots))).filter((r) => r.kind === "launch").length, M.SHOWN_LAUNCHES);
});

test("argv: commands only open something in Colony; a launch row asks its own window", () => {
  const m = M.parse(JSON.stringify(v1));
  const rows = M.rows(m);
  const argv = (key) => M.argv(M.rowFor(rows, key), "colony-hde");
  assert.deepEqual(argv("command:run-plan"), ["colony-hde", "--run-plan"]);
  assert.deepEqual(argv("command:run-queue"), ["colony-hde", "--run-queue"]);
  assert.deepEqual(argv("command:inbox"), ["colony-hde", "--inbox"]);
  assert.deepEqual(argv("command:open"), ["colony-hde"]);
  assert.deepEqual(argv("launch:10:run:3"), ["colony-hde", "--focus-tab=run:3", "--window=10"]);
  assert.equal(M.argv(null, "colony"), null);
  assert.equal(M.argv({ kind: "launch", tab: "run:1;id", pid: 10 }, "colony"), null);
  assert.equal(M.argv({ kind: "command", id: "git-prod" }, "colony"), null);
  // Every command flag is one Colony routes to a dialog or view (src-tauri/src/instance.rs VIEWS).
  assert.deepEqual(M.COMMANDS.map((c) => c.flag), ["--run-plan", "--run-queue", "--inbox", ""]);
});

test("the panel files: plain text everywhere, the cursor marked by its 1px border colour only", async () => {
  const dir = new URL("../packaging/omarchy/missionkit.colony/", import.meta.url);
  const body = await readFile(new URL("PanelBody.qml", dir), "utf8");
  const colony = await readFile(new URL("Colony.qml", dir), "utf8");
  for (const [name, qml] of [["PanelBody.qml", body], ["Colony.qml", colony]]) {
    assert.equal((qml.match(/textFormat: Text\.PlainText/g) ?? []).length, (qml.match(/Text \{/g) ?? []).length, name);
    assert.doesNotMatch(qml, /border-left|inset|hoverFillFor|selectedFillFor|accentBar/, name);
  }
  const choice = body.slice(body.indexOf("component Choice: Rectangle {"));
  assert.match(choice, /color: "transparent"/);
  assert.match(choice, /border\.width: 1\n/);
  assert.match(choice, /border\.color: hot \? body\.foreground/);
  assert.doesNotMatch(choice, /^\s*color:.*hot/m);
  // Keyboard: arrows / hjkl move, Enter / Space run, Esc closes (PanelKeyCatcher).
  assert.match(colony, /content: PanelKeyCatcher \{/);
  assert.match(colony, /onActivateRequested: if \(root\.cursorActive\) root\.run\(/);
  assert.match(colony, /onCloseRequested: root\.close\(\)/);
});
