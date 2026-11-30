// What this window tells the omarchy-shell bar panel (src-tauri/src/omarchy_shell.rs
// `shell_status_set`, status file v2), and what the panel may ask of it. Pure: no DOM, no
// invoke, so scripts/shellstatus.test.mjs runs it under node.
//
// The panel shows per window: the mission (HANDOFF plan, progress n/m, next to-do), the open
// gates, and the live launches (agent runs, queue runs, and agent chats, which are the
// interactive agent terminal tabs; saved chat sessions are not tabs and are not listed). The
// panel's commands only open something here: Run plan the Run plan dialog, Run queue the
// queue lightbox. Nothing starts until Start is pressed in that dialog.

/** A launch as ./launches.ts lists it (only the fields the bar needs). */
export interface LaunchLike {
  tabId: string;
  kind: "driver" | "interactive" | "queue";
  label: string;
  state: "starting" | "running" | "gate" | "ended";
}

/** A plan as ./snapshot.ts lists it (only the fields the bar needs). */
export interface PlanLike {
  id: string;
  file: string;
  progress: { completed: number; total: number };
  currentTodo: { id: string; content: string } | null;
  nextTodo: { id: string; content: string } | null;
}

export interface ShellMission {
  plan: string;
  done: number;
  total: number;
  next: string | null;
}

export interface ShellLaunch {
  tab: string;
  kind: "run" | "queue" | "chat";
  label: string;
  state: "starting" | "running" | "gate";
}

export interface ShellStatus {
  folder: string | null;
  gates: number;
  runs: number;
  mission: ShellMission | null;
  launches: ShellLaunch[];
}

/** Rust caps these again; capping here keeps the status file small. */
const MAX_LAUNCHES = 12;
const MAX_LABEL = 80;
const MAX_NEXT = 160;

const KIND: Record<LaunchLike["kind"], ShellLaunch["kind"]> = { driver: "run", queue: "queue", interactive: "chat" };

function cap(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The mission of the HANDOFF plan, or null when there is none (or the snapshot has not
 *  listed it yet). The next to-do is the one in progress, else the next pending one. */
export function missionOf(activePlanFile: string, plans: PlanLike[]): ShellMission | null {
  if (!activePlanFile) return null;
  const p = plans.find((x) => x.file === activePlanFile);
  const plan = cap(p?.id || activePlanFile.replace(/\.plan\.md$/, ""), MAX_LABEL);
  if (!plan) return null;
  const total = Math.max(0, Math.floor(p?.progress.total ?? 0));
  const done = Math.min(total, Math.max(0, Math.floor(p?.progress.completed ?? 0)));
  const todo = p?.currentTodo ?? p?.nextTodo ?? null;
  const next = todo ? cap(todo.content || todo.id, MAX_NEXT) || null : null;
  return { plan, done, total, next };
}

/** The live launches (not ended), as the bar lists them: kind run, queue or chat. */
export function launchesOf(list: LaunchLike[]): ShellLaunch[] {
  return list
    .filter((l): l is LaunchLike & { state: ShellLaunch["state"] } => l.state !== "ended" && /^(run|term):\d{1,9}$/.test(l.tabId))
    .slice(0, MAX_LAUNCHES)
    .map((l) => ({ tab: l.tabId, kind: KIND[l.kind], label: cap(l.label, MAX_LABEL), state: l.state }));
}

export function shellStatus(o: { folder: string | null; gates: number; launches: LaunchLike[]; activePlanFile: string; plans: PlanLike[] }): ShellStatus {
  const live = o.launches.filter((l) => l.state !== "ended");
  return {
    folder: o.folder,
    gates: o.gates,
    runs: live.length,
    mission: o.folder ? missionOf(o.activePlanFile, o.plans) : null,
    launches: launchesOf(live),
  };
}

/** What a view the bar (or a `colony --<view>` launch) asks for does here. `run-plan` and
 *  `run-queue` are the Run plan and Run queue actions, which open their dialog and start
 *  nothing; the rest are handled by the window as before. */
export type BarViewAction = { action: "run-plan" | "run-queue" } | { view: "inbox" | "open-folder" | "play" } | null;

export function barViewAction(view: string): BarViewAction {
  if (view === "run-plan" || view === "run-queue") return { action: view };
  if (view === "inbox" || view === "open-folder" || view === "play") return { view };
  return null;
}

/** A tab id the bar may ask this window to show. */
export function isBarTab(tab: string): boolean {
  return /^(run|term):\d{1,9}$/.test(tab);
}
