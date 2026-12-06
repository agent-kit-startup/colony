// Workspace: the kit's static items under one rail item, alone in the rail's bottom group (ADR
// 2026-10-24 amends 2026-10-28 and 2026-11-19; Plans and Memory are rail items of their own,
// Health is a part of Activity). It opens on Overview, one line per section that follows.
// Its sections switch with an inner navigation at the head of the view, never in the tab
// strip. Each section is its own pinned view (src/main.ts WORKSPACE_SECTIONS), so Back /
// Forward, `view:<section>` and the palette reach it like any other view. Every rail group
// with several views switches this way (groupSection): Ship's Git | CI/CD too (amend
// 2026-11-11, point 3), so the tab strip holds no view tab (only a label naming the view).
import { h } from "./api";
import { icon, type IconKind } from "./icons";

export interface WorkspaceSection { id: string; label: string; icon: IconKind; tip: string }

export const SECTION_INFO: Record<string, WorkspaceSection> = {
  overview: { id: "overview", label: "Overview", icon: "overview", tip: "Overview: what the kit of this folder holds, one line per section" },
  decisions: { id: "decisions", label: "Decisions", icon: "review", tip: "Decisions: the ADRs of this folder, by Status and date" },
  agents: { id: "agents", label: "Agents", icon: "agents", tip: "Agents: the agent definitions of this folder" },
  skills: { id: "skills", label: "Skills", icon: "checklist", tip: "Skills: the skills of this folder" },
  rules: { id: "rules", label: "Rules", icon: "shield", tip: "Rules: the rules of this folder" },
  commands: { id: "commands", label: "Commands", icon: "commands", tip: "Commands: the slash commands of this folder" },
};

export function sectionInfo(id: string): WorkspaceSection {
  return SECTION_INFO[id] ?? { id, label: id, icon: "overview", tip: id };
}

/**
 * One member view of a rail group (`group`: its name): the inner navigation over `members`,
 * this member marked (only its 1px border colour changes), then `body`. `open` shows another
 * member.
 */
export function groupSection(group: string, members: WorkspaceSection[], id: string, body: HTMLElement, open: (id: string) => void): HTMLElement {
  const nav = h(
    "nav",
    { class: "ws-nav", role: "tablist", "aria-label": group },
    ...members.map((info) => {
      const on = info.id === id;
      const b = h("button", { class: `ws-nav-btn${on ? " active" : ""}`, role: "tab", "aria-selected": String(on), title: info.tip }, icon(info.icon, "tab-svg"), info.label);
      b.dataset.section = info.id;
      b.addEventListener("click", () => open(info.id));
      return b;
    }),
  );
  return h("div", { class: "ws-view" }, nav, h("div", { class: "ws-body" }, body));
}

/** One Workspace section's view: the inner navigation over `order`, then `body`. */
export function workspaceSection(id: string, order: string[], body: HTMLElement, open: (id: string) => void): HTMLElement {
  return groupSection("Workspace", order.map(sectionInfo), id, body, open);
}
