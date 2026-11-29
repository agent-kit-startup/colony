// Engine picker and run start for `agent-kit run-plan --events ndjson` (driver mode).
// The controls live in the run dialog (Run plan in Mission); each run then opens its own center
// tab (./transcript.ts). Runs live in ./runs.ts. Colony never answers a gate by itself.
import { open } from "@tauri-apps/plugin-dialog";
import { api, type BackendChoice, errText, h } from "./api";
import { type Gate, type Run, runs } from "./runs";
import { noteProblem, preanswerSetting } from "./resolver";
import { parseBudget } from "./usage";

/**
 * Shown text for each engine id. The id itself is what `--backend` takes and
 * what settings remember, so it never changes; this is presentation only.
 * `openrouter` is the backend that runs through Ori, so the picker names the
 * vendor the operator recognizes instead of the id.
 */
const ENGINE_LABELS: Record<string, string> = {
  openrouter: "OpenRouter",
};

/** The key handling the run dialog shares: the fields of a KeyboardEvent it reads. */
export interface DialogKey { key: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean }

/**
 * What a key does in the run dialog, `tag` being the focused element's tag name. Escape
 * cancels. Enter starts from a text field or a picker; in the multi-line Note it adds a line
 * and Ctrl+Enter (Cmd+Enter) starts; on a focused button it stays that button's own click
 * (Start starts, Cancel cancels), so one Enter never starts twice.
 */
export function dialogKey(ev: DialogKey, tag: string): "start" | "cancel" | null {
  if (ev.isComposing) return null;
  if (ev.key === "Escape") return "cancel";
  if (ev.key !== "Enter") return null;
  const t = tag.toUpperCase();
  if (t === "BUTTON" || t === "A") return null;
  if (t === "TEXTAREA") return ev.ctrlKey || ev.metaKey ? "start" : null;
  return "start";
}

/**
 * Why the queue dialog's Note cannot go to `run-plan-all --note`, or null when it can. The
 * relaunch needs one (it is the point of the relaunch); Run queue takes it optionally.
 */
export function queueNoteProblem(note: string, required: boolean): string | null {
  if (!note.trim()) return required ? "The resolution note is empty: write what you did about each gate, or cancel" : null;
  return noteProblem(note);
}

/** What the queue dialog starts with (read when Start is pressed, not when it opens). */
export interface QueueStart { backend: string; model?: string; note?: string }

/** The queue lightbox (Run queue, Relaunch with resolution) over the shared run dialog. */
export interface QueueDialog {
  /** `queue`: Run queue. `relaunch`: Relaunch with resolution (the note is required). */
  kind: "queue" | "relaunch";
  /** What the run does: resume or propose, driver run or terminal tab, never /git-prod. */
  lines: string[];
  /** The Note field: its prefill, or why it is off (`off`: shown disabled with the reason);
   *  null leaves the field out (the reason is then one of `lines`). */
  note: { value: string; off?: string } | null;
  onStart: (o: QueueStart) => unknown;
  onCancel?: () => void;
}

const KEYS_HINT = "Enter starts \u00b7 Esc or a click outside cancels";
const NOTE_KEYS_HINT = "Enter adds a line in the note, Ctrl+Enter starts \u00b7 Esc or a click outside cancels";

export class RunControls {
  readonly backend: HTMLSelectElement;
  readonly ticks: HTMLInputElement;
  readonly onLimit: HTMLSelectElement;
  readonly model: HTMLInputElement;
  readonly note: HTMLElement;
  readonly el: HTMLElement;
  /** The Ticks and On limit fields: the run-plan dialog only (run-plan-all has neither). */
  private tickField: HTMLElement;
  private limitField: HTMLElement;
  private choices: BackendChoice[] = [];
  /** The engine was picked in Colony (picker change or remembered for the folder). */
  private explicit = false;

