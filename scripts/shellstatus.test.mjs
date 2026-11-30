// What a Colony window tells the omarchy-shell bar panel (src/shellstatus.ts → status.json v2,
// read by `colony status --bar`), and which views the panel may ask for: Run plan and Run
// queue map to the actions that open their dialog, a focus takes run/term tab ids only.
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { barViewAction, isBarTab, launchesOf, missionOf, shellStatus } from "../src/shellstatus.ts";

const plan = (o = {}) => ({
  id: "colony-local-models",
  file: "colony-local-models.plan.md",
  progress: { completed: 5, total: 7 },
  currentTodo: null,
  nextTodo: { id: "l5-widget-panel", content: "l5 — Colony bar widget" },
  ...o,
});

test("the mission is the HANDOFF plan: name, progress n/m and the to-do in progress, else the next one", () => {
  assert.deepEqual(missionOf("colony-local-models.plan.md", [plan()]), { plan: "colony-local-models", done: 5, total: 7, next: "l5 — Colony bar widget" });
  assert.equal(missionOf("colony-local-models.plan.md", [plan({ currentTodo: { id: "l4", content: "l4 now" } })]).next, "l4 now");
  assert.equal(missionOf("colony-local-models.plan.md", [plan({ nextTodo: null })]).next, null);
  // Not listed by the snapshot yet: the file name, no progress.
  assert.deepEqual(missionOf("other.plan.md", [plan()]), { plan: "other", done: 0, total: 0, next: null });
  assert.equal(missionOf("", [plan()]), null);
  // Done never exceeds total; long to-dos are capped.
  const m = missionOf("colony-local-models.plan.md", [plan({ progress: { completed: 9, total: 3 }, nextTodo: { id: "x", content: "y ".repeat(200) } })]);
  assert.equal(m.done, 3);
  assert.ok(m.next.length <= 160 && m.next.endsWith("…"));
});

test("launches: live ones only, as run / queue / chat, with the tab a click focuses", () => {
  const list = [
    { tabId: "run:3", kind: "driver", label: "#3 colony-local-models", state: "gate" },
    { tabId: "run:4", kind: "queue", label: "queue", state: "running" },
    { tabId: "term:2", kind: "interactive", label: "claude · driver chat", state: "starting" },
    { tabId: "term:5", kind: "interactive", label: "ended", state: "ended" },
    { tabId: "view:mission", kind: "driver", label: "not a tab", state: "running" },
  ];
  assert.deepEqual(launchesOf(list), [
    { tab: "run:3", kind: "run", label: "#3 colony-local-models", state: "gate" },
    { tab: "run:4", kind: "queue", label: "queue", state: "running" },
    { tab: "term:2", kind: "chat", label: "claude · driver chat", state: "starting" },
  ]);
  const many = Array.from({ length: 30 }, (_, i) => ({ tabId: `term:${i}`, kind: "interactive", label: `t${i}`, state: "running" }));
  assert.equal(launchesOf(many).length, 12);
});

test("the payload: runs counts the live launches; no folder, no mission", () => {
  const launches = [
    { tabId: "run:1", kind: "driver", label: "a", state: "running" },
    { tabId: "run:2", kind: "driver", label: "b", state: "ended" },
  ];
  const s = shellStatus({ folder: "/w/a", gates: 1, launches, activePlanFile: "colony-local-models.plan.md", plans: [plan()] });
  assert.deepEqual(Object.keys(s), ["folder", "gates", "runs", "mission", "launches"]);
  assert.equal(s.runs, 1);
  assert.equal(s.launches.length, 1);
  assert.equal(s.mission.plan, "colony-local-models");
  assert.equal(shellStatus({ folder: null, gates: 0, launches: [], activePlanFile: "x.plan.md", plans: [] }).mission, null);
});

test("bar views: Run plan and Run queue are the actions that open their dialog; nothing else is invented", () => {
  assert.deepEqual(barViewAction("run-plan"), { action: "run-plan" });
  assert.deepEqual(barViewAction("run-queue"), { action: "run-queue" });
  assert.deepEqual(barViewAction("inbox"), { view: "inbox" });
  assert.deepEqual(barViewAction("play"), { view: "play" });
  for (const v of ["run-plan-all", "git-prod", "", "focus-tab"]) assert.equal(barViewAction(v), null, v);
  for (const ok of ["run:1", "term:42"]) assert.ok(isBarTab(ok), ok);
  for (const bad of ["run:", "view:mission", "run:1;x", "term:1234567890"]) assert.ok(!isBarTab(bad), bad);
});

test("the window wires them: showView runs the run-plan / run-queue actions, which only open a dialog", async () => {
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /const bar = barViewAction\(view\);\n  if \(bar && "action" in bar\) \{\n    runAction\(bar\.action\);/);
  assert.match(main, /if \(m\.kind === "focus"\) return focusFromBar\(m\.tab\);/);
  // The actions are the top bar's Run plan and Run queue: the dialog (controls.openDialog) and
  // the queue lightbox (controls.openQueueDialog), whose Start is what runs anything.
  assert.match(main, /"run-plan": \(\) => host\.runPlan\(\),/);
  assert.match(main, /"run-queue": \(\) => host\.runQueue\(\),/);
  const runPlan = main.slice(main.indexOf("  runPlan: async () => {"), main.indexOf("  stopRun: async"));
  assert.match(runPlan, /controls\.openDialog\(/);
  assert.doesNotMatch(runPlan, /runs\.start\(/);
  const runQueue = main.slice(main.indexOf("  runQueue: async () => {"));
  const beforeDialog = runQueue.slice(0, runQueue.indexOf("controls.openQueueDialog("));
  assert.doesNotMatch(beforeDialog, /runs\.start\(|termLaunch\(/, "Run queue starts nothing before its dialog");
  assert.match(runQueue.slice(runQueue.indexOf("controls.openQueueDialog("), runQueue.indexOf("controls.openQueueDialog(") + 2000), /onStart: async/);
});
