//! GitLab through `glab` (ADR 2026-12-05 colony-forge-provider-layer): the argv of every
//! operation, and the one place where GitLab JSON becomes the gh-shaped PR, check and run
//! records the rest of Colony reads (`hostreq.rs` gates, `prworktree.rs`, the frontend).
//!
//! Mapping rules (plan colony-gitlab-provider P0 Table B):
//! - `number` is the MR `iid` (never `id`); head and base are `source_branch` / `target_branch`;
//!   the head commit is `sha` (40-hex only, else absent).
//! - `isCrossRepository` is `source_project_id != target_project_id`; a missing id counts as a
//!   fork (fail closed).
//! - `mergeable`, `mergeStateStatus` and `reviewDecision` come from `detailed_merge_status`;
//!   a missing or unknown value is never MERGEABLE.
//! - Values GitLab does not have stay absent: `additions` / `deletions`, `is_bot`,
//!   `headRepositoryOwner`, and APPROVED.
//! - Pipeline and job statuses become gh words (`COMPLETED`/`FAILURE`, `completed`/`failure`),
//!   so the failed sets in `hostreq.rs` and the frontend read them unchanged.
//!
//! Every normalized PR and run carries `"forge": "gitlab"` and a `gitlab` object with the
//! GitLab-only facts the gates need (project ids, `detailed_merge_status`, the project's merge
//! settings on a promote or staging sync). A GitHub record never has them.

use std::path::Path;

use serde_json::{json, Map, Value};

use super::{Forge, MergeMethod, Op};

/// True for a record this module produced (the provider marker the pure gates branch on).
pub fn is_gitlab(v: &Value) -> bool {
    v.get("forge").and_then(Value::as_str) == Some("gitlab")
}

fn hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|c| c.is_ascii_hexdigit())
}

/// The glab argv for `op` (pure, unit-tested). An empty argv means "not on GitLab" (or an
/// argument that is not valid), and is refused before any spawn.
pub(super) fn argv(op: &Op) -> Vec<String> {
    let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    match op {
        Op::AuthStatus => v(&["auth", "status"]),
        // Open is glab's default; it rejects --state / --limit.
        Op::ListPrs => v(&["mr", "list", "-P", "50", "-F", "json"]),
        // Always a number: `mr view` also accepts a branch name.
        Op::PrView(n) | Op::PrDetail(n) => v(&["mr", "view", &n.to_string(), "-F", "json"]),
        Op::PrChecks(n) => v(&["ci", "get", "--merge-request", &n.to_string()]),
        Op::PrPipeline(n) => v(&["ci", "get", "--merge-request", &n.to_string(), "-F", "json"]),
        // --raw: a git patch with index lines (the default rebuilds per-file diffs from the API).
        Op::PrDiff(n) => v(&["mr", "diff", &n.to_string(), "--raw"]),
        Op::PrWeb(n) => v(&["mr", "view", &n.to_string(), "--web"]),
        Op::Merge(n, m, head) => {
            // --auto-merge defaults to true in glab: always false here. --yes skips glab's own
            // prompt (Colony's card is the confirmation). Never --rebase, never
            // --remove-source-branch; the merge commit method is "no --squash" (the project
            // decides between merge commit and semi-linear; fast-forward-only is refused on a
            // promote before Approve).
            let mut a = v(&["mr", "merge", &n.to_string(), "--yes", "--auto-merge=false"]);
            if *m == MergeMethod::Squash {
                a.push("--squash".into());
            }
            if let Some(h) = head.as_deref().filter(|h| hex40(h)) {
                a.extend(["--sha".to_string(), h.to_string()]);
            }
            a
        }
        Op::Runs { branch } => {
            let mut a = v(&["ci", "list", "-P", "30", "-F", "json"]);
            if let Some(b) = branch {
                a.extend(["--ref".to_string(), b.clone()]);
            }
            a
        }
        Op::RunsAt { sha } if hex40(sha) => v(&["ci", "list", "-P", "30", "-F", "json", "--sha", sha]),
        Op::RunsAt { .. } => Vec::new(),
        Op::RecentPipelines => v(&["ci", "list", "-P", "100", "-F", "json"]),
        Op::RunView(id) => v(&["ci", "get", "-p", &id.to_string(), "-F", "json"]),
        // A pipeline retry needs the project id: `run_special` reads it, then RetryPipeline.
        Op::RerunFailed(_) => Vec::new(),
        Op::RetryPipeline { project, pipeline } if *project > 0 && *pipeline > 0 => v(&["api", "--method", "POST", &format!("projects/{project}/pipelines/{pipeline}/retry")]),
        Op::RetryPipeline { .. } => Vec::new(),
        Op::Project(id) if *id > 0 => v(&["api", &format!("projects/{id}")]),
        Op::Project(_) => Vec::new(),
        // Never --fill, --web, --draft or --auto-merge; --push=false: Colony pushed already.
        // --remove-source-branch=false (ADR 2026-12-05 point 8 amend): the MR never inherits a
        // project default that would delete staging on the promote merge. glab 1.133 sends it
        // as remove_source_branch=false when the flag is given (cmd.Flags().Changed, a non-nil
        // *bool in client-go's CreateMergeRequestOptions), not only when true.
        Op::PrCreate { base, head, title, body } => v(&["mr", "create", "--source-branch", head, "--target-branch", base, "--title", title, "--description", body, "--yes", "--push=false", "--remove-source-branch=false"]),
        // GitHub-only: GitLab has no merge-based update (the rebase is its own kind).
        Op::PrUpdateBranch(_) => Vec::new(),
        Op::PrRebase(n) => v(&["mr", "rebase", &n.to_string()]),
        // glab close has no delete-branch flag: the branch is kept.
        Op::PrClose(n) => v(&["mr", "close", &n.to_string()]),
    }
}

