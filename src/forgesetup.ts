// First-run forge choice (src-tauri/src/forge/setup.rs; ADR 2026-12-05
// colony-forge-provider-layer, p3). When the folder's .cursor/agent-kit.config.json has no
// git.provider, the Pull requests card offers GitHub (gh) or GitLab (glab, self-hosted
// included) above the list, preselected from what the backend's one resolver picks from the
// origin remote. The choice is saved only as git.provider, through kitconfig's write; the
// GitLab host field is not saved: it feeds the login check and the shown login command, and
// glab still resolves the host from the remote for every real call. The login check reads the
// CLI's exit code only (the backend sends its output to /dev/null), and Colony never runs the
// login itself: it shows the command, built and validated by the backend. Everything renders as
// text (h() children), never as markup. The list below keeps loading as before.
import { invoke } from "@tauri-apps/api/core";
import { errText, h } from "./api";
import { btn, copyText } from "./ui";

export type ForgeChoice = "github" | "gitlab";

export interface ForgeSetup {
  /** The kit config exists, parses and has no git.provider. */
  needed: boolean;
  /** What the resolver picks from the origin remote (github or gitlab). */
  suggested: string;
  /** The origin host (prefills the GitLab host field). */
  host?: string | null;
  /** The resolver's hint (no origin remote). */
  hint?: string | null;
  /** The file kitconfig writes is the one the resolver reads (the repository top's). */
  canSave: boolean;
}

export interface AuthCheck {
  provider: string;
  installed: boolean;
  authenticated: boolean;
  /** The exact login command (built from the validated host). */
  login: string;
  install: string;
  host?: string | null;
  /** The typed host differs from the origin remote's. */
  hostHint?: string | null;
  /** The CLI could not be started (never its output). */
  error?: string | null;
}

export const forgeSetupApi = {
  setup: () => invoke<ForgeSetup>("forge_setup"),
  auth: (provider: ForgeChoice, host: string | null) => invoke<AuthCheck>("forge_auth_check", { provider, host }),
  /** git.provider in .cursor/agent-kit.config.json, through kitconfig (src-tauri/src/kitconfig.rs). */
  save: (provider: ForgeChoice) => invoke<unknown>("kit_config_set_provider", { provider }),
};

const LABEL: Record<ForgeChoice, string> = { github: "GitHub", gitlab: "GitLab" };
const CLI: Record<ForgeChoice, string> = { github: "gh", gitlab: "glab" };

/** The first-run decision: only when the kit config lacks git.provider. */
export function showForgeSetup(s: ForgeSetup | null | undefined): s is ForgeSetup {
  return !!s && s.needed === true;
}

/** The preselected option: the resolver's pick from the origin remote. */
export function choiceOf(s: ForgeSetup): ForgeChoice {
  return s.suggested === "gitlab" ? "gitlab" : "github";
}

/** The login check as one line, and the command to copy when one is owed. */
export function authLine(c: AuthCheck): { ok: boolean; text: string; command: string | null } {
  const cli = c.provider === "gitlab" ? "glab" : "gh";
  const where = c.host ? ` on ${c.host}` : "";
  if (c.error) return { ok: false, text: `${c.error}. Then log in with:`, command: c.login };
  if (!c.installed) return { ok: false, text: `${cli} is not installed. ${c.install}, then log in with:`, command: c.login };
  if (!c.authenticated) return { ok: false, text: `${cli} is not logged in${where}. Run this in a terminal (Colony never runs the login or stores a token):`, command: c.login };
  return { ok: true, text: `${cli} is logged in${where}.`, command: null };
}

export interface ForgeSetupHost {
  status: (msg: string) => void;
  /** git.provider was written: reload the card (after a load in flight, if any). */
  saved: () => void;
}

/** The first-run block of the Pull requests card. */
export class ForgeSetupBlock {
  readonly el = h("div", { class: "forge-setup", hidden: "", "data-forge-setup": "" });
  private setup: ForgeSetup | null = null;
  private choice: ForgeChoice = "github";
  private hostInput = h("input", { type: "text", class: "forge-setup-host-input", "aria-label": "GitLab host", placeholder: "gitlab.example.com", spellcheck: "false", autocomplete: "off", maxlength: "260", "data-field": "forge-host" });
  private hostRow = h("label", { class: "forge-setup-host" }, h("span", { class: "dim" }, "GitLab host"), this.hostInput);
  private hostHintEl = h("div", { class: "hint small", hidden: "", "data-forge-host-hint": "" });
  private statusEl = h("div", { class: "forge-setup-status small", "data-forge-auth": "" });
  private choicesEl = h("div", { class: "forge-setup-choices", role: "group", "aria-label": "Forge" });
  private saveBtn: HTMLButtonElement;
  /** Drops a login answer that a newer check replaced. */
  private seq = 0;

