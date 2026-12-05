// The Git tab's PR list in the forge style (plan colony-git-tab-forge-ux r3; git-cicd ADR amend
// 2026-11-08 point 4). Pure, no imports, so scripts/prlist.test.mjs loads it: one state per PR
// from the operator's own `gh pr list` row, the one action that state allows, the check badge,
// the Bot test and the filters.

type J = Record<string, unknown>;
const s = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));

/** One PR's state, in the order it is decided: the first that applies wins. */
export type PrState = "conflicts" | "behind" | "draft" | "checks running" | "failing" | "blocked" | "checking" | "ready";
/** The row's one primary action. Merge never runs in bulk (ADR amend 2026-11-08 point 1). */
export type PrAction = "resolve" | "update-branch" | "merge";

export interface CheckBadge {
  passed: number;
  total: number;
  pending: number;
  failing: string[];
  /** `passed/total`, or `no checks`. */
  text: string;
  tone: "done" | "failed" | "gate" | "";
}

const OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const BAD = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** statusCheckRollup (CheckRun and StatusContext entries) as one badge. */
export function checkBadge(rollup: unknown): CheckBadge {
  let passed = 0;
  let pending = 0;
  const failing: string[] = [];
  const list = Array.isArray(rollup) ? (rollup as J[]) : [];
  for (const c of list) {
    const state = s(c.conclusion || c.state).toUpperCase();
    if (c.status && s(c.status).toUpperCase() !== "COMPLETED") pending++;
    else if (OK.has(state)) passed++;
    else if (BAD.has(state)) failing.push(s(c.name || c.context).slice(0, 120) || "?");
    else pending++;
  }
  const total = list.length;
  const tone = !total ? "" : failing.length ? "failed" : pending ? "gate" : "done";
  return { passed, total, pending, failing, text: total ? `${passed}/${total}` : "no checks", tone };
}

/** An app or bot author: gh's `is_bot`, an `app/` login, or a `[bot]` suffix. */
export function isBot(author: unknown): boolean {
  const a = (author ?? {}) as J;
  const login = s(a.login);
  return a.is_bot === true || login.startsWith("app/") || login.endsWith("[bot]");
}

/** The author's login as the row shows it (`app/` dropped). */
export function authorName(author: unknown): string {
  const login = s(((author ?? {}) as J).login);
  return (login.startsWith("app/") ? login.slice(4) : login).slice(0, 60) || "?";
}

/** The PR's state from its `gh pr list` row. */
export function prState(p: J): PrState {
  const mergeable = s(p.mergeable).toUpperCase();
  const merge = s(p.mergeStateStatus).toUpperCase();
  if (mergeable === "CONFLICTING" || merge === "DIRTY") return "conflicts";
  if (merge === "BEHIND") return "behind";
  if (p.isDraft === true || merge === "DRAFT") return "draft";
  const c = checkBadge(p.statusCheckRollup);
  if (c.pending) return "checks running";
  if (c.failing.length) return "failing";
  if (merge === "BLOCKED") return "blocked";
  if (mergeable !== "MERGEABLE" || merge === "UNKNOWN") return "checking";
  return "ready";
}

/** The one action a state offers; none while checks run, for a draft, a red or blocked PR. */
export function prAction(state: PrState): PrAction | null {
  if (state === "conflicts") return "resolve";
  if (state === "behind") return "update-branch";
  if (state === "ready") return "merge";
  return null;
}

/** "needs action": something the operator can do from the row, or a red PR to look at. */
export const needsAction = (state: PrState) => prAction(state) !== null || state === "failing";

/** The chip tone of a state. */
export function stateTone(state: PrState): "done" | "failed" | "gate" | "" {
  if (state === "ready") return "done";
  if (state === "conflicts" || state === "failing") return "failed";
  if (state === "behind" || state === "blocked") return "gate";
  return "";
}

export interface PrFilter {
  /** An author login, or "" for every author. */
  author: string;
  who: "all" | "bot" | "human";
  needsAction: boolean;
}

export const NO_FILTER: PrFilter = { author: "", who: "all", needsAction: false };

export function filterPrs(prs: J[], f: PrFilter): J[] {
  return prs.filter((p) => {
    if (f.author && s(((p.author ?? {}) as J).login) !== f.author) return false;
    if (f.who !== "all" && isBot(p.author) !== (f.who === "bot")) return false;
    return !f.needsAction || needsAction(prState(p));
  });
}

/** The authors of a list, for the Author filter (sorted, each once). */
export function authors(prs: J[]): string[] {
  return [...new Set(prs.map((p) => s(((p.author ?? {}) as J).login)).filter(Boolean))].sort();
}

/** Which of the selected PRs a bulk action applies to (ADR amend 2026-11-08 point 1: update
 *  branch and close only; one host request per PR, one after another). */