/// Operations that need more than one glab call to run. None: the plain argv path.
pub(super) fn run_special(f: &Forge, cwd: &Path, op: &Op) -> Option<Result<String, String>> {
    match op {
        Op::RerunFailed(id) => Some((|| {
            // Read the pipeline first: its own project id (numeric) builds the API path, and a
            // pipeline id of another project never reaches the retry.
            let p = f.raw_json(cwd, &Op::RunView(*id))?;
            if p.get("id").and_then(Value::as_u64) != Some(*id) {
                return Err(format!("glab ci get -p {id} answered for another pipeline"));
            }
            let project = p.get("project_id").and_then(Value::as_u64).filter(|n| *n > 0).ok_or_else(|| format!("Pipeline {id} has no project id"))?;
            f.run(cwd, &Op::RetryPipeline { project, pipeline: *id })
        })()),
        _ => None,
    }
}

/// Fetch and normalize (the GitLab side of `Forge::json`).
pub(super) fn fetch(f: &Forge, cwd: &Path, op: &Op) -> Result<Value, String> {
    match op {
        Op::ListPrs => {
            let mrs = f.raw_json(cwd, op)?;
            // One pipeline list for every card, never one view per MR; without it the cards
            // show no checks (the merge itself is re-checked on a fresh view).
            let pipelines = f.raw_json(cwd, &Op::RecentPipelines).unwrap_or(Value::Null);
            Ok(list(&mrs, &pipelines))
        }
        Op::PrView(n) | Op::PrDetail(n) => {
            let mr = f.raw_json(cwd, &Op::PrView(*n))?;
            if mr.get("iid").and_then(Value::as_u64) != Some(*n) {
                return Err(format!("glab mr view {n} answered for another merge request"));
            }
            // The detail's checks are the head pipeline's jobs; `ci get` exits 1 when the MR
            // has no pipeline, which is "no checks", not a failed detail.
            let jobs = match op {
                Op::PrDetail(_) => f.raw_json(cwd, &Op::PrPipeline(*n)).ok(),
                _ => None,
            };
            let project = merge_commit_shape(&mr).then(|| {
                let id = mr.get("target_project_id").and_then(Value::as_u64).unwrap_or(0);
                f.raw_json(cwd, &Op::Project(id))
            });
            Ok(pr(&mr, jobs.as_ref(), project))
        }
        Op::Runs { .. } | Op::RunsAt { .. } | Op::RecentPipelines => Ok(Value::Array(f.raw_json(cwd, op)?.as_array().into_iter().flatten().map(run).collect())),
        Op::RunView(_) => Ok(run(&f.raw_json(cwd, op)?)),
        other => Err(format!("{other:?} has no JSON answer through glab")),
    }
}

/// A promote or staging sync (the host rule's merge commit): its project's merge settings are
/// read with the view, so every gate on that view sees them (ADR point 8).
fn merge_commit_shape(mr: &Value) -> bool {
    let head = mr.get("source_branch").and_then(Value::as_str).unwrap_or_default();
    let base = mr.get("target_branch").and_then(Value::as_str).unwrap_or_default();
    crate::hostreq::rule_method(head, base) == MergeMethod::Merge
}