  constructor(private host: ForgeSetupHost) {
    this.hostInput.addEventListener("change", () => void this.check());
    this.saveBtn = btn("Save as git.provider", () => void this.save(), { class: "primary", "data-act": "forge-setup-save" });
  }

  /** Show or hide the block for this state; an unchanged state keeps the typed host. */
  update(s: ForgeSetup | null) {
    if (!showForgeSetup(s)) {
      this.setup = null;
      this.el.hidden = true;
      this.el.replaceChildren();
      return;
    }
    const prev = this.setup;
    if (prev && prev.suggested === s.suggested && prev.host === s.host && prev.canSave === s.canSave) return;
    this.setup = s;
    this.choice = choiceOf(s);
    this.hostInput.value = s.host ?? "";
    this.render();
    void this.check();
  }

  private origin(s: ForgeSetup): string {
    if (s.suggested === "gitlab") return s.host ? `GitLab on ${s.host}` : "GitLab";
    return s.host ? `GitHub (${s.host})` : "GitHub";
  }

  private render() {
    const s = this.setup;
    if (!s) return;
    const option = (id: ForgeChoice, sub: string) => {
      const b = h("button", { type: "button", class: "forge-choice", "data-choice": id, "aria-pressed": String(this.choice === id) }, h("span", { class: "forge-choice-name" }, LABEL[id]), h("span", { class: "dim small" }, sub));
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (this.choice === id) return;
        this.choice = id;
        this.render();
        void this.check();
      });
      return b;
    };
    this.choicesEl.replaceChildren(option("github", "gh"), option("gitlab", "glab, self-hosted included"));
    this.hostRow.hidden = this.choice !== "gitlab";
    if (this.choice !== "gitlab") this.hostHintEl.hidden = true;
    this.saveBtn.disabled = !s.canSave;
    this.saveBtn.textContent = `Save ${LABEL[this.choice]} as git.provider`;
    this.saveBtn.title = s.canSave ? `Writes "provider": "${this.choice}" under git in .cursor/agent-kit.config.json` : "Open the repository's top folder to save: Colony reads git.provider from the kit config there";
    const recheck = btn("Check again", () => void this.check(), { class: "link", "data-act": "forge-setup-check" });
    this.el.replaceChildren(
      h("div", { class: "forge-setup-title" }, "Choose this folder's forge"),
      h("div", { class: "small" }, `.cursor/agent-kit.config.json has no git.provider. From the origin remote Colony picks ${this.origin(s)}${s.hint ? ` (${s.hint})` : ""}. Colony uses your own ${CLI.github} or ${CLI.gitlab} and never stores a token.`),
      this.choicesEl,
      this.hostRow,
      this.hostHintEl,
      this.statusEl,
      h("div", { class: "actions" }, this.saveBtn, recheck),
    );
    this.el.hidden = false;
  }

  /** The chosen CLI's login, by exit code (the backend validates the host). */
  async check() {
    if (!this.setup) return;
    const n = ++this.seq;
    const choice = this.choice;
    const host = choice === "gitlab" ? this.hostInput.value.trim() || null : null;
    this.statusEl.className = "forge-setup-status small dim";
    this.statusEl.replaceChildren(`Checking ${CLI[choice]} auth status…`);
    let c: AuthCheck;
    try {
      c = await forgeSetupApi.auth(choice, host);
    } catch (e) {
      if (n !== this.seq) return;
      this.hostHintEl.hidden = true;
      this.statusEl.className = "forge-setup-status small hint warn";
      this.statusEl.replaceChildren(errText(e));
      return;
    }
    if (n !== this.seq) return;
    this.hostHintEl.hidden = !c.hostHint;
    this.hostHintEl.textContent = c.hostHint ? `${c.hostHint}.` : "";
    const line = authLine(c);
    this.statusEl.className = `forge-setup-status small${line.ok ? "" : " hint warn"}`;
    const kids: (Node | string)[] = [h("span", {}, line.text)];
    if (line.command) {
      const cmd = line.command;
      kids.push(h("span", { class: "forge-login-row" }, h("code", { class: "forge-login", "data-forge-login": "" }, cmd), btn("Copy", () => void copyText(cmd).then((ok) => this.host.status(ok ? `Copied: ${cmd}` : "Could not copy the command")), { class: "link", "data-act": "forge-login-copy" })));
    }
    this.statusEl.replaceChildren(...kids);
  }

  private async save() {
    const choice = this.choice;
    this.saveBtn.disabled = true;
    try {
      await forgeSetupApi.save(choice);
      this.host.status(`git.provider set to ${choice} in .cursor/agent-kit.config.json`);
      // Gone at once, whatever the card is loading; the reload confirms it.
      this.update(null);
      this.host.saved();
    } catch (e) {
      this.saveBtn.disabled = !this.setup?.canSave;
      this.host.status(errText(e));
    }
  }
}
