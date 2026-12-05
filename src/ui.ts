// Small DOM helpers shared by the cockpit views.
import { h } from "./api";
import { icon, type IconKind } from "./icons";

export function btn(label: string, onClick: () => void, attrs: Record<string, string> = {}): HTMLButtonElement {
  const b = h("button", attrs, label);
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

/** A button led by a kit SVG icon instead of a unicode glyph. With no text the button is
 *  icon-only, so `aria-label` carries its name (the SVG itself is aria-hidden). */
export function iconBtn(kind: IconKind, text: string, onClick: () => void, attrs: Record<string, string> = {}): HTMLButtonElement {
  const b = btn("", onClick, text ? attrs : { "aria-label": attrs.title ?? kind, ...attrs });
  b.classList.add("has-icon");
  b.replaceChildren(icon(kind, "btn-icon"), ...(text ? [h("span", {}, text)] : []));
  return b;
}

/** Show that `b` started `work`: disabled and aria-busy until it settles. A `label` replaces
 *  the button text with a spinner and that label; with none (icon buttons) the icon spins.
 *  It re-enables the button when done: a caller with its own disabled rule re-applies it after. */
export async function busy<T>(b: HTMLButtonElement, label: string, work: () => Promise<T>): Promise<T> {
  const kids = [...b.childNodes];
  b.disabled = true;
  b.classList.add("is-busy");
  b.setAttribute("aria-busy", "true");
  if (label) b.replaceChildren(h("span", { class: "busy-spin", "aria-hidden": "true" }), label);
  try {
    return await work();
  } finally {
    if (label) b.replaceChildren(...kids);
    b.classList.remove("is-busy");
    b.removeAttribute("aria-busy");
    b.disabled = false;
  }
}

export function chip(text: string, cls = ""): HTMLElement {
  return h("span", { class: `chip ${cls}` }, text);
}

/** Status pill tones: the dashboard's lifecycle-pill / now-status colors. */
export type Tone = "executing" | "running" | "awaiting" | "parked" | "backlog" | "incomplete" | "completed" | "failed" | "idle";

/**
 * Solid status pill (dashboard .lifecycle-pill / .now-status): filled semantic surface,
 * uppercase 11px, squared to --mc-radius-chrome, with a mark glyph as the non-color cue.
 */
export function pill(label: string, tone: Tone, mark: string | HTMLElement = ""): HTMLElement {
  const m = typeof mark === "string" ? (mark ? h("span", { class: "pill-mark", "aria-hidden": "true" }, mark) : null) : mark;
  return h("span", { class: `pill pill-${tone}` }, ...(m ? [m] : []), label);
}

/** Lifecycle labels and marks of the dashboard's lifecycleMeta() (parked: U+23F8 instead of the
 *  dashboard's U+20E0, a combining mark with no base glyph). */
const LIFECYCLE: Record<string, [string, Tone, string]> = {
  executing: ["Executing", "executing", "\u25B6"],
  awaiting_user: ["Awaiting", "awaiting", "\u23EF"],
  parked: ["Parked", "parked", "\u23F8"],
  backlog: ["Backlog", "backlog", "\u23F9"],
  incomplete: ["Incomplete", "incomplete", "\u26A0"],
  completed: ["Completed", "completed", "\u2713"],
};

export function lifecycleChip(lc: string): HTMLElement {
  const [label, tone, mark] = LIFECYCLE[lc] ?? [lc.replace(/_/g, " ") || "unknown", "idle" as Tone, "\u25CB"];
  const el = pill(label, tone, mark);
  el.dataset.lifecycle = lc;
  return el;
}

/** Continuous progress bar (dashboard .plan-progress-bar), for very long to-do lists. */
export function bar(done: number, total: number): HTMLElement {
  const pct = total > 0 ? Math.round((100 * done) / total) : 0;
  const fill = h("span", { class: "bar-fill" });
  fill.style.width = `${pct}%`;
  return h("span", { class: "bar", title: `${done} of ${total} (${pct}%)` }, fill);
}

/**
 * Per-to-do segmented progress (dashboard .now-stepbar): one segment per to-do, done
 * green, the current one blue (shimmer while live), the rest on --border. Over 40 to-dos
 * it falls back to the continuous bar.
 */
export function stepbar(done: number, total: number, current: boolean, label = true, unit = ""): HTMLElement {
  const d = Math.min(Math.max(done, 0), total);
  const cur = current && d < total;
  const rest = Math.max(0, total - d - (cur ? 1 : 0));
  const aria = `${d} of ${total} ${unit || "to-dos"}${unit.endsWith("done") ? "" : " complete"}${cur ? ", 1 in progress" : ""}`;
  const track =
    total > 40
      ? bar(d, total)
      : h(
          "div",
          { class: "now-stepbar", role: "img", "aria-label": aria, title: aria },
          ...Array.from({ length: d }, () => h("span", { class: "now-stepbar-seg now-stepbar-seg-done" })),
          ...(cur ? [h("span", { class: "now-stepbar-seg now-stepbar-seg-current" })] : []),
          ...Array.from({ length: rest }, () => h("span", { class: "now-stepbar-seg" })),
        );
  // `unit` names what is counted (to-dos, plans) so two bars never read as one count.
  return h("div", { class: "now-stepbar-row" }, track, ...(label ? [h("span", { class: "now-stepbar-label" }, `${d} of ${total}${unit ? ` ${unit}` : ""}`)] : []));
}

export interface Step {
  /** "Previous", "Current", "Next" (or "Final step", "Next up"). */
  label: string;
  /** A to-do (id in monospace, then its text) or a plain line. */
  todo?: { id: string; content: string } | null;
  text?: string;
  /** Marker glyph and state. */
  mark: string;
  state: "done" | "current" | "pending" | "empty";
  cls?: string;
}

/** Connected previous -> current -> next blocks (dashboard .now-stepper). */
export function stepper(steps: Step[], aria = "Work progression: previous, current, next"): HTMLElement {
  return h(
    "ol",
    { class: "now-stepper", "aria-label": aria },
    ...steps.map((s) =>
      h(
        "li",
        { class: `now-step ${s.cls ?? ""} now-step-${s.state === "done" ? "done" : s.state === "empty" ? "empty" : s.state}`.trim() },
        h("span", { class: "now-step-marker", "aria-hidden": "true" }, s.mark),
        h(
          "div",
          { class: "now-step-body" },
          h("span", { class: "now-step-label" }, s.label),
          h("div", { class: "now-step-text", title: s.todo ? `${s.todo.id} \u2014 ${s.todo.content}` : (s.text ?? "") }, ...(s.todo ? [h("span", { class: "now-todo-id" }, s.todo.id), s.todo.content ? ` \u2014 ${s.todo.content}` : ""] : [s.text ?? "\u2014"])),
        ),
      ),
    ),
  );
}

export interface Meta {
  icon: IconKind;
  text: string;
  title?: string;
  /** Monospace value (paths, ids, times). */
  mono?: boolean;
  /** Make the item a button (e.g. the engine opens the run dialog). */
  onClick?: () => void;
}

/** Quiet metadata strip with icons (dashboard .now-meta). */
export function metaRow(items: (Meta | null | false | undefined)[], cls = ""): HTMLElement {
  return h(
    "div",
    { class: `now-meta ${cls}`.trim(), role: "group" },
    ...items
      .filter((m): m is Meta => !!m && !!m.text)
      .map((m) => {
        const parts = [icon(m.icon, "now-meta-icon"), h("span", { class: `now-meta-value${m.mono ? " mono" : ""}` }, m.text)];
        if (!m.onClick) return h("span", { class: "now-meta-item", title: m.title ?? m.text }, ...parts);
        const b = btn("", m.onClick, { class: "now-meta-item now-meta-btn", title: m.title ?? m.text });
        b.replaceChildren(...parts);
        return b;
      }),
  );
}

/** Card titles that get a header icon without the caller naming one. */
const CARD_ICONS: Record<string, IconKind> = {
  "Current mission": "current-mission",
  "Needs you": "inbox",
  "Agent runs": "monitor",
  "Crew Monitor": "monitor",
  Health: "health",
  Chats: "commands",
  Queue: "queue",
  "Queue status (HANDOFF)": "queue",
  "Flight Log": "field-report",
  Activity: "activity",
  Repository: "git",
  "Working tree": "git",
  "Production promotion": "shield",
  "Live gates": "inbox",
  Attention: "checklist",
  "Gate exits": "field-report",
  "Gate-exit tickets": "field-report",
  "Open triages": "checklist",
  "Ticks in this window": "activity",
  "Tick logs (.cursor/loop-logs)": "terminals",
};

export interface CardHead {
  title: string;
  icon?: IconKind;
  /** Right-aligned header content (status pills, counts, links). */
  aside?: (Node | string)[];
}

/** Card header: icon + title-case label on the left, an optional aside on the right. */
export function cardHeader(head: CardHead): HTMLElement {
  const kind = head.icon ?? CARD_ICONS[head.title];
  return h(
    "div",
    { class: "card-header" },
    // The title text in its own box: it ellipsizes in a narrow card instead of painting
    // under the aside (Open HANDOFF, the state pill).
    h("span", { class: "card-title" }, ...(kind ? [icon(kind)] : []), h("span", { class: "card-title-text" }, head.title)),
    ...(head.aside?.length ? [h("span", { class: "card-aside" }, ...head.aside)] : []),
  );
}

/** A card: a string title (icon looked up by title), a header spec, or a custom node. */
export function card(title: string | CardHead | Node, ...children: (Node | string)[]): HTMLElement {
  const head = typeof title === "string" ? cardHeader({ title }) : title instanceof Node ? h("div", { class: "card-header" }, h("span", { class: "card-title" }, title)) : cardHeader(title);
  return h("section", { class: "card" }, head, ...children);
}

export function empty(text: string): HTMLElement {
  return h("div", { class: "empty dim" }, text);
}

export interface EmptyCta {
  /** Kit SVG icon over the headline (the dashboard's empty-state-icon). */
  icon?: IconKind;
  headline: string;
  support?: string;
  /** Actions, the first one leading; each runs something real (no copy-only labels). */
  actions?: { label: string; onClick: () => void; title?: string; act?: string }[];
  compact?: boolean;
}

/**
 * Empty state with a next step, the kit's pattern (dashboard.html renderEmptyStateCta,
 * .empty-state-cta): icon, headline, one line of support and the action buttons. Colony
 * runs its actions instead of copying, so the labels name what happens.
 */
export function emptyCta(o: EmptyCta): HTMLElement {
  const acts = o.actions ?? [];
  return h(
    "div",
    { class: `empty-state-cta${o.compact ? " compact" : ""}${acts.length ? " has-cta" : ""}` },
    ...(o.icon ? [h("div", { class: "empty-state-icon" }, icon(o.icon))] : []),
    h("div", { class: "empty-state-headline" }, o.headline),
    ...(o.support ? [h("p", { class: "empty-state-support" }, o.support)] : []),
    ...(acts.length
      ? [
          h(
            "div",
            { class: "empty-state-actions" },
            ...acts.map((a) => btn(`→ ${a.label}`, a.onClick, { class: "empty-state-btn", ...(a.title ? { title: a.title } : {}), ...(a.act ? { "data-act": a.act } : {}) })),
          ),
        ]
      : []),
  );
}

/** Check status chip (the Health card's ✓ / ✕ chips): one look for every check list. */
export type CheckTone = "ok" | "todo" | "manual" | "fail";
const CHECK_CHIP: Record<CheckTone, [string, string]> = { ok: ["✓", "chip-done"], todo: ["○", "chip-gate"], manual: ["✎", "chip-parked"], fail: ["✕", "chip-failed"] };
export function checkChip(label: string, tone: CheckTone, title = ""): HTMLElement {
  const [mark, cls] = CHECK_CHIP[tone];
  const el = chip(`${mark} ${label}`, cls);
  if (title) el.title = title;
  el.dataset.tone = tone;
  return el;
}

/** A byte count as B, KB (one decimal under 10 KB) or MB. */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function ago(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 0) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/**
 * Keep a view's scroll position across a full re-render: the view's own, and that of every
 * panel marked `data-keep-scroll="<key>"` (the one-fold Mission cards scroll inside).
 */
export function rerender(scroller: HTMLElement, render: () => void) {
  const top = scroller.scrollTop;
  const inner = new Map<string, number>();
  for (const el of scroller.querySelectorAll<HTMLElement>("[data-keep-scroll]")) if (el.scrollTop) inner.set(el.dataset.keepScroll!, el.scrollTop);
  render();
  scroller.scrollTop = top;
  for (const el of scroller.querySelectorAll<HTMLElement>("[data-keep-scroll]")) {
    const t = inner.get(el.dataset.keepScroll!);
    if (t) el.scrollTop = t;
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