/// A GitLab status as gh's CheckRun `(status, conclusion)`.
fn check_status(status: &str, allow_failure: bool) -> (&'static str, Option<&'static str>) {
    match status {
        "success" => ("COMPLETED", Some("SUCCESS")),
        // A job allowed to fail does not fail the pipeline.
        "failed" if allow_failure => ("COMPLETED", Some("NEUTRAL")),
        "failed" => ("COMPLETED", Some("FAILURE")),
        "canceled" => ("COMPLETED", Some("CANCELLED")),
        "skipped" => ("COMPLETED", Some("SKIPPED")),
        // Waiting for someone's click, not running.
        "manual" => ("COMPLETED", Some("NEUTRAL")),
        "running" | "canceling" => ("IN_PROGRESS", None),
        // pending, created, preparing, waiting_for_resource, waiting_for_callback, scheduled,
        // and anything new: not done.
        _ => ("QUEUED", None),
    }
}

fn str_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

/// One CheckRun-shaped entry.
fn check(name: &str, status: &str, allow_failure: bool, url: Option<&str>, started: Option<&str>, finished: Option<&str>) -> Value {
    let (st, concl) = check_status(status, allow_failure);
    let mut c = json!({ "__typename": "CheckRun", "name": name, "status": st, "conclusion": concl });
    if let Some(u) = url {
        c["detailsUrl"] = json!(u);
    }
    if let Some(s) = started {
        c["startedAt"] = json!(s);
    }
    if let Some(f) = finished.filter(|_| st == "COMPLETED") {
        c["completedAt"] = json!(f);
    }
    c
}

/// A pipeline as one check (the list, and a view without jobs).
pub fn pipeline_check(p: &Value) -> Value {
    let name = str_of(p, "name").filter(|n| !n.is_empty()).unwrap_or("pipeline");
    check(name, str_of(p, "status").unwrap_or_default(), false, str_of(p, "web_url"), str_of(p, "started_at").or(str_of(p, "created_at")), str_of(p, "finished_at"))
}

/// A job of `ci get` as one check.
pub fn job_check(j: &Value) -> Value {
    let name = str_of(j, "name").filter(|n| !n.is_empty()).unwrap_or("job");
    let allow = j.get("allow_failure").and_then(Value::as_bool) == Some(true);
    check(name, str_of(j, "status").unwrap_or_default(), allow, str_of(j, "web_url"), str_of(j, "started_at"), str_of(j, "finished_at"))
}

/// A synthetic pending check: GitLab says the pipeline still runs but no pipeline of the head
/// commit was found (without it the row would read as ready).
fn pending_check() -> Value {
    json!({ "__typename": "CheckRun", "name": "pipeline", "status": "IN_PROGRESS", "conclusion": null })
}

/// `detailed_merge_status` values that block a merge for a reason other than conflicts,
/// checks, drafts or reviews (docs.gitlab.com/api/merge_requests, merge status).
const BLOCKED: &[&str] = &[
    "need_rebase",
    "discussions_not_resolved",
    "merge_request_blocked",
    "ci_must_pass",
    "status_checks_must_pass",
    "merge_time",
    "locked_paths",
    "locked_lfs_files",
    "title_regex",
    "jira_association_missing",
    "external_status_checks",
    "security_policy_violations",
    "security_policy_pipeline_check",
    "commits_status",
    "not_approved",
    "requested_changes",
    "blocked_status",
];

/// `(mergeable, mergeStateStatus, reviewDecision)` from GitLab's merge facts (pure). Missing
/// or unknown statuses are never MERGEABLE; a rebase in progress is UNKNOWN.
pub fn merge_state(dms: Option<&str>, has_conflicts: bool, rebase_in_progress: bool) -> (&'static str, &'static str, Option<&'static str>) {
    if rebase_in_progress {
        return ("UNKNOWN", "UNKNOWN", None);
    }
    if has_conflicts || dms == Some("conflict") {
        return ("CONFLICTING", "DIRTY", None);
    }
    match dms {
        Some("mergeable") => ("MERGEABLE", "CLEAN", None),
        Some("draft_status") => ("MERGEABLE", "DRAFT", None),
        Some("ci_still_running") => ("MERGEABLE", "UNSTABLE", None),
        Some("not_approved") => ("MERGEABLE", "BLOCKED", Some("REVIEW_REQUIRED")),
        Some("requested_changes") => ("MERGEABLE", "BLOCKED", Some("CHANGES_REQUESTED")),
        Some(d) if BLOCKED.contains(&d) => ("MERGEABLE", "BLOCKED", None),
        Some("checking" | "unchecked" | "preparing" | "approvals_syncing") | None => ("UNKNOWN", "UNKNOWN", None),
        // not_open, and any value newer than this table: blocked and undecided.
        Some(_) => ("UNKNOWN", "BLOCKED", None),
    }
}

