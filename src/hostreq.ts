// Host requests (src-tauri/src/hostreq.rs): an agent inside Colony files
// `"$COLONY_HOST_CLI" request merge-pr|rerun-checks|push-branch|open-pr|update-branch|close-pr|rebase-branch ...`;
// each request is an approval card here (Git tab, Requests). Colony runs the action with the
// operator's own git / gh login only after Approve is clicked; a production base or branch
// needs a typed yes. A card about a PR is checked against the forge again at Approve: if the PR
// merged, closed, moved or now conflicts, nothing runs and the card expires with the reason.
// Deny takes an optional reason that goes back to the agent.
import { Channel, invoke } from "@tauri-apps/api/core";
import { errText, h } from "./api";
import "./hostreq.css";
import { forgeTip, forkLabel, isGitLab } from "./prlist";
import { ago, btn, busy, card, chip, empty } from "./ui";

export interface HostRequest {
  id: string;
  kind: "merge-pr" | "rerun-checks" | "push-branch" | "open-pr" | "stage-resolved" | "update-branch" | "close-pr" | "rebase-branch";
  args: Record<string, unknown>;
  summary: string;
  reason: string;
  cwd: string;
  pid: number;
  createdAt: string;
  /** `agent`: filed with `colony request` (a CLI waits); `colony`: started in Colony. */
  origin: "agent" | "colony";
  running: boolean;
}
type HostEvent = { kind: "requests"; items: HostRequest[]; spool: string | null };
/** `expired`: the PR changed since the card (merged, closed, moved, conflicts); nothing ran. */
export interface Decision { outcome: "succeeded" | "failed" | "denied" | "expired"; output: string }
type J = Record<string, unknown>;
interface RequestContext {
  /** Why a typed yes is needed (production base or branch), else null. */
  production: string | null;
  /** Why Colony will not run it at all, else null. */
  refused: string | null;
  error?: string;
  /** PR cards: why Approve will expire the card instead of running it (the PR changed). */
  stale?: string;
  /** merge-pr: the method the host rule fixed (`merge` or `squash`). */
  method?: string;
  pr?: J;
  checks?: string;
  run?: J;
  branch?: string;
  upstream?: string | null;
  log?: string;
  /** stage-resolved: the repository path and the blob id the card pins. */
  path?: string;
  blob?: string;
  /** open-pr: what Colony will open (branches, title and body are Colony's own). */
  prPlan?: { shape: string; base: string; head: string; pushSha: string | null; title: string; body: string; log: string };
}

export const hostApi = {
  subscribe: (onEvent: Channel<HostEvent>) => invoke<void>("host_requests_subscribe", { onEvent }),
  context: (id: string) => invoke<RequestContext>("host_request_context", { id }),
  diff: (id: string) => invoke<string>("host_request_diff", { id }),
  open: (id: string) => invoke<void>("host_request_open", { id }),
  approve: (id: string, typedConfirm?: string) => invoke<Decision>("host_request_approve", { id, typedConfirm: typedConfirm ?? null }),
  deny: (id: string, reason?: string) => invoke<void>("host_request_deny", { id, reason: reason || null }),
  local: (kind: HostRequest["kind"], args: J) => invoke<string>("host_request_local", { kind, args }),
};

/** The pending requests of this Colony instance (one spool per window). */
class HostRequestStore {
  items: HostRequest[] = [];
  spool: string | null = null;
  private subs = new Set<(fresh: HostRequest[]) => void>();

  start() {
    const ch = new Channel<HostEvent>();
    ch.onmessage = (ev) => {
      const known = new Set(this.items.map((i) => i.id));
      this.items = ev.items;
      this.spool = ev.spool;
      const fresh = ev.items.filter((i) => !known.has(i.id));
      for (const f of this.subs) f(fresh);
    };
    return hostApi.subscribe(ch);
  }

  on(cb: (fresh: HostRequest[]) => void) {
    this.subs.add(cb);
  }

  get count() {
    return this.items.length;
  }
}
export const hostRequests = new HostRequestStore();

function diffLines(text: string): HTMLElement[] {
  return text.split("\n").map((line) => {
    const cls = line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : "";
    return h("div", { class: cls }, line);
  });
}

const s = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));

