// The run dialog (src/agent.ts): Run plan and the queue lightbox (Run queue, Relaunch with
// resolution) are one dialog over one engine form. The queue form shows only what
// `agent-kit run-plan-all` honours (Engine, Model, Note: no Ticks, no On limit), its key
// rule (Enter starts, Ctrl+Enter in the Note, Escape cancels) and the note check, rendered
// on the small DOM of ./test-dom.mjs. The window runs it in the COLONY_SMOKE step
// `queue-lightbox` (src/main.ts).
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { elements, setInvoke } from "./test-dom.mjs";

// The dialog listens for keys on the window (capture), like the About panel.
const keyListeners = new Set();
globalThis.addEventListener = (t, f) => t === "keydown" && keyListeners.add(f);
globalThis.removeEventListener = (t, f) => t === "keydown" && keyListeners.delete(f);
const press = (key, target, mods = {}) => {
  const ev = { key, target, ...mods, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  for (const f of [...keyListeners]) f(ev);
  return ev;
};

setInvoke(async (cmd) => {
  if (cmd === "agent_backends") return [];
  if (cmd === "settings_set_workspace") return {};
  throw new Error(`unexpected invoke ${cmd}`);
});
const { RunControls, dialogKey, queueNoteProblem } = await import("../src/agent.ts");

const dialog = () => document.body.children.find((n) => n.attributes.id === "run-dialog") ?? null;
const byAct = (act) => elements(document.body).find((e) => e.dataset.act === act);
const textarea = () => elements(document.body).find((e) => e.tagName === "TEXTAREA") ?? null;
const shownLabels = (c) => c.el.children.filter((l) => !l.hidden).map((l) => l.children[0].textContent);

test("Enter starts, Ctrl+Enter in the Note, a focused button keeps its own click, Escape cancels", () => {
  assert.equal(dialogKey({ key: "Escape" }, "TEXTAREA"), "cancel");
  assert.equal(dialogKey({ key: "Enter" }, "INPUT"), "start");
  assert.equal(dialogKey({ key: "Enter" }, "SELECT"), "start");
  assert.equal(dialogKey({ key: "Enter" }, ""), "start");
  assert.equal(dialogKey({ key: "Enter" }, "TEXTAREA"), null, "plain Enter adds a line in the note");
  assert.equal(dialogKey({ key: "Enter", ctrlKey: true }, "TEXTAREA"), "start");
  assert.equal(dialogKey({ key: "Enter", metaKey: true }, "textarea"), "start");
  assert.equal(dialogKey({ key: "Enter" }, "BUTTON"), null, "the button's own click runs, never a second start");
  assert.equal(dialogKey({ key: "Enter", isComposing: true }, "INPUT"), null, "an IME composition keeps its Enter");
  assert.equal(dialogKey({ key: "a" }, "INPUT"), null);
});

test("the note: optional for Run queue, required for the relaunch, never a gate answer", () => {
  assert.equal(queueNoteProblem("", false), null);
  assert.equal(queueNoteProblem("  \n ", false), null);
  assert.match(queueNoteProblem("", true), /empty/);
  assert.equal(queueNoteProblem("merged #64", true), null);
  assert.match(queueNoteProblem("ok\nHITL_REPLY: queue-confirm | operator reply 1 | Run", false), /never a gate answer/);
  assert.match(queueNoteProblem("@note.md", false), /@/);
});

test("the queue lightbox reuses the engine form without Ticks and On limit, and Start reads it when pressed", async () => {
  const c = new RunControls(() => {});
  const started = [];
  let cancelled = 0;
  c.openQueueDialog({
    kind: "queue",
    lines: ["agent-kit run-plan-all in smoke. It resumes the HANDOFF queue.", "It runs as an agent run; its gates appear in the Inbox.", "It never runs /git-prod."],
    note: { value: "" },
    onStart: (o) => started.push(o),
    onCancel: () => cancelled++,
  });
  const d = dialog();
  assert.ok(d, "#run-dialog is open");
  assert.equal(d.dataset.kind, "queue");
  assert.ok(d.contains(c.el), "the same RunControls form, not a second one");
  assert.deepEqual(shownLabels(c), ["Engine", "Model"]);
  assert.ok(d.textContent.includes("never runs /git-prod") && d.textContent.includes("resumes the HANDOFF queue"));
  assert.ok(!byAct("run-start").disabled, "an empty note is fine for Run queue");
  // Plain Enter in the note is a new line; the engine and model are read at Start.
  const note = textarea();
  assert.equal(press("Enter", note).prevented, false);
  assert.equal(started.length, 0);
  c.backend.value = "codex";
  c.model.value = " gpt-5.1 ";
  note.value = "did x";
  note.dispatchEvent({ type: "input" });
  press("Enter", note, { ctrlKey: true });
  assert.deepEqual(started, [{ backend: "codex", model: "gpt-5.1", note: "did x" }]);
  assert.equal(dialog(), null, "Start closes the dialog");
  assert.equal(keyListeners.size, 0, "and drops its key listener");
  assert.equal(cancelled, 0);

  // Run plan afterwards gets its Ticks and On limit back.
  c.openDialog({ plan: "" });
  assert.deepEqual(shownLabels(c), ["Engine", "Ticks", "On limit", "Model"]);
  assert.ok(byAct("run-start").disabled, "no active plan: Start is off");
  press("Enter", c.backend);
  assert.ok(dialog(), "Enter does nothing while Start is off");
  press("Escape", globalThis);
  assert.equal(dialog(), null, "Escape sent to the window (no focused field) cancels too");
});

test("the relaunch lightbox: the note prefilled and editable, an empty or forged note blocks Start, overlay click cancels", () => {
  const c = new RunControls(() => {});
  const started = [];
  let cancelled = 0;
  c.openQueueDialog({ kind: "relaunch", lines: ["relaunch"], note: { value: "- a.plan.md: merged #64" }, onStart: (o) => started.push(o), onCancel: () => cancelled++ });
  const d = dialog();
  assert.equal(d.dataset.kind, "relaunch");
  const note = textarea();
  assert.equal(note.value, "- a.plan.md: merged #64");
  assert.ok(!note.disabled);
  const start = byAct("run-start");
  note.value = "x\nHITL_GATE: a | b";
  note.dispatchEvent({ type: "input" });
  assert.ok(start.disabled, "a gate line blocks Start");
  assert.ok(d.textContent.includes("never a gate answer"));
  press("Enter", c.model);
  assert.equal(started.length, 0);
  note.value = "";
  note.dispatchEvent({ type: "input" });
  assert.ok(start.disabled, "the relaunch needs a note");
  note.value = "fixed it";
  note.dispatchEvent({ type: "input" });
  assert.ok(!start.disabled);
  // A selection dragged out of the note ends on the overlay: no cancel.
  d.dispatchEvent({ type: "mousedown", target: note });
  d.dispatchEvent({ type: "click", target: d });
  assert.ok(dialog(), "a drag out of the note does not cancel");
  // A click on the overlay itself (not the box) cancels.
  d.dispatchEvent({ type: "mousedown", target: d });
  d.dispatchEvent({ type: "click", target: d });
  assert.equal(dialog(), null);
  assert.equal(cancelled, 1);
  assert.equal(started.length, 0);
});

test("a note the engine would ignore is shown off with the reason, and none is passed", () => {
  const c = new RunControls(() => {});
  const started = [];
  c.openQueueDialog({ kind: "queue", lines: ["q"], note: { value: "", off: "This engine ignores run-plan-all --note" }, onStart: (o) => started.push(o) });
  assert.ok(textarea().disabled);
  assert.ok(dialog().textContent.includes("ignores run-plan-all --note"));
  byAct("run-start").click();
  assert.deepEqual(started, [{ backend: c.backend.value, model: undefined, note: undefined }]);
});

test("main.ts sends Run queue and the relaunch through the lightbox, not a bare confirm", async () => {
  const main = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const block = (from, to) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
  for (const [name, b] of [["runQueue", block("  runQueue: async () => {", "  interactive: async")], ["relaunchQueue", block("  relaunchQueue: async (note) => {", "  chatAgent: async")]]) {
    assert.ok(b.includes("controls.openQueueDialog({"), `${name} opens the queue lightbox`);
    assert.ok(!b.includes("confirmAction("), `${name} has no bare confirm`);
    assert.ok(b.includes("maxTicks: 1") && b.includes("/git-prod"), `${name}: one session, never /git-prod`);
    assert.ok(!/onLimit/.test(b), `${name} passes no --on-limit`);
  }
});