/// One MR as a gh-shaped PR (pure). `pipeline_jobs`: the `ci get --merge-request` answer of a
/// detail (its jobs become the checks); `project`: the project read of a promote or staging
/// sync (its error is kept, so the gate refuses).
pub fn pr(mr: &Value, pipeline_jobs: Option<&Value>, project: Option<Result<Value, String>>) -> Value {
    let mut o = Map::new();
    let mut g = Map::new();
    o.insert("forge".into(), json!("gitlab"));
    if let Some(n) = mr.get("iid").and_then(Value::as_u64) {
        o.insert("number".into(), json!(n));
    }
    for (from, to) in [("title", "title"), ("source_branch", "headRefName"), ("target_branch", "baseRefName"), ("web_url", "url"), ("created_at", "createdAt"), ("description", "body")] {
        if let Some(s) = str_of(mr, from) {
            o.insert(to.into(), json!(s));
        }
    }
    let sha = str_of(mr, "sha").filter(|s| hex40(s)).or_else(|| mr.pointer("/diff_refs/head_sha").and_then(Value::as_str).filter(|s| hex40(s)));
    if let Some(s) = sha {
        o.insert("headRefOid".into(), json!(s));
    }
    if let Some(d) = mr.get("draft").and_then(Value::as_bool) {
        o.insert("isDraft".into(), json!(d));
    }
    if let Some(st) = str_of(mr, "state") {
        let gh = match st {
            "opened" => "OPEN".to_string(),
            "merged" => "MERGED".into(),
            "closed" => "CLOSED".into(),
            // locked and anything else: not OPEN, so a card waits.
            other => other.to_ascii_uppercase(),
        };
        o.insert("state".into(), json!(gh));
    }
    if let Some(a) = mr.get("author").filter(|a| a.is_object()) {
        let mut au = Map::new();
        if let Some(u) = str_of(a, "username") {
            au.insert("login".into(), json!(u));
        }
        if let Some(n) = str_of(a, "name") {
            au.insert("name".into(), json!(n));
        }
        o.insert("author".into(), Value::Object(au));
    }
    let (src, tgt) = (mr.get("source_project_id").and_then(Value::as_u64), mr.get("target_project_id").and_then(Value::as_u64));
    o.insert("isCrossRepository".into(), json!(!matches!((src, tgt), (Some(a), Some(b)) if a == b)));
    let dms = str_of(mr, "detailed_merge_status");
    let rebasing = mr.get("rebase_in_progress").and_then(Value::as_bool) == Some(true);
    let (mergeable, state, review) = merge_state(dms, mr.get("has_conflicts").and_then(Value::as_bool) == Some(true), rebasing);
    o.insert("mergeable".into(), json!(mergeable));
    o.insert("mergeStateStatus".into(), json!(state));
    if let Some(r) = review {
        o.insert("reviewDecision".into(), json!(r));
    }
    if let Some(labels) = mr.get("labels").and_then(Value::as_array) {
        o.insert("labels".into(), Value::Array(labels.iter().filter_map(Value::as_str).map(|l| json!({ "name": l })).collect()));
    }
    match mr.get("changes_count") {
        // A string in GitLab ("5", or a capped "1000+"): a number only when it is one.
        Some(Value::String(c)) => {
            o.insert("changedFiles".into(), c.parse::<u64>().map(|n| json!(n)).unwrap_or_else(|_| json!(c)));
        }
        Some(Value::Number(n)) => {
            o.insert("changedFiles".into(), Value::Number(n.clone()));
        }
        _ => {}
    }
    // Checks: the jobs of the head pipeline (detail), else the head pipeline itself.
    let jobs = pipeline_jobs.and_then(|p| p.get("jobs")).and_then(Value::as_array);
    let rollup: Option<Vec<Value>> = match (jobs, mr.get("head_pipeline").filter(|p| p.is_object())) {
        (Some(js), _) if !js.is_empty() => Some(js.iter().map(job_check).collect()),
        (_, Some(p)) => Some(vec![pipeline_check(p)]),
        _ if dms == Some("ci_still_running") => Some(vec![pending_check()]),
        _ => None,
    };
    if let Some(r) = rollup {
        o.insert("statusCheckRollup".into(), Value::Array(r));
    }
    if let Some(d) = dms {
        g.insert("detailedMergeStatus".into(), json!(d));
    }
    for (from, to) in [("source_project_id", "sourceProjectId"), ("target_project_id", "targetProjectId"), ("diverged_commits_count", "divergedCommitsCount")] {
        if let Some(n) = mr.get(from).and_then(Value::as_u64) {
            g.insert(to.into(), json!(n));
        }
    }
    for (from, to) in [("force_remove_source_branch", "forceRemoveSourceBranch"), ("rebase_in_progress", "rebaseInProgress")] {
        if let Some(b) = mr.get(from).and_then(Value::as_bool) {
            g.insert(to.into(), json!(b));
        }
    }
    // The MR's own squash choice: glab sends squash only with --squash, so an MR with squash
    // ticked may squash a merge Colony runs without it.
    let squash = [mr.get("squash"), mr.get("squash_on_merge")].iter().flatten().filter_map(|v| v.as_bool()).reduce(|a, b| a || b);
    if let Some(s) = squash {
        g.insert("squash".into(), json!(s));
    }
    if let Some(e) = str_of(mr, "merge_error").filter(|e| !e.is_empty()) {
        g.insert("mergeError".into(), json!(e));
    }
    match project {
        Some(Ok(p)) => {
            let mut pj = Map::new();
            for (from, to) in [("merge_method", "mergeMethod"), ("squash_option", "squashOption")] {
                if let Some(s) = str_of(&p, from) {
                    pj.insert(to.into(), json!(s));
                }
            }
            g.insert("project".into(), Value::Object(pj));
        }
        Some(Err(e)) => {
            g.insert("project".into(), json!({ "error": e }));
        }
        None => {}
    }
    o.insert("gitlab".into(), Value::Object(g));
    Value::Object(o)
}