/** One approval card. Kept across re-renders so a typed yes or deny reason survives. */
class RequestCard {
  readonly el = h("div", { class: "gate hostreq-card" });
  private ctxEl = h("div", { class: "hostreq-ctx dim" }, "Loading context…");
  private yes = h("input", { type: "text", placeholder: "type yes", class: "yes" });
  private yesRow = h("div", { class: "prod-confirm", hidden: "" });
  private openBtn: HTMLButtonElement | null = null;
  private why = h("input", { type: "text", placeholder: "Reason for the agent (optional)", class: "deny-reason" });
  private approveBtn: HTMLButtonElement;
  private denyBtn: HTMLButtonElement;
  private runningChip = chip("running", "chip-running");
  private out = h("pre", { class: "git-out hostreq-out", hidden: "" });
  private ctx: RequestContext | null = null;
  private busy = false;

  constructor(
    private r: HostRequest,
    private done: (r: HostRequest, d: Decision) => void,
    private status: (msg: string) => void,
  ) {
    this.approveBtn = btn("Approve", () => void this.approve(), { class: "primary", "data-act": "approve" });
    this.denyBtn = btn("Deny", () => void this.deny(), { "data-act": "deny" });
    this.approveBtn.disabled = true;
    // rebase-branch asks for the typed yes because it rewrites a branch, not for production.
    this.yesRow.append(h("span", {}, r.kind === "rebase-branch" ? "Rewrites history: " : "Production: "), this.yes);
    const args = Object.entries(r.args)
      .map(([k, v]) => `${k}=${s(v)}`)
      .join(" ");
    const extra: HTMLElement[] = [];
    if (r.kind === "merge-pr" || r.kind === "update-branch" || r.kind === "close-pr" || r.kind === "rebase-branch" || (r.kind === "rerun-checks" && r.args.pr)) {
      extra.push(btn("View diff", () => void this.diff(), { class: "link", "data-act": "diff" }));
      this.openBtn = btn("Open PR", () => void hostApi.open(r.id).catch((e) => this.status(errText(e))), { class: "link", "data-act": "open", title: "gh pr view --web" });
      extra.push(this.openBtn);
    } else if (r.kind === "push-branch" || r.kind === "open-pr" || r.kind === "stage-resolved") {
      extra.push(btn("View diff", () => void this.diff(), { class: "link", "data-act": "diff" }));
    }
    this.el.dataset.id = r.id;
    this.el.dataset.kind = r.kind;
    this.el.append(
      h(
        "div",
        { class: "panel-row inbox-meta" },
        chip(r.kind, "chip-gate"),
        h("strong", { class: "grow ellipsis", title: r.summary }, r.summary),
        this.runningChip,
        h("span", { class: "dim small", title: r.createdAt }, ago(r.createdAt)),
      ),
      h("div", { class: "hostreq-meta mono small" }, `${r.origin === "agent" ? `agent pid ${r.pid}` : "started in Colony"} · nonce ${r.id.slice(0, 12)} · ${args}`),
      h("div", { class: "hostreq-meta mono small ellipsis", title: r.cwd }, r.cwd),
      ...(r.reason ? [h("div", { class: "hostreq-reason" }, r.reason)] : []),
      this.ctxEl,
      this.yesRow,
      h("div", { class: "actions" }, this.approveBtn, this.denyBtn, this.why, ...extra),
      this.out,
    );
    this.update(r);
    void this.load();
  }

  update(r: HostRequest) {
    this.r = r;
    this.runningChip.hidden = !r.running;
    this.el.classList.toggle("running", r.running);
    this.sync();
  }

  private sync() {
    // A stale card can always be expired (nothing runs), even when it would be refused.
    const refused = !!this.ctx?.refused && !this.ctx?.stale;
    this.approveBtn.disabled = this.busy || this.r.running || !this.ctx || refused;
    this.denyBtn.disabled = this.busy || this.r.running;
  }

