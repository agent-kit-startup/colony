// GitLab in the PR views (ADR 2026-12-05 colony-forge-provider-layer): the backend
// (src-tauri/src/forge/gitlab.rs) maps glab JSON into the gh shape and marks each record
// `forge: "gitlab"`; these are the pure helpers of src/prlist.ts on such records. Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { canRebase, divergedCommits, forgeCli, forgeTip, forkLabel, isBot, isGitLab, longLived, mergeBlockers, prAction, prRunRefs, prState } from "../src/prlist.ts";

const SHA = "1111111111111111111111111111111111111111";
/** A normalized GitLab MR, as forge/gitlab.rs `pr` returns it. */
const mr = (over = {}, gitlab = {}) => ({
  forge: "gitlab",
  number: 41,
  title: "feat: add the export button",
  state: "OPEN",
  headRefName: "feat/export",
  baseRefName: "staging",
  headRefOid: SHA,
  isDraft: false,
  isCrossRepository: false,
  author: { login: "maintainer", name: "Maintainer Example" },
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  statusCheckRollup: [{ __typename: "CheckRun", name: "pipeline", status: "COMPLETED", conclusion: "SUCCESS" }],
  ...over,
  gitlab: { detailedMergeStatus: "mergeable", sourceProjectId: 7, targetProjectId: 7, ...gitlab },
});

test("the provider marker and the CLI names", () => {
  assert.ok(isGitLab(mr()));
  assert.ok(!isGitLab({ number: 1 }) && !isGitLab(null));
  assert.equal(forgeCli("gitlab"), "glab");
  assert.equal(forgeCli("github"), "gh");
  assert.equal(forgeTip("github", "list"), "gh pr list");
  assert.equal(forgeTip("gitlab", "list"), "glab mr list");
  assert.equal(forgeTip("github", "rerun"), "gh run rerun <id> --failed");
  assert.match(forgeTip("gitlab", "rerun"), /^glab api --method POST projects\/<id>\/pipelines\/<id>\/retry/);
});

test("a GitLab record reads the same states as a gh one", () => {
  assert.equal(prState(mr()), "ready");
  assert.equal(prAction(prState(mr())), "merge");
  assert.equal(prState(mr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, { detailedMergeStatus: "conflict" })), "conflicts");
  // need_rebase is blocked, not behind: GitLab gets no update-branch action from the list.
  const nr = mr({ mergeStateStatus: "BLOCKED" }, { detailedMergeStatus: "need_rebase" });
  assert.equal(prState(nr), "blocked");
  assert.equal(prAction(prState(nr)), null);
  // ci_still_running with no pipeline found: the backend synthesizes a pending check.
  assert.equal(prState(mr({ mergeStateStatus: "UNSTABLE", statusCheckRollup: [{ __typename: "CheckRun", name: "pipeline", status: "IN_PROGRESS", conclusion: null }] })), "checks running");
  assert.equal(prState(mr({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })), "checking");
  assert.equal(isBot(mr().author), false, "no is_bot on GitLab: never a bot");
});

test("fork label: gh names the owner, GitLab the source project", () => {
  assert.deepEqual(forkLabel({ isCrossRepository: true, headRepositoryOwner: { login: "mallory" } }), { fork: true, chip: "fork", prefix: "mallory:" });
  assert.deepEqual(forkLabel({ isCrossRepository: false }), { fork: false, chip: "", prefix: "" });
  assert.deepEqual(forkLabel({}), { fork: true, chip: "fork", prefix: "?:" }, "a missing field counts as a fork");
  assert.deepEqual(forkLabel(mr({ isCrossRepository: true }, { sourceProjectId: 8 })), { fork: true, chip: "fork (project 8)", prefix: "" });
});

test("Rebase is offered only for a same-project MR that is behind, never on a long-lived branch", () => {
  assert.ok(!canRebase(mr()), "not behind");
  assert.ok(canRebase(mr({}, { divergedCommitsCount: 2 })));
  assert.equal(divergedCommits(mr({}, { divergedCommitsCount: 2 })), 2);
  assert.ok(canRebase(mr({}, { detailedMergeStatus: "need_rebase" })));
  assert.ok(!canRebase(mr({ isCrossRepository: true }, { divergedCommitsCount: 2 })), "fork");
  assert.ok(!canRebase(mr({ state: "MERGED" }, { divergedCommitsCount: 2 })), "not open");
  for (const head of ["staging", "main", "master", "production", "prod", "release", "develop", "trunk", "release/1.2"]) {
    assert.ok(longLived(head), head);
    assert.ok(!canRebase(mr({ headRefName: head }, { divergedCommitsCount: 2 })), head);
  }
  const { forge, gitlab, ...gh } = mr({}, { divergedCommitsCount: 2 });
  assert.ok(!canRebase({ ...gh, gitlab }), "a gh record never offers it");
});

test("merge box blockers name GitLab's reason", () => {
  assert.ok(mergeBlockers(mr({ mergeStateStatus: "BLOCKED" }, { detailedMergeStatus: "need_rebase" })).some((b) => b.includes("rebase the source branch")));
  assert.ok(mergeBlockers(mr({ mergeStateStatus: "BLOCKED" }, { detailedMergeStatus: "ci_must_pass" })).some((b) => b.includes("passing pipeline")));
  assert.ok(mergeBlockers(mr({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }, { detailedMergeStatus: "not_approved" })).includes("A review is required."));
  assert.deepEqual(mergeBlockers(mr({ isCrossRepository: true, baseRefName: "main" })), ["A fork PR into main: Colony never merges it."]);
  // gh records keep the generic line.
  assert.deepEqual(mergeBlockers({ state: "OPEN", baseRefName: "staging", isCrossRepository: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" }), ["Blocked by the rules of staging."]);
});

test("the runs view takes an MR's pipeline ref as its branch on GitLab only", () => {
  const prs = [{ number: 41, headRefName: "feat/export" }, { number: 42, headRefName: "fix/uploader" }];
  assert.deepEqual([...prRunRefs(prs, "gitlab")].sort(), ["feat/export", "fix/uploader", "refs/merge-requests/41/head", "refs/merge-requests/42/head"]);
  assert.deepEqual([...prRunRefs(prs, "github")].sort(), ["feat/export", "fix/uploader"]);
});