/// The open MR list with each card's pipeline joined on its head commit (pure). Among several
/// pipelines of one commit the MR's own (`refs/merge-requests/<iid>/head`) wins, else the
/// newest (glab lists newest first).
pub fn list(mrs: &Value, pipelines: &Value) -> Value {
    let ps: Vec<&Value> = pipelines.as_array().map(|a| a.iter().collect()).unwrap_or_default();
    Value::Array(
        mrs.as_array()
            .into_iter()
            .flatten()
            .map(|mr| {
                let sha = str_of(mr, "sha").unwrap_or_default();
                let mr_ref = format!("refs/merge-requests/{}/head", mr.get("iid").and_then(Value::as_u64).unwrap_or(0));
                let mine: Vec<&&Value> = ps.iter().filter(|p| !sha.is_empty() && str_of(p, "sha") == Some(sha)).collect();
                let head = mine.iter().find(|p| str_of(p, "ref") == Some(mr_ref.as_str())).or(mine.first()).map(|p| Value::clone(p));
                let mut with = mr.clone();
                if let (Some(o), Some(p)) = (with.as_object_mut(), head) {
                    o.insert("head_pipeline".into(), p);
                }
                pr(&with, None, None)
            })
            .collect(),
    )
}

/// A pipeline as a gh-shaped workflow run (pure).
pub fn run(p: &Value) -> Value {
    let status = str_of(p, "status").unwrap_or_default();
    let (st, concl) = match status {
        "success" => ("completed", "success"),
        "failed" => ("completed", "failure"),
        "canceled" => ("completed", "cancelled"),
        "skipped" => ("completed", "skipped"),
        "manual" => ("manual", ""),
        "running" | "canceling" => ("in_progress", ""),
        _ => ("queued", ""),
    };
    let mut o = Map::new();
    o.insert("forge".into(), json!("gitlab"));
    if let Some(id) = p.get("id").and_then(Value::as_u64) {
        o.insert("databaseId".into(), json!(id));
        o.insert("displayTitle".into(), json!(format!("#{id}")));
    }
    o.insert("workflowName".into(), json!(str_of(p, "name").filter(|n| !n.is_empty()).unwrap_or("pipeline")));
    for (from, to) in [("ref", "headBranch"), ("source", "event"), ("created_at", "createdAt"), ("web_url", "url")] {
        if let Some(s) = str_of(p, from) {
            o.insert(to.into(), json!(s));
        }
    }
    if let Some(s) = str_of(p, "sha").filter(|s| hex40(s)) {
        o.insert("headSha".into(), json!(s));
    }
    o.insert("status".into(), json!(st));
    o.insert("conclusion".into(), json!(concl));
    let mut g = Map::new();
    g.insert("status".into(), json!(status));
    for (from, to) in [("project_id", "projectId"), ("iid", "iid")] {
        if let Some(n) = p.get(from).and_then(Value::as_u64) {
            g.insert(to.into(), json!(n));
        }
    }
    o.insert("gitlab".into(), Value::Object(g));
    Value::Object(o)
}