  constructor(private status: (msg: string) => void) {
    this.backend = h("select", { title: "Engine for this run (agent-kit run-plan --backend; also picks the vendor CLI for Open interactive), remembered for this folder" });
    this.onLimit = h("select", { title: "On a vendor usage limit, continue the next fresh tick on this engine (--on-limit; once per run)" });
    this.model = h("input", { type: "text", placeholder: "default model", title: "Optional model id (--model), remembered for this folder", class: "model" });
    this.note = h("span", { class: "hint run-note" });
    this.ticks = h("input", { type: "number", min: "1", max: "200", value: "10", title: "Max ticks", class: "num" });
    this.tickField = h("label", {}, h("span", { class: "dim" }, "Ticks"), this.ticks);
    this.limitField = h("label", {}, h("span", { class: "dim" }, "On limit"), this.onLimit);
    this.el = h(
      "div",
      { class: "engine-bar" },
      h("label", {}, h("span", { class: "dim" }, "Engine"), this.backend),
      this.tickField,
      this.limitField,
      h("label", {}, h("span", { class: "dim" }, "Model"), this.model),
    );
    this.setChoices([]);
    this.backend.addEventListener("change", () => {
      this.explicit = true;
      this.renderNote();
      this.remember({ backend: this.backend.value });
    });
    this.onLimit.addEventListener("change", () => this.remember({ onLimit: this.onLimit.value || null }));
    this.model.addEventListener("change", () => this.remember({ model: this.model.value.trim() || null }));
    this.ticks.addEventListener("change", () => this.remember({ maxTicks: Number(this.ticks.value) || null }));
    this.refreshChoices();
  }

  /** Re-read the backend table, e.g. after an engine update changed what the kit knows. */
  refreshChoices() {
    api.agentBackends().then((c) => this.setChoices(c), () => {});
  }

  private setChoices(choices: BackendChoice[]) {
    this.choices = choices;
    // Without a choice made in Colony, the desktop's default agent (Omarchy) wins over claude.
    const system = this.explicit ? undefined : choices.find((c) => c.systemDefault)?.id;
    const keep = system ?? (this.backend.value || "claude");
    const keepLimit = this.onLimit.value;
    const ids = choices.length ? choices.map((c) => c.id) : ["claude", "codex", "cursor-acp", "cursor-agent", "openrouter", "auto"];
    const label = (id: string) => {
      const c = choices.find((x) => x.id === id);
      // The option VALUE stays the backend id (it is a `--backend` argument);
      // only the shown text is prettified. Unknown ids keep their raw id.
      const name = ENGINE_LABELS[id] ?? id;
      if (c && !c.available) return `${name} (not on PATH)`;
      return c?.needsEngine ? `${name} (needs engine ${c.needsEngine})` : name;
    };
    this.backend.replaceChildren(...ids.map((id) => h("option", { value: id }, label(id))));
    this.onLimit.replaceChildren(h("option", { value: "" }, "stop"), ...ids.filter((id) => id !== "auto").map((id) => h("option", { value: id }, label(id))));
    this.backend.value = ids.includes(keep) ? keep : ids[0];
    this.onLimit.value = keepLimit;
    this.renderNote();
  }

  private renderNote() {
    const c = this.choices.find((x) => x.id === this.backend.value);
    const missing = c && !c.available ? ` · ${c.bin || "no agent CLI"} not found on PATH` : "";
    const old = c?.needsEngine ? ` · needs engine ${c.needsEngine} or newer: update it in Settings → Engine…` : "";
    const system = c?.systemDefault ? " · Omarchy default agent" : "";
    this.note.textContent = c ? `${c.note}${system}${missing}${old}` : "";
    this.note.classList.toggle("warn", this.backend.value === "cursor-agent" || !!(c && (!c.available || c.needsEngine)));
  }

  private remember(patch: Record<string, unknown>) {
    api.settingsSetWorkspace(patch).catch((e) => this.status(`Could not remember the engine: ${errText(e)}`));
  }

  /** Restore the engine choice remembered for the opened folder. */
  async loadWorkspace(root?: string) {
    try {
      const ws = await api.settingsWorkspace();
      // The folder's per-run token budget, for the run views (informational only).
      if (root) {
        const b = parseBudget(ws.tokenBudget);
        runs.setBudget(root, typeof b === "number" ? b : null);
        runs.setPreanswer(root, preanswerSetting(ws.preanswer));
      }
      if (ws.backend && [...this.backend.options].some((o) => o.value === ws.backend)) {
        this.backend.value = ws.backend;
        this.explicit = true;
      } else {
        // A folder with no remembered engine starts again from the desktop default.
        this.explicit = false;
        const system = this.choices.find((c) => c.systemDefault)?.id;
        if (system) this.backend.value = system;
      }
      this.onLimit.value = ws.onLimit ?? "";
      this.model.value = ws.model ?? "";
      if (ws.maxTicks) this.ticks.value = String(ws.maxTicks);
      this.renderNote();
    } catch (e) {
      this.status(`Settings: ${errText(e)}`);
    }
  }