export function bulkTargets(prs: J[], selected: Set<number>, action: "update-branch" | "close-pr"): number[] {
  return prs
    .filter((p) => selected.has(Number(p.number)))
    .filter((p) => action === "close-pr" || prState(p) === "behind")
    .map((p) => Number(p.number));
}

/** What `forge_pr_worktree` (src-tauri/src/prworktree.rs) prepared for Resolve. */
export interface PrWorktree {
  number: number;
  path: string;
  branch: string | null;
  base: string;
  reused: boolean;
  conflicted: string[];
  /** agent-kit as Colony runs it: program, then its arguments (empty: no engine). */
  kit: string[];
  note: string;
}

/**
 * The Resolve terminal (operator answer `forge-ux-resolve-before-x7`): in the PR's worktree,
 * list the conflicts and run `agent-kit conflicts propose` per conflicted file, then leave an
 * interactive shell there. Every value reaches sh as a positional argument ($1 the worktree,
 * then the kit argv), never inside the script text.
 */
export const RESOLVE_SCRIPT = [
  'cd "$1" || exit 1',
  "shift",
  "set -f",
  "printf '\\nColony Resolve: %s\\n' \"$(pwd)\"",
  "git status --short --branch | head -n 40",
  "IFS='\n'",
  "files=$(git diff --name-only --diff-filter=U)",
  'if [ -z "$files" ]; then echo "No conflicted files: review the merge, then commit and push.";',
  'elif [ "$#" -gt 0 ]; then "$@" conflicts; for f in $files; do printf \'\\n== agent-kit conflicts propose %s\\n\' "$f"; "$@" conflicts propose "$f"; done;',
  'else echo "No agent-kit engine: resolve by hand (git diff), then git add and git commit."; fi',
  "unset IFS",
  "printf '\\nNext: apply the proposals you accept, git add <file>, git commit, then git push (a same-repo PR branch pushes back to the PR).\\n'",
  'exec "${SHELL:-/bin/sh}" -i',
].join("\n");

export function resolveArgv(w: PrWorktree): string[] {
  return ["sh", "-c", RESOLVE_SCRIPT, "colony-resolve", w.path, ...w.kit];
}

/** One check of the PR detail's Checks tab. */
export interface CheckRow {
  name: string;
  state: string;
  tone: "done" | "failed" | "gate" | "";
  /** "1m 02s", or "" while it runs or when the forge gave no times. */
  duration: string;
  url: string;
}