  private async load() {
    try {
      this.ctx = await hostApi.context(this.r.id);
    } catch (e) {
      // Gone already (answered or withdrawn): the store removes the card.
      this.ctxEl.textContent = errText(e);
      return;
    }
    const c = this.ctx;
    const rows: (Node | string)[] = [];
    if (c.error) rows.push(h("div", { class: "hint warn" }, c.error));
    const pr = c.pr;
    if (pr && !pr.error) {
      const fk = forkLabel(pr);
      if (this.openBtn && isGitLab(pr)) this.openBtn.title = forgeTip("gitlab", "web");
      rows.push(
        h("div", { class: "row" }, h("strong", { class: "grow ellipsis", title: s(pr.title) }, `#${s(pr.number)} ${s(pr.title)}`), ...(pr.isDraft ? [chip("draft")] : [])),
        h(
          "div",
          { class: "row" },
          h("span", { class: "mono" }, `${s(pr.baseRefName)} ← ${fk.prefix}${s(pr.headRefName)}`),
          ...(fk.fork ? [chip(fk.chip, "chip-failed")] : []),
          ...((pr.author as J | undefined)?.login ? [h("span", { class: "dim" }, `by ${s((pr.author as J).login)}`)] : []),
          chip(`mergeable: ${s(pr.mergeable).toLowerCase() || "?"}`, pr.mergeable === "MERGEABLE" ? "chip-done" : pr.mergeable === "CONFLICTING" ? "chip-failed" : ""),
          ...(pr.mergeStateStatus ? [chip(s(pr.mergeStateStatus).toLowerCase())] : []),
          ...(pr.reviewDecision ? [chip(s(pr.reviewDecision).toLowerCase().replace(/_/g, " "))] : []),
        ),
      );
    } else if (pr?.error) rows.push(h("div", { class: "hint warn" }, s(pr.error)));
    if (c.method) rows.push(h("div", { class: "row small" }, h("span", {}, "Method: "), chip(c.method === "merge" ? "merge commit" : c.method), h("span", { class: "dim" }, "fixed by the host rule")));
    if (c.checks) rows.push(h("pre", { class: "hostreq-checks" }, c.checks));
    const run = c.run;
    if (run && !run.error) rows.push(h("div", { class: "row" }, chip(s(run.conclusion || run.status), run.conclusion === "failure" ? "chip-failed" : ""), h("span", { class: "grow ellipsis" }, `${s(run.workflowName)} · ${s(run.displayTitle)} · ${s(run.headBranch)}`)));
    else if (run?.error) rows.push(h("div", { class: "hint warn" }, s(run.error)));
    if (this.r.kind === "push-branch") {
      rows.push(h("div", { class: "row mono" }, `${s(c.branch)} → ${c.upstream ?? "origin (new upstream)"}`));
      if (c.log) rows.push(h("pre", { class: "hostreq-checks" }, c.log.trim() || "(nothing to push)"));
    }
    if (this.r.kind === "stage-resolved") {
      rows.push(h("div", { class: "row mono" }, `git add -- ${s(c.path)}`));
      if (c.blob) rows.push(h("div", { class: "row mono small dim" }, `blob ${c.blob.slice(0, 12)}: a file edited after this card is refused`));
    }
    const plan = c.prPlan;
    if (this.r.kind === "open-pr" && plan) {
      rows.push(
        h("div", { class: "row" }, h("strong", { class: "grow ellipsis", title: plan.title }, plan.title)),
        h("div", { class: "row mono" }, `${plan.base} ← ${plan.head}`),
        ...(plan.pushSha ? [h("div", { class: "row mono small" }, `push ${plan.pushSha.slice(0, 12)} (the default branch's tip) → new branch ${plan.head}, never forced`)] : []),
        h("pre", { class: "hostreq-checks" }, plan.log || "(no commits)"),
      );
    }
    if (c.stale) rows.push(h("div", { class: "hint warn" }, `Expired: ${c.stale}. Approve runs nothing and closes this card; the agent is told why.`));
    else if (c.refused) rows.push(h("div", { class: "hint warn" }, c.refused));
    else if (c.production) rows.push(h("div", { class: "hint warn" }, `${c.production}: type yes to approve.`));
    this.ctxEl.replaceChildren(...rows);
    this.ctxEl.classList.remove("dim");
    this.el.dataset.ctx = "ready";
    this.el.dataset.production = c.production && !c.stale ? "yes" : "no";
    if (c.stale) this.el.dataset.stale = "yes";
    this.approveBtn.textContent = c.stale ? "Expire" : "Approve";
    this.yesRow.hidden = !c.production || !!c.refused || !!c.stale;
    this.sync();
  }

  private async diff() {
    this.out.hidden = false;
    this.out.textContent = "Loading…";
    try {
      const d = await hostApi.diff(this.r.id);
      this.out.replaceChildren(...diffLines(d || "(empty diff)"));
    } catch (e) {
      this.out.textContent = errText(e);
    }
  }