  /** Start a driver run (opened folder unless `cwd`). The new run opens its own tab. */
  async start(cwd?: string): Promise<Run | undefined> {
    try {
      const run = await runs.start({
        backend: this.backend.value,
        maxTicks: Number(this.ticks.value) || 10,
        cwd,
        onLimit: this.onLimit.value || undefined,
        model: this.model.value.trim() || undefined,
      });
      this.status(`Agent run #${run.id} started in ${run.name} (${run.backend})`);
      return run;
    } catch (e) {
      this.status(`Agent: ${errText(e)}`);
    }
  }

  /**
   * The run dialog: the engine form (Engine / Ticks / On limit / Model) with Start, over
   * the window like the Engine panel. `plan` names what Start runs; with no plan the form
   * still opens (the engine also picks the vendor CLI of Open interactive) but Start is off.
   */
  openDialog(o: { plan: string; onStarted?: (run: Run | undefined) => void }) {
    this.dialog({
      kind: "plan",
      title: "Run plan",
      lines: [o.plan ? `Runs the HANDOFF plan ${o.plan}. Each tick may run /git-staging; it never runs /git-prod.` : "HANDOFF names no active plan: agent-kit run-plan would stop with \u201cno active plan\u201d. The engine below still picks the CLI of Open interactive."],
      startLabel: "Start run",
      startTitle: "agent-kit run-plan --events ndjson on the active plan; the run opens as a tab with its transcript and gates",
      cancelLabel: o.plan ? "Cancel" : "Close",
      blocked: () => (o.plan ? null : "no active plan"),
      onStart: async () => {
        // Start first, then tell the caller: inside `o.onStarted?.(…)` the argument is not
        // evaluated when there is no callback, so the run would never start.
        const run = await this.start();
        o.onStarted?.(run);
      },
    });
  }

  /**
   * The queue lightbox: the same run dialog and engine form for `agent-kit run-plan-all`
   * (Run queue, Relaunch with resolution), with only the fields run-plan-all honours:
   * Engine, Model and the resolution note (`--note`). No Ticks (one session) and no On
   * limit (agent_start refuses it for the queue). Start hands the form's values to
   * `onStart`, read when it is pressed.
   */
  openQueueDialog(q: QueueDialog) {
    const relaunch = q.kind === "relaunch";
    const extra: HTMLElement[] = [];
    let noteIn: HTMLTextAreaElement | null = null;
    const problemEl = h("div", { class: "hint warn run-problem" });
    if (q.note) {
      noteIn = h("textarea", {
        class: "run-queue-note",
        rows: relaunch ? "7" : "3",
        spellcheck: "false",
        "aria-label": "Resolution note",
        placeholder: relaunch ? "Your resolution note: what you did about each gate." : "Optional: context for the session (run-plan-all --note), never a gate answer.",
        title: "agent-kit run-plan-all --note: operator context after the command text, never a gate answer (a HITL_GATE: / HITL_REPLY: line is refused)",
      }) as HTMLTextAreaElement;
      noteIn.value = q.note.value;
      if (q.note.off) noteIn.disabled = true;
      extra.push(h("label", { class: "run-field" }, h("span", { class: "dim" }, relaunch ? "Resolution note (run-plan-all --note)" : "Note (run-plan-all --note, optional)"), noteIn));
      if (q.note.off) extra.push(h("div", { class: "hint" }, q.note.off));
    }
    extra.push(problemEl);
    const note = () => (noteIn && !noteIn.disabled ? noteIn.value : "");
    const blocked = () => (noteIn && !noteIn.disabled ? queueNoteProblem(noteIn.value, relaunch) : null);
    this.dialog({
      kind: q.kind,
      title: relaunch ? "Relaunch with resolution" : "Run queue",
      lines: q.lines,
      extra,
      noteIn,
      problemEl,
      startLabel: relaunch ? "Relaunch queue" : "Start queue",
      startTitle: "agent-kit run-plan-all with the engine and model below; every gate still waits for you",
      cancelLabel: "Cancel",
      blocked,
      onStart: () => {
        const n = note().trim();
        return q.onStart({ backend: this.backend.value, model: this.model.value.trim() || undefined, note: n || undefined });
      },
      onCancel: q.onCancel,
    });
  }