#[cfg(test)]
mod tests {
    //! GLAB-shape tests: fixtures follow glab 1.133.0 `-F json` output (read-only calls against
    //! a self-hosted instance), scrubbed to example names and fake commits.
    use super::*;

    fn fx(name: &str) -> Value {
        let text = match name {
            "list" => include_str!("fixtures/glab-mr-list.json"),
            "view" => include_str!("fixtures/glab-mr-view.json"),
            "ci-get" => include_str!("fixtures/glab-ci-get-mr.json"),
            "ci-list" => include_str!("fixtures/glab-ci-list.json"),
            "project" => include_str!("fixtures/glab-project.json"),
            _ => unreachable!(),
        };
        serde_json::from_str(text).unwrap()
    }

    fn view() -> Value {
        pr(&fx("view"), None, None)
    }

    fn detail() -> Value {
        pr(&fx("view"), Some(&fx("ci-get")), Some(Ok(fx("project"))))
    }

    const SHA3: &str = "3333333333333333333333333333333333333333";

    #[test]
    fn number_is_the_iid_never_the_id() {
        assert_eq!(view()["number"], 43);
        assert_eq!(list(&fx("list"), &Value::Null)[0]["number"], 41);
    }

    #[test]
    fn title_and_url() {
        assert_eq!(view()["title"], "Promote staging to main");
        assert_eq!(view()["url"], "https://gitlab.example.com/group/project/-/merge_requests/43");
    }

    #[test]
    fn head_and_base_branches() {
        let v = view();
        assert_eq!(v["headRefName"], "staging");
        assert_eq!(v["baseRefName"], "main");
    }

    #[test]
    fn head_commit_is_the_40_hex_sha() {
        assert_eq!(view()["headRefOid"], SHA3);
        let mut mr = fx("view");
        mr["sha"] = json!("--admin");
        assert_eq!(pr(&mr, None, None)["headRefOid"], SHA3, "falls back to diff_refs.head_sha");
        mr["diff_refs"] = Value::Null;
        assert!(pr(&mr, None, None).get("headRefOid").is_none(), "a non-sha head stays absent");
    }

    #[test]
    fn draft_flag() {
        assert_eq!(view()["isDraft"], false);
        let mut mr = fx("view");
        mr["draft"] = json!(true);
        assert_eq!(pr(&mr, None, None)["isDraft"], true);
    }

    #[test]
    fn state_maps_to_gh_words_and_locked_is_not_open() {
        for (gl, gh) in [("opened", "OPEN"), ("merged", "MERGED"), ("closed", "CLOSED"), ("locked", "LOCKED")] {
            let mut mr = fx("view");
            mr["state"] = json!(gl);
            assert_eq!(pr(&mr, None, None)["state"], gh, "{gl}");
        }
    }

    #[test]
    fn author_login_without_is_bot() {
        let a = &view()["author"];
        assert_eq!(a["login"], "maintainer");
        assert_eq!(a["name"], "Maintainer Example");
        assert!(a.get("is_bot").is_none(), "GitLab has no bot flag: absent, never invented");
    }

    #[test]
    fn created_at_and_body() {
        let v = detail();
        assert_eq!(v["createdAt"], "2026-12-03T10:00:00.000-03:00");
        assert!(v["body"].as_str().unwrap().starts_with("## Summary"));
    }

    #[test]
    fn cross_repository_from_project_ids_and_fail_closed() {
        let l = list(&fx("list"), &Value::Null);
        assert_eq!(l[0]["isCrossRepository"], false, "same project");
        assert_eq!(l[1]["isCrossRepository"], true, "source project 8 into 7: a fork");
        let mut mr = fx("view");
        mr.as_object_mut().unwrap().remove("source_project_id");
        assert_eq!(pr(&mr, None, None)["isCrossRepository"], true, "a missing id counts as a fork");
        assert_eq!(l[1]["gitlab"]["sourceProjectId"], 8);
        assert!(l[1].get("headRepositoryOwner").is_none(), "no owner login on GitLab");
    }