  private async approve() {
    if (this.ctx?.production && !this.ctx.stale && this.yes.value.trim() !== "yes") {
      this.out.hidden = false;
      this.out.textContent = `${this.ctx.production}. Type yes in the box to approve.`;
      this.yes.focus();
      return;
    }
    this.busy = true;
    this.sync();
    this.out.hidden = false;
    this.out.textContent = `Running: ${this.r.summary}…`;
    try {
      const yes = this.ctx?.production && !this.ctx.stale ? this.yes.value.trim() : undefined;
      const d = await busy(this.approveBtn, "Running…", () => hostApi.approve(this.r.id, yes));
      this.out.textContent = d.output || d.outcome;
      this.done(this.r, d);
    } catch (e) {
      this.out.textContent = errText(e);
    } finally {
      this.busy = false;
      this.yes.value = "";
      this.sync();
    }
  }

  private async deny() {
    this.busy = true;
    this.sync();
    try {
      await hostApi.deny(this.r.id, this.why.value.trim());
      this.done(this.r, { outcome: "denied", output: this.why.value.trim() });
    } catch (e) {
      this.out.hidden = false;
      this.out.textContent = errText(e);
    } finally {
      this.busy = false;
      this.sync();
    }
  }
}

/** The PR a card is about (merge-pr, update-branch, close-pr, rebase-branch, rerun-checks --pr), else null:
 *  those cards live in that PR's merge box (git-cicd ADR amend 2026-11-08 point 4). */
export function requestPr(r: HostRequest): number | null {
  const n = r.kind === "rerun-checks" ? r.args.pr : r.kind === "merge-pr" || r.kind === "update-branch" || r.kind === "close-pr" || r.kind === "rebase-branch" ? r.args.number : null;
  return typeof n === "number" && n > 0 ? n : null;
}

/** Git tab: the Requests card (pending approvals, then the last decisions). A card about a PR
 *  lives in that PR's merge box (its detail tab); the list keeps a row that opens it. */
export class RequestsSection {
  readonly el: HTMLElement;
  private list = h("div", { class: "inbox-list hostreq-list" });
  private recent = h("div", { class: "hostreq-recent" });
  private cards = new Map<string, RequestCard>();
  private title = h("span", {}, "Requests");
  private decided: { r: HostRequest; d: Decision; at: string }[] = [];
  /** Open PR detail tabs: their merge box's card container, per PR number. */
  private boxes = new Map<number, HTMLElement>();
  /** Opens (or shows) a PR's detail tab; set by main.ts. */
  openPr: ((n: number) => void) | null = null;

  constructor(
    private status: (msg: string) => void,
    private onDecided?: (r: HostRequest, d: Decision) => void,
  ) {
    this.el = card(this.title, this.list, this.recent);
    this.el.classList.add("hostreq-section");
    hostRequests.on(() => this.render());
    this.render();
  }

  /** A PR detail tab opened: its cards move into `box`. */
  attachBox(n: number, box: HTMLElement) {
    this.boxes.set(n, box);
    this.render();
  }

  /** Its tab closed: the cards go back behind the list's rows. */
  detachBox(n: number) {
    const box = this.boxes.get(n);
    this.boxes.delete(n);
    if (box) for (const c of this.cards.values()) if (c.el.parentElement === box) c.el.remove();
    this.render();
  }

  /** A row in the list for a card that lives in a merge box. */
  private pointer(r: HostRequest, n: number): HTMLElement {
    const open = this.boxes.has(n);
    const row = h(
      "div",
      { class: "row hostreq-pointer" },
      chip(r.kind, "chip-gate"),
      h("span", { class: "grow ellipsis", title: r.reason || r.summary }, r.summary),
      h("span", { class: "dim small", title: r.createdAt }, ago(r.createdAt)),
      btn(open ? `Show PR #${n}` : `Open PR #${n}`, () => this.openPr?.(n), { class: "link", "data-act": "open-pr-tab", title: "The card waits in the PR's merge box" }),
    );
    row.dataset.id = r.id;
    return row;
  }