  /** The one run dialog both forms open (`#run-dialog`; a new one replaces the old). */
  private dialog(o: {
    kind: "plan" | "queue" | "relaunch";
    title: string;
    lines: string[];
    extra?: HTMLElement[];
    noteIn?: HTMLTextAreaElement | null;
    problemEl?: HTMLElement;
    startLabel: string;
    startTitle: string;
    cancelLabel: string;
    /** Why Start is off right now, or null. Re-read as the note changes. */
    blocked: () => string | null;
    onStart: () => unknown;
    onCancel?: () => void;
  }) {
    document.getElementById("run-dialog")?.remove();
    const queue = o.kind !== "plan";
    this.tickField.hidden = queue;
    this.limitField.hidden = queue;
    let done = false;
    const close = () => {
      done = true;
      overlay.remove();
      window.removeEventListener("keydown", onKey, true);
    };
    const cancel = () => {
      if (done) return;
      close();
      o.onCancel?.();
    };
    const go = () => {
      if (done || start.disabled) return;
      // Blur first: a model typed then Enter still fires its change (remembered per folder).
      (document.activeElement as HTMLElement | null)?.blur?.();
      close();
      void o.onStart();
    };
    const onKey = (ev: KeyboardEvent) => {
      // Removed from outside (a folder switch, another dialog): drop the listener too.
      if (!document.body.contains(overlay)) return window.removeEventListener("keydown", onKey, true);
      // The focused field's tag when it is inside the dialog (a key sent to the window or
      // the document has no tag: Enter then starts, Escape cancels).
      const target = ev.target as HTMLElement | null;
      const tag = typeof target?.tagName === "string" && overlay.contains(target) ? target.tagName : "";
      const act = dialogKey(ev, tag);
      if (!act) return;
      ev.preventDefault();
      ev.stopPropagation();
      act === "start" ? go() : cancel();
    };
    const start = h("button", { class: "primary", "data-act": "run-start", title: o.startTitle }, o.startLabel);
    start.addEventListener("click", go);
    const cancelBtn = h("button", { "data-act": "run-cancel" }, o.cancelLabel);
    cancelBtn.addEventListener("click", cancel);
    const check = () => {
      const why = o.blocked();
      start.disabled = !!why;
      if (o.problemEl) {
        o.problemEl.textContent = o.noteIn && why ? why : "";
        o.problemEl.hidden = !o.problemEl.textContent;
      }
    };
    o.noteIn?.addEventListener("input", check);
    check();
    const box = h(
      "div",
      { class: "engine-box run-box", role: "dialog", "aria-modal": "true", "aria-label": o.title },
      h("strong", {}, o.title),
      ...o.lines.map((l) => h("div", { class: "dim small run-line", title: l }, l)),
      this.el,
      this.note,
      ...(o.extra ?? []),
      h("div", { class: "engine-actions" }, start, cancelBtn, h("span", { class: "hint run-keys" }, o.noteIn && !o.noteIn.disabled ? NOTE_KEYS_HINT : KEYS_HINT)),
    );
    const overlay = h("div", { id: "run-dialog", "data-kind": o.kind }, box);
    // Cancel on a click on the backdrop only: a text selection dragged out of the Note ends
    // its click on the backdrop and must not discard the note.
    let downOnBackdrop = false;
    overlay.addEventListener("mousedown", (ev) => (downOnBackdrop = ev.target === overlay));
    overlay.addEventListener("click", (ev) => ev.target === overlay && downOnBackdrop && cancel());
    window.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    (start.disabled ? (o.noteIn && !o.noteIn.disabled ? o.noteIn : this.backend) : start).focus();
  }

  async startElsewhere() {
    const picked = await open({ directory: true, multiple: false, title: "Run the active plan of this folder" });
    if (typeof picked === "string") return this.start(picked);
  }
}

/** Answer controls for one gate (transcript, Inbox and Mission view). */
export function gateControls(gate: Gate, onError: (msg: string) => void): HTMLElement[] {
  const send = (reply: number | string, shown: string) => runs.reply(gate.runId, gate.askId, reply, shown).catch((e) => onError(errText(e)));
  const buttons = gate.labels.map((label, i) => {
    const b = h("button", { class: i === 0 ? "primary" : "" }, `${i + 1}. ${label}`);
    b.dataset.reply = String(i + 1);
    b.addEventListener("click", () => void send(i + 1, `${i + 1} | ${label}`));
    return b;
  });
  const free = h("input", { type: "text", placeholder: "Other answer (free text)" });
  const freeBtn = h("button", {}, "Send");
  const sendFree = () => {
    const v = free.value.trim();
    if (v) void send(v, v);
  };
  freeBtn.addEventListener("click", sendFree);
  free.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") sendFree();
  });
  return [
    h("div", { class: "gate-title" }, `Decision needed · ${gate.askId}`),
    h("div", { class: "gate-buttons" }, ...buttons),
    h("div", { class: "panel-row" }, free, freeBtn),
  ];
}