function span(start: unknown, end: unknown): string {
  const a = Date.parse(s(start));
  const b = Date.parse(s(end));
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return "";
  const secs = Math.round((b - a) / 1000);
  return secs >= 60 ? `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
}

/** statusCheckRollup as structured rows (CheckRun and StatusContext), failing first. */
export function checkRows(rollup: unknown): CheckRow[] {
  const rows = (Array.isArray(rollup) ? (rollup as J[]) : []).map((c): CheckRow => {
    const running = !!c.status && s(c.status).toUpperCase() !== "COMPLETED";
    const word = (running ? s(c.status) : s(c.conclusion || c.state)).toUpperCase();
    const tone = running ? "gate" : OK.has(word) ? "done" : BAD.has(word) ? "failed" : "gate";
    const url = s(c.detailsUrl || c.targetUrl);
    return {
      name: s(c.name || c.context).slice(0, 160) || "?",
      state: word.toLowerCase().replace(/_/g, " ") || "pending",
      tone,
      duration: running ? "" : span(c.startedAt ?? c.createdAt, c.completedAt),
      url: /^https?:\/\//.test(url) ? url : "",
    };
  });
  const rank = { failed: 0, gate: 1, "": 2, done: 3 } as const;
  return rows.sort((a, b) => rank[a.tone] - rank[b.tone]);
}

const PRODUCTION_BASES = new Set(["main", "master", "production", "prod", "release"]);

// ---- GitLab (ADR 2026-12-05 colony-forge-provider-layer) -------------------------------------
// src-tauri/src/forge/gitlab.rs maps glab JSON into the gh shape above and marks each record with
// `forge: "gitlab"` and a `gitlab` object (project ids, detailed_merge_status, diverged commits).

/** A record normalized from GitLab (the backend's provider marker). */
export const isGitLab = (p: unknown): boolean => s(((p ?? {}) as J).forge) === "gitlab";

const gl = (p: J): J => ((p.gitlab ?? {}) as J);

/** The forge CLI the views name in tooltips and hints. */
export function forgeCli(provider: string): string {
  return provider === "gitlab" ? "glab" : "gh";
}

/** The command each view runs, for its tooltip (text only; nothing is run from it). */
export function forgeTip(provider: string, op: "list" | "view" | "diff" | "web" | "runs" | "rerun"): string {
  const gitlab = provider === "gitlab";
  const tips = {
    list: gitlab ? "glab mr list" : "gh pr list",
    view: gitlab ? "glab mr view" : "gh pr view",
    diff: gitlab ? "glab mr diff --raw" : "gh pr diff",
    web: gitlab ? "glab mr view --web" : "gh pr view --web",
    runs: gitlab ? "glab ci list" : "gh run list",
    rerun: gitlab ? "glab api --method POST projects/<id>/pipelines/<id>/retry (failed and canceled jobs)" : "gh run rerun <id> --failed",
  } as const;
  return tips[op];
}

/** The fork chip and the head label's prefix: gh names the head owner, GitLab only the source
 *  project id (`fork (project 8)`). A missing field counts as a fork (fail closed). */
export function forkLabel(p: J): { fork: boolean; chip: string; prefix: string } {
  const fork = p.isCrossRepository !== false;
  if (!fork) return { fork, chip: "", prefix: "" };
  if (isGitLab(p)) {
    const id = gl(p).sourceProjectId;
    return { fork, chip: id === undefined ? "fork" : `fork (project ${s(id)})`, prefix: "" };
  }
  return { fork, chip: "fork", prefix: `${s(((p.headRepositoryOwner ?? {}) as J).login) || "?"}:` };
}

/** Branches a rebase never rewrites (hostreq.rs `long_lived_branch`). */
export function longLived(branch: string): boolean {
  return PRODUCTION_BASES.has(branch) || ["staging", "develop", "development", "dev", "trunk", "next"].includes(branch) || branch.startsWith("release/");
}

/** Commits the MR's source branch is behind its target (detail only; GitLab's list has none). */
export function divergedCommits(p: J): number {
  const n = Number(gl(p).divergedCommitsCount);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The rebase-branch card is offered (GitLab, open, same project, not a long-lived source branch,
 *  and behind or needing a rebase). The host checks it again on the card. */
export function canRebase(p: J): boolean {
  if (!isGitLab(p) || s(p.state).toUpperCase() !== "OPEN" || p.isCrossRepository !== false) return false;
  const head = s(p.headRefName);
  if (!head || longLived(head)) return false;
  return s(gl(p).detailedMergeStatus) === "need_rebase" || divergedCommits(p) > 0;
}

/** The run refs that belong to the open PRs: their head branches, and on GitLab each MR's own
 *  pipeline ref `refs/merge-requests/<iid>/head`. */
export function prRunRefs(prs: J[], provider: string): Set<string> {
  const refs = new Set(prs.map((p) => s(p.headRefName)));
  if (provider === "gitlab") for (const p of prs) if (Number(p.number) > 0) refs.add(`refs/merge-requests/${Number(p.number)}/head`);
  return refs;
}

/** GitLab's own words for why an MR does not merge (detailed_merge_status). */
const GITLAB_BLOCKERS: Record<string, string> = {
  need_rebase: "The project merges fast-forward or semi-linear: rebase the source branch first.",
  ci_must_pass: "The project requires a passing pipeline before the merge.",
  status_checks_must_pass: "External status checks must pass first.",
  discussions_not_resolved: "Unresolved threads block the merge.",
  merge_request_blocked: "Blocked by another merge request.",
  merge_time: "Scheduled to merge later.",
  locked_paths: "Locked paths block the merge.",
  locked_lfs_files: "Locked LFS files block the merge.",
  title_regex: "The title does not match the project's required pattern.",
  jira_association_missing: "A Jira issue must be linked first.",
};

/** Why the merge box offers no Merge, in words (empty: ready). From the detail tab's
 *  `gh pr view` answer. */
export function mergeBlockers(p: J): string[] {
  const state = s(p.state).toUpperCase();
  if (state === "MERGED") return ["Merged already."];
  if (state === "CLOSED") return ["Closed. Reopen it on the forge to merge it."];
  const base = s(p.baseRefName);
  const out: string[] = [];
  if (p.isCrossRepository !== false && PRODUCTION_BASES.has(base)) out.push(`A fork PR into ${base}: Colony never merges it.`);
  const st = prState(p);
  const c = checkBadge(p.statusCheckRollup);
  if (st === "conflicts") out.push(`Conflicts with ${base}: Resolve them first.`);
  if (st === "behind") out.push(`Behind ${base}: update the branch first.`);
  if (p.isDraft === true) out.push("Draft: mark it ready for review on the forge.");
  if (c.pending) out.push(`${c.pending} check(s) still running.`);
  if (c.failing.length) out.push(`Failing: ${c.failing.join(", ")}.`);
  const review = s(p.reviewDecision).toUpperCase();
  if (review === "CHANGES_REQUESTED") out.push("Changes requested in review.");
  else if (review === "REVIEW_REQUIRED") out.push("A review is required.");
  const glWhy = isGitLab(p) ? GITLAB_BLOCKERS[s(gl(p).detailedMergeStatus)] : undefined;
  if (glWhy) out.push(glWhy);
  else if (st === "blocked" && !c.failing.length && review !== "CHANGES_REQUESTED" && review !== "REVIEW_REQUIRED") out.push(`Blocked by the rules of ${base}.`);
  if (st === "checking") out.push("The forge is still working out whether it merges cleanly.");
  return out;
}