    #[test]
    fn mergeable_and_merge_state_from_detailed_merge_status() {
        assert_eq!(merge_state(Some("mergeable"), false, false), ("MERGEABLE", "CLEAN", None));
        assert_eq!(merge_state(Some("conflict"), false, false), ("CONFLICTING", "DIRTY", None));
        assert_eq!(merge_state(Some("mergeable"), true, false).0, "CONFLICTING", "has_conflicts wins");
        assert_eq!(merge_state(Some("draft_status"), false, false).1, "DRAFT");
        assert_eq!(merge_state(Some("ci_still_running"), false, false).1, "UNSTABLE");
        assert_eq!(merge_state(Some("ci_must_pass"), false, false), ("MERGEABLE", "BLOCKED", None));
        assert_eq!(merge_state(Some("need_rebase"), false, false).1, "BLOCKED", "the list has no behind state on GitLab");
        for d in ["checking", "unchecked", "preparing", "approvals_syncing"] {
            assert_eq!(merge_state(Some(d), false, false), ("UNKNOWN", "UNKNOWN", None), "{d}");
        }
        assert_eq!(merge_state(None, false, false).0, "UNKNOWN", "missing is never MERGEABLE");
        assert_eq!(merge_state(Some("some_future_status"), false, false), ("UNKNOWN", "BLOCKED", None));
        assert_eq!(merge_state(Some("mergeable"), false, true).0, "UNKNOWN", "a rebase in progress");
        let l = list(&fx("list"), &Value::Null);
        assert_eq!((l[0]["mergeable"].as_str(), l[0]["mergeStateStatus"].as_str()), (Some("MERGEABLE"), Some("CLEAN")));
        assert_eq!((l[1]["mergeable"].as_str(), l[1]["mergeStateStatus"].as_str()), (Some("CONFLICTING"), Some("DIRTY")));
    }

    #[test]
    fn review_decision_only_what_merge_status_says() {
        assert_eq!(merge_state(Some("not_approved"), false, false).2, Some("REVIEW_REQUIRED"));
        assert_eq!(merge_state(Some("requested_changes"), false, false).2, Some("CHANGES_REQUESTED"));
        assert!(view().get("reviewDecision").is_none(), "no APPROVED invented");
    }

    #[test]
    fn labels_as_named_objects() {
        assert_eq!(detail()["labels"], json!([{ "name": "release" }]));
        assert_eq!(list(&fx("list"), &Value::Null)[0]["labels"], json!([{ "name": "frontend" }, { "name": "ux" }]));
    }

    #[test]
    fn changed_files_from_changes_count_and_no_additions() {
        let v = detail();
        assert_eq!(v["changedFiles"], 5);
        assert!(v.get("additions").is_none() && v.get("deletions").is_none(), "no invented line counts");
        let mut mr = fx("view");
        mr["changes_count"] = json!("1000+");
        assert_eq!(pr(&mr, None, None)["changedFiles"], "1000+");
    }

    #[test]
    fn detail_checks_are_the_head_pipeline_jobs() {
        let r = detail()["statusCheckRollup"].as_array().unwrap().clone();
        let by = |n: &str| r.iter().find(|c| c["name"] == n).unwrap().clone();
        assert_eq!(r.len(), 5);
        assert_eq!((by("build")["status"].as_str(), by("build")["conclusion"].as_str()), (Some("COMPLETED"), Some("SUCCESS")));
        assert_eq!(by("build")["completedAt"], "2026-12-03T10:02:07.000-03:00");
        assert_eq!(by("build")["detailsUrl"], "https://gitlab.example.com/group/project/-/jobs/70001");
        assert_eq!(by("lint")["conclusion"], "FAILURE");
        assert_eq!(by("audit")["conclusion"], "NEUTRAL", "allowed to fail: not failing");
        assert_eq!(by("e2e")["status"], "IN_PROGRESS");
        assert_eq!(by("deploy-review")["conclusion"], "NEUTRAL", "a manual job waits for a click");
    }

    #[test]
    fn view_checks_fall_back_to_the_head_pipeline() {
        let r = view()["statusCheckRollup"].clone();
        assert_eq!(r, json!([{ "__typename": "CheckRun", "name": "pipeline", "status": "IN_PROGRESS", "conclusion": null, "detailsUrl": "https://gitlab.example.com/group/project/-/pipelines/5001", "startedAt": "2026-12-03T10:01:05.000-03:00" }]));
        // ci get answered without jobs: still the head pipeline.
        assert_eq!(pr(&fx("view"), Some(&json!({ "jobs": [] })), None)["statusCheckRollup"], r);
    }