  private render() {
    const items = hostRequests.items;
    for (const [id, c] of this.cards) {
      if (!items.some((i) => i.id === id)) {
        c.el.remove();
        this.cards.delete(id);
      }
    }
    for (const r of items) {
      const c = this.cards.get(r.id);
      if (c) c.update(r);
      else this.cards.set(r.id, new RequestCard(r, (req, d) => this.decide(req, d), this.status));
    }
    this.title.replaceChildren("Requests ", ...(items.length ? [chip(String(items.length), "chip-gate")] : []));
    // PR cards into their merge box (in arrival order); a pointer row stays in the list.
    for (const r of items) {
      const n = requestPr(r);
      const box = n === null ? undefined : this.boxes.get(n);
      const el = this.cards.get(r.id)!.el;
      if (box && el.parentElement !== box) box.append(el);
      else if (n !== null && !box && el.parentElement) el.remove();
    }
    const pointers = new Map([...this.list.querySelectorAll<HTMLElement>(".hostreq-pointer")].map((e) => [e.dataset.id ?? "", e]));
    const els = items.map((r) => {
      const n = requestPr(r);
      if (n === null) return this.cards.get(r.id)!.el;
      const old = pointers.get(r.id);
      return old && old.querySelector("button")?.textContent === (this.boxes.has(n) ? `Show PR #${n}` : `Open PR #${n}`) ? old : this.pointer(r, n);
    });
    if (!els.length) {
      const hint = hostRequests.spool
        ? "Nothing waits for you. An agent in a Colony terminal or run files git and forge actions here with \"$COLONY_HOST_CLI\" request merge-pr|rerun-checks|push-branch|open-pr|update-branch|close-pr|rebase-branch."
        : "Host requests are off: Colony could not create its request spool.";
      this.list.replaceChildren(empty(hint));
    } else {
      // Re-attaching the same nodes would blur a half-typed yes or deny reason.
      const same = els.length === this.list.children.length && els.every((e, i) => this.list.children[i] === e);
      if (!same) this.list.replaceChildren(...els);
    }
    if (this.pendingReveal && this.cards.has(this.pendingReveal)) this.reveal(this.pendingReveal);
  }

  private decide(r: HostRequest, d: Decision) {
    this.decided.unshift({ r, d, at: new Date().toISOString() });
    this.decided.length = Math.min(this.decided.length, 5);
    this.status(`${r.summary}: ${d.outcome}`);
    this.onDecided?.(r, d);
    // The output is the answer to "why did it fail": open for a failure, one click away otherwise.
    // A clock time, not "ago": this list only re-renders on the next decision.
    this.recent.replaceChildren(
      ...this.decided.map((x) => {
        const failed = x.d.outcome === "failed";
        const at = new Date(x.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const cells = [
          chip(x.d.outcome, x.d.outcome === "succeeded" ? "chip-done" : failed ? "chip-failed" : x.d.outcome === "expired" ? "chip-gate" : ""),
          h("span", { class: "grow ellipsis", title: x.r.summary }, x.r.summary),
          h("span", { class: "dim", title: x.at }, at),
        ];
        const output = x.d.output.trim();
        if (!output) return h("div", { class: "row small hostreq-done" }, ...cells);
        return h("details", { class: "hostreq-done", ...(failed ? { open: "" } : {}) }, h("summary", { class: "row small" }, ...cells), h("pre", { class: "git-out hostreq-done-out" }, output));
      }),
    );
  }

  private pendingReveal = "";

  /** Scroll a card into view and flash it (right after a Merge / Open PR button created it).
   *  The card may arrive through the request channel after this call: it is revealed then. */
  reveal(id: string) {
    const el = this.cards.get(id)?.el;
    if (!el) {
      this.pendingReveal = id;
      return;
    }
    this.pendingReveal = "";
    // A PR card: open (or show) the PR's tab, whose merge box holds it.
    const r = hostRequests.items.find((i) => i.id === id);
    const n = r ? requestPr(r) : null;
    if (n !== null) {
      this.openPr?.(n);
      if (!el.isConnected) {
        this.pendingReveal = id;
        return;
      }
    }
    el.scrollIntoView({ block: "nearest" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }
}

/** Inbox section: the pending host requests, each with a jump to its card in the Git tab. */
export function inboxRequests(showGit: () => void): Node[] {
  const items = hostRequests.items;
  if (!items.length) return [];
  return [
    card(
      h("span", {}, "Host requests ", chip(String(items.length), "chip-gate")),
      ...items.map((r) =>
        h(
          "div",
          { class: "row inbox-hostreq" },
          chip(r.kind, "chip-gate"),
          h("span", { class: "grow ellipsis", title: r.reason || r.summary }, r.summary),
          h("span", { class: "dim small" }, ago(r.createdAt)),
          btn("Approve or deny in Git", showGit, { class: "link" }),
        ),
      ),
    ),
  ];
}