    #[test]
    fn running_merge_status_without_a_pipeline_is_a_pending_check() {
        let mut mr = fx("view");
        mr.as_object_mut().unwrap().remove("head_pipeline");
        let r = pr(&mr, None, None)["statusCheckRollup"].clone();
        assert_eq!(r[0]["status"], "IN_PROGRESS");
        mr["detailed_merge_status"] = json!("mergeable");
        assert!(pr(&mr, None, None).get("statusCheckRollup").is_none(), "no pipeline, no checks");
    }

    #[test]
    fn list_joins_one_pipeline_per_mr_on_its_sha_preferring_the_mr_ref() {
        let l = list(&fx("list"), &fx("ci-list"));
        // MR 41: pipelines 5003 (branch push, failed, newer) and 5002 (its MR ref, success).
        let c = &l[0]["statusCheckRollup"][0];
        assert_eq!(c["conclusion"], "SUCCESS");
        assert_eq!(c["detailsUrl"], "https://gitlab.example.com/group/project/-/pipelines/5002");
        assert!(l[1].get("statusCheckRollup").is_none(), "MR 42 has no pipeline of its head");
        let mut only_branch = fx("ci-list");
        only_branch.as_array_mut().unwrap().remove(1);
        assert_eq!(list(&fx("list"), &only_branch)[0]["statusCheckRollup"][0]["conclusion"], "FAILURE", "else the newest");
    }

    #[test]
    fn gitlab_facts_ride_on_the_record() {
        let v = detail();
        assert!(is_gitlab(&v));
        let g = &v["gitlab"];
        assert_eq!(g["detailedMergeStatus"], "ci_still_running");
        assert_eq!(g["divergedCommitsCount"], 2);
        assert_eq!(g["forceRemoveSourceBranch"], true);
        assert_eq!(g["squash"], false);
        assert_eq!(g["targetProjectId"], 7);
        assert_eq!(g["project"], json!({ "mergeMethod": "merge", "squashOption": "default_off" }));
        assert_eq!(pr(&fx("view"), None, Some(Err("403".into())))["gitlab"]["project"], json!({ "error": "403" }));
        assert!(!is_gitlab(&json!({ "number": 1 })));
    }

    #[test]
    fn runs_map_to_gh_run_words() {
        let rs: Vec<Value> = fx("ci-list").as_array().unwrap().iter().map(run).collect();
        assert_eq!(rs[0]["databaseId"], 5003);
        assert_eq!((rs[0]["status"].as_str(), rs[0]["conclusion"].as_str()), (Some("completed"), Some("failure")));
        assert_eq!(rs[0]["headBranch"], "feat/export");
        assert_eq!(rs[0]["headSha"], "1111111111111111111111111111111111111111");
        assert_eq!(rs[0]["event"], "push");
        assert_eq!(rs[0]["url"], "https://gitlab.example.com/group/project/-/pipelines/5003");
        assert_eq!(rs[0]["createdAt"], "2026-12-01T10:10:00.000-03:00");
        assert_eq!(rs[0]["workflowName"], "pipeline", "an unnamed pipeline");
        assert_eq!(rs[1]["headBranch"], "refs/merge-requests/41/head");
        assert_eq!(rs[2]["conclusion"], "cancelled");
        assert_eq!(rs[2]["workflowName"], "nightly");
        assert_eq!(rs[2]["gitlab"]["projectId"], 7);
        assert_eq!(run(&json!({ "id": 1, "status": "running" }))["status"], "in_progress");
        assert_eq!(run(&json!({ "id": 1, "status": "manual" }))["conclusion"], "");
    }

    #[test]
    fn job_statuses_cover_the_gitlab_set() {
        for (s, st, c) in [
            ("success", "COMPLETED", Some("SUCCESS")),
            ("failed", "COMPLETED", Some("FAILURE")),
            ("canceled", "COMPLETED", Some("CANCELLED")),
            ("skipped", "COMPLETED", Some("SKIPPED")),
            ("manual", "COMPLETED", Some("NEUTRAL")),
            ("running", "IN_PROGRESS", None),
            ("canceling", "IN_PROGRESS", None),
            ("pending", "QUEUED", None),
            ("created", "QUEUED", None),
            ("waiting_for_resource", "QUEUED", None),
            ("scheduled", "QUEUED", None),
        ] {
            assert_eq!(check_status(s, false), (st, c), "{s}");
        }
    }
}
