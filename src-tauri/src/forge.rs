//! Forge adapter: pull requests, checks and CI runs through the operator's own forge CLI:
//! GitHub's `gh` or GitLab's `glab` (self-hosted included). Colony never reads, stores or
//! relays a token: every call runs the CLI as the user, with the CLI's own login. Merges
//! never pass `--admin` or `--auto` (gh), and always pass `--auto-merge=false` (glab).
//!
//! `Provider` maps each operation to an argv (pure, unit-tested). The provider of a folder
//! is resolved once per call (ADR 2026-12-05 colony-forge-provider-layer point 1):
//! `git.provider` in `.cursor/agent-kit.config.json`, else the `origin` remote host
//! (`github.com` is GitHub, any other host is GitLab on that host), else GitHub. GitLab JSON
//! is mapped into the gh-shaped records every consumer reads in one place, `forge/gitlab.rs`
//! (point 4), so the merge gates in `hostreq.rs`, the worktree code and the frontend keep one
//! shape.
//! The first-run provider choice and its login check live in `forge/setup.rs` (p3).

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use crate::{gitops, kitconfig, tools, workspace, AppState};

mod gitlab;
pub mod setup;
pub use gitlab::is_gitlab;

const MAX_OUTPUT_BYTES: usize = 400 * 1024;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum MergeMethod {
    #[default]
    Squash,
    Merge,
    Rebase,
}

impl MergeMethod {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "squash" => Some(Self::Squash),
            "merge" => Some(Self::Merge),
            "rebase" => Some(Self::Rebase),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Squash => "squash",
            Self::Merge => "merge",
            Self::Rebase => "rebase",
        }
    }
}

/// One forge operation (what Colony may ask the forge CLI to do).
#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    AuthStatus,
    ListPrs,
    PrView(u64),
    /// The PR detail tab: `PrView` plus body, labels, checks and size.
    PrDetail(u64),
    PrChecks(u64),
    PrDiff(u64),
    PrWeb(u64),
    /// Merge, optionally only if the head is still this commit (`--match-head-commit`).
    Merge(u64, MergeMethod, Option<String>),
    Runs { branch: Option<String> },
    RunView(u64),
    RerunFailed(u64),
    /// Open a pull request. Colony builds every field (hostreq `pr_plan`); never `--web`,
    /// `--fill` or a draft toggle from the requester.
    PrCreate { base: String, head: String, title: String, body: String },
    /// Bring the base into the PR head on the forge (a merge, never `--rebase`); nothing is
    /// pushed from the operator's clone.
    PrUpdateBranch(u64),
    /// Close the PR, keeping its branch (never `--delete-branch`), so a reopen undoes it.
    PrClose(u64),
    /// GitLab only (`rebase-branch`): rebase the MR's source branch onto its target on the
    /// forge. GitHub has no arm (its `update-branch` is a merge, never a rebase).
    PrRebase(u64),
    /// GitLab only: the MR's head pipeline with its jobs (`ci get --merge-request <iid>`).
    PrPipeline(u64),
    /// GitLab only: the pipelines of one head commit (MR pipelines run on
    /// `refs/merge-requests/<iid>/head`, so a branch filter misses them).
    RunsAt { sha: String },
    /// GitLab only: the recent pipelines, joined on each MR's head commit for the list checks.
    RecentPipelines,
    /// GitLab only: the project's merge settings (`glab api projects/<id>`, numeric id).
    Project(u64),
    /// GitLab only: retry the failed and canceled jobs of one pipeline (both ids numeric; the
    /// API path is built here, never taken from forge text).
    RetryPipeline { project: u64, pipeline: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    GitHub,
    GitLab,
}

const PR_LIST_FIELDS: &str = "number,title,headRefName,baseRefName,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,url,author,createdAt,isCrossRepository";
const PR_VIEW_FIELDS: &str = "number,title,state,headRefName,headRefOid,baseRefName,isDraft,mergeable,mergeStateStatus,reviewDecision,url,author,isCrossRepository,headRepositoryOwner";
const PR_DETAIL_FIELDS: &str = "number,title,body,state,headRefName,headRefOid,baseRefName,isDraft,mergeable,mergeStateStatus,reviewDecision,url,author,labels,createdAt,isCrossRepository,headRepositoryOwner,statusCheckRollup,additions,deletions,changedFiles";
const RUN_FIELDS: &str = "databaseId,displayTitle,workflowName,headBranch,headSha,event,status,conclusion,createdAt,url";

impl Provider {
    pub fn bin_name(self) -> &'static str {
        match self {
            Self::GitHub => "gh",
            Self::GitLab => "glab",
        }
    }

    fn override_env(self) -> &'static str {
        match self {
            Self::GitHub => "COLONY_GH_BIN",
            Self::GitLab => "COLONY_GLAB_BIN",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::GitHub => "github",
            Self::GitLab => "gitlab",
        }
    }

    /// The non-interactive environment of every spawn. glab sends usage data to the instance
    /// by default: `GLAB_SEND_TELEMETRY=false` keeps the no-telemetry promise.
    pub fn env(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::GitHub => &[("GH_PROMPT_DISABLED", "1"), ("GH_NO_UPDATE_NOTIFIER", "1"), ("NO_COLOR", "1")],
            Self::GitLab => &[("GLAB_SEND_TELEMETRY", "false"), ("GLAB_NO_PROMPT", "1"), ("GLAB_CHECK_UPDATE", "false"), ("GLAB_SHOW_WHATS_NEW", "false"), ("NO_COLOR", "1")],
        }
    }

    /// The exact login command the panel shows (never a token, never `gitlab.com` assumed).
    pub fn login_command(self, host: Option<&str>) -> String {
        match (self, host) {
            (Self::GitHub, _) => "gh auth login".into(),
            (Self::GitLab, Some(h)) => format!("glab auth login --hostname {h}"),
            (Self::GitLab, None) => "glab auth login".into(),
        }
    }

    /// Why the CLI could not be found.
    pub fn missing(self, host: Option<&str>) -> String {
        match self {
            Self::GitHub => "gh (GitHub CLI) not found on PATH: install it and run gh auth login".into(),
            Self::GitLab => format!("glab (GitLab CLI) not found on PATH: install it and run {}", self.login_command(host)),
        }
    }

    /// The CLI argv for `op` (pure, unit-tested).
    pub fn argv(self, op: &Op) -> Vec<String> {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        match self {
            Self::GitHub => match op {
                Op::AuthStatus => v(&["auth", "status"]),
                Op::ListPrs => v(&["pr", "list", "--state", "open", "--limit", "50", "--json", PR_LIST_FIELDS]),
                Op::PrView(n) => v(&["pr", "view", &n.to_string(), "--json", PR_VIEW_FIELDS]),
                Op::PrDetail(n) => v(&["pr", "view", &n.to_string(), "--json", PR_DETAIL_FIELDS]),
                Op::PrChecks(n) => v(&["pr", "checks", &n.to_string()]),
                Op::PrDiff(n) => v(&["pr", "diff", &n.to_string()]),
                Op::PrWeb(n) => v(&["pr", "view", &n.to_string(), "--web"]),
                Op::Merge(n, m, head) => {
                    let mut a = v(&["pr", "merge", &n.to_string(), &format!("--{}", m.as_str())]);
                    if let Some(h) = head.as_deref().filter(|h| h.len() == 40 && h.bytes().all(|c| c.is_ascii_hexdigit())) {
                        a.extend(["--match-head-commit".to_string(), h.to_string()]);
                    }
                    a
                }
                Op::Runs { branch } => {
                    let mut a = v(&["run", "list", "--limit", "30", "--json", RUN_FIELDS]);
                    if let Some(b) = branch {
                        a.extend(["--branch".to_string(), b.clone()]);
                    }
                    a
                }
                Op::RunView(id) => v(&["run", "view", &id.to_string(), "--json", RUN_FIELDS]),
                Op::RerunFailed(id) => v(&["run", "rerun", &id.to_string(), "--failed"]),
                Op::PrCreate { base, head, title, body } => v(&["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body]),
                Op::PrUpdateBranch(n) => v(&["pr", "update-branch", &n.to_string()]),
                Op::PrClose(n) => v(&["pr", "close", &n.to_string()]),
                // GitLab-only operations: no gh argv (an empty argv is refused before a spawn).
                Op::PrRebase(_) | Op::PrPipeline(_) | Op::RunsAt { .. } | Op::RecentPipelines | Op::Project(_) | Op::RetryPipeline { .. } => Vec::new(),
            },
            Self::GitLab => gitlab::argv(op),
        }
    }

    /// Why `op` has no argv on this provider.
    fn unsupported(self, op: &Op) -> String {
        match (self, op) {
            (Self::GitLab, Op::PrUpdateBranch(_)) => "update-branch is GitHub-only (a merge of the base into the head): GitLab has no merge-based equivalent. Use rebase-branch (its own card, typed yes)".into(),
            (Self::GitHub, Op::PrRebase(_)) => "rebase-branch is GitLab-only: on GitHub, update-branch merges the base into the head".into(),
            (p, op) => format!("{op:?} is not available through {} (or its arguments are not valid)", p.bin_name()),
        }
    }
}

/// The provider of a folder and where it came from (ADR 2026-12-05 point 1).
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub provider: Provider,
    /// The `origin` remote host (GitLab's host always comes from there; glab resolves it from
    /// the working directory too). None: no origin, or a local path.
    pub host: Option<String>,
    /// Shown in the panel: no remote found, or the config and the remote disagree.
    pub hint: Option<String>,
}

/// The host of a git remote URL (`https://host/...`, `ssh://user@host:port/...`,
/// `user@host:path`). None for a local path or `file://`, and for anything that is not a
/// plain host name.
pub fn remote_host(url: &str) -> Option<String> {
    let url = url.trim();
    let host = if let Some((scheme, rest)) = url.split_once("://") {
        if scheme.eq_ignore_ascii_case("file") {
            return None;
        }
        let authority = rest.split('/').next().unwrap_or_default();
        let authority = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        authority.split(':').next().unwrap_or_default()
    } else {
        // scp-like syntax: a colon before any slash (git's own rule); else a local path.
        let colon = url.find(':')?;
        // `<transport>::<address>` (ext::, fd::) is a remote helper, not a host.
        if url[..colon].contains('/') || url.starts_with(['/', '.', '~']) || url[colon..].starts_with("::") {
            return None;
        }
        let h = &url[..colon];
        h.rsplit_once('@').map(|(_, h)| h).unwrap_or(h)
    };
    let host = host.to_ascii_lowercase();
    let ok = !host.is_empty() && host.len() <= 253 && !host.starts_with(['-', '.']) && host.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-' || c == b'_');
    ok.then_some(host)
}

fn github_host(host: &str) -> bool {
    matches!(host, "github.com" | "www.github.com" | "ssh.github.com")
}

/// Provider resolution (pure, unit-tested): `config` is `git.provider` from
/// `.cursor/agent-kit.config.json`, `remote` the `origin` URL (None: no origin).
pub fn resolve(config: Option<&str>, remote: Option<&str>) -> Resolved {
    let host = remote.and_then(remote_host);
    let from_remote = host.as_deref().map(|h| if github_host(h) { Provider::GitHub } else { Provider::GitLab });
    let from_config = match config.map(str::trim) {
        Some("github") => Some(Provider::GitHub),
        Some("gitlab") => Some(Provider::GitLab),
        _ => None,
    };
    let mut hints: Vec<String> = Vec::new();
    if let Some(c) = config.map(str::trim).filter(|c| !c.is_empty() && from_config.is_none()) {
        hints.push(format!("git.provider is {c:?} in .cursor/agent-kit.config.json: Colony's forge views support github and gitlab only"));
    }
    if remote.is_none() {
        hints.push("No origin remote found".into());
    }
    let provider = match (from_config, from_remote) {
        (Some(c), Some(r)) if c != r => {
            hints.push(format!("git.provider says {} but the origin host {} looks like {}: using {} (the config wins)", c.as_str(), host.as_deref().unwrap_or("?"), r.as_str(), c.as_str()));
            c
        }
        (Some(c), _) => c,
        (None, Some(r)) => r,
        // No origin, or a local path (a scratch clone): GitHub, as before.
        (None, None) => Provider::GitHub,
    };
    if remote.is_none() && from_config.is_none() {
        hints.push("assuming GitHub".into());
    }
    Resolved { provider, host, hint: (!hints.is_empty()).then(|| hints.join("; ")) }
}

/// What the repository's `.cursor/agent-kit.config.json` says about `git.provider`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ConfigProvider {
    /// No file (or no `.cursor` folder).
    NoFile,
    /// A refused symlink, an unreadable file, invalid JSON, or a non-string `git.provider`.
    Unusable,
    /// The file parses and has no `git.provider` (or `null`): the first-run choice.
    Absent,
    Set(String),
}

pub(crate) fn config_state(top: &Path) -> ConfigProvider {
    let Ok((file, _)) = kitconfig::resolve(top) else { return ConfigProvider::Unusable };
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ConfigProvider::NoFile,
        Err(_) => return ConfigProvider::Unusable,
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return ConfigProvider::Unusable };
    if !v.is_object() {
        return ConfigProvider::Unusable;
    }
    match v.pointer("/git/provider") {
        None | Some(Value::Null) => ConfigProvider::Absent,
        Some(Value::String(s)) => ConfigProvider::Set(s.clone()),
        Some(_) => ConfigProvider::Unusable,
    }
}

/// `git.provider` from the repository's `.cursor/agent-kit.config.json` (refused symlinks
/// and unreadable files count as absent).
fn config_provider(top: &Path) -> Option<String> {
    match config_state(top) {
        ConfigProvider::Set(s) => Some(s),
        _ => None,
    }
}

/// The repository top of `cwd` and its `origin` URL: the inputs of `resolve`.
pub(crate) fn repo_inputs(cwd: &Path) -> (PathBuf, Option<String>) {
    let top = gitops::git(cwd, &["rev-parse", "--show-toplevel"]).map(|t| PathBuf::from(t.trim())).unwrap_or_else(|_| cwd.to_path_buf());
    // `remote get-url` applies url.<base>.insteadOf rewrites, as gh and glab see the URL.
    let remote = gitops::git(cwd, &["remote", "get-url", "origin"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    (top, remote)
}

/// Resolve the provider of the repository that holds `cwd`.
pub fn resolve_dir(cwd: &Path) -> Resolved {
    let (top, remote) = repo_inputs(cwd);
    resolve(config_provider(&top).as_deref(), remote.as_deref())
}

/// The forge CLI found on PATH (or through `COLONY_GH_BIN` / `COLONY_GLAB_BIN`).
pub struct Forge {
    pub provider: Provider,
    pub bin: PathBuf,
}

/// Result of one CLI call: the exit status and everything it printed.
pub struct Output {
    pub ok: bool,
    pub text: String,
}

impl Forge {
    /// The forge CLI for the repository that holds `cwd`.
    pub fn detect(cwd: &Path) -> Result<Forge, String> {
        Self::for_resolved(resolve_dir(cwd))
    }

    fn for_resolved(r: Resolved) -> Result<Forge, String> {
        let p = r.provider;
        match tools::find_bin(p.bin_name(), Some(p.override_env())) {
            Some(bin) => Ok(Forge { provider: p, bin }),
            None => Err(p.missing(r.host.as_deref())),
        }
    }

    fn output(&self, cwd: &Path, op: &Op) -> Result<std::process::Output, String> {
        let argv = self.provider.argv(op);
        if argv.is_empty() {
            return Err(self.provider.unsupported(op));
        }
        Command::new(&self.bin)
            .args(argv)
            .current_dir(cwd)
            .envs(self.provider.env().iter().copied())
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("{} failed to start: {e}", self.bin.display()))
    }

    pub fn exec(&self, cwd: &Path, op: &Op) -> Result<Output, String> {
        let out = self.output(cwd, op)?;
        let mut text = String::from_utf8_lossy(&out.stdout).to_string();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        if text.len() > MAX_OUTPUT_BYTES {
            let mut cut = MAX_OUTPUT_BYTES;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.truncate(cut);
            text.push_str("\n... (output truncated)\n");
        }
        Ok(Output { ok: out.status.success(), text })
    }

    /// Run `op` and require success.
    pub fn run(&self, cwd: &Path, op: &Op) -> Result<String, String> {
        if self.provider == Provider::GitLab {
            if let Some(r) = gitlab::run_special(self, cwd, op) {
                return r;
            }
        }
        let o = self.exec(cwd, op)?;
        if o.ok {
            Ok(o.text)
        } else {
            Err(format!("{} {} failed:\n{}", self.provider.bin_name(), self.provider.argv(op).join(" "), o.text.trim()))
        }
    }

    /// Run a JSON operation and parse its stdout. On GitLab the answer is normalized into the
    /// gh shape (one or more glab calls per operation: `forge/gitlab.rs`).
    pub fn json(&self, cwd: &Path, op: &Op) -> Result<Value, String> {
        match self.provider {
            Provider::GitHub => self.raw_json(cwd, op),
            Provider::GitLab => gitlab::fetch(self, cwd, op),
        }
    }

    /// One CLI call's JSON as the CLI printed it.
    fn raw_json(&self, cwd: &Path, op: &Op) -> Result<Value, String> {
        let out = self.output(cwd, op)?;
        if !out.status.success() {
            return Err(format!(
                "{} {} failed:\n{}",
                self.provider.bin_name(),
                self.provider.argv(op).join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        serde_json::from_slice(&out.stdout).map_err(|e| format!("Unexpected {} output: {e}", self.provider.bin_name()))
    }

    /// `gh pr checks` exits non-zero while checks are pending or failing: keep its text. glab
    /// (`ci get --merge-request`) exits 1 when the MR has no pipeline; its exit code while a
    /// pipeline runs is not relied on either: the text is kept whatever the status.
    pub fn checks_text(&self, cwd: &Path, pr: u64) -> String {
        match self.exec(cwd, &Op::PrChecks(pr)) {
            Ok(o) => o.text.trim().to_string(),
            Err(e) => e,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgeStatus {
    provider: String,
    /// The CLI binary, `None` when it is not installed.
    bin: Option<String>,
    authenticated: bool,
    detail: String,
    /// The `origin` host (GitLab's instance), when there is one.
    host: Option<String>,
    /// No remote found, or the config and the remote disagree.
    hint: Option<String>,
    /// The exact command that logs the CLI in (`gh auth login`, `glab auth login --hostname <host>`).
    login: String,
}

fn root(state: &State<'_, AppState>) -> Result<PathBuf, String> {
    workspace::workspace_root(state)
}

/// Is the forge CLI installed and logged in? Never an error: the UI shows the state.
#[tauri::command(async)]
pub fn forge_status(state: State<'_, AppState>) -> ForgeStatus {
    let cwd = root(&state).unwrap_or_else(|_| PathBuf::from("/"));
    status_of(&cwd, resolve_dir(&cwd))
}

fn status_of(cwd: &Path, r: Resolved) -> ForgeStatus {
    let (provider, host, hint) = (r.provider, r.host.clone(), r.hint.clone());
    let login = provider.login_command(host.as_deref());
    let forge = match Forge::for_resolved(r) {
        Ok(f) => f,
        Err(detail) => return ForgeStatus { provider: provider.as_str().into(), bin: None, authenticated: false, detail, host, hint, login },
    };
    let (authenticated, detail) = match forge.exec(cwd, &Op::AuthStatus) {
        Ok(o) => (o.ok, o.text.trim().to_string()),
        Err(e) => (false, e),
    };
    ForgeStatus { provider: provider.as_str().into(), bin: Some(forge.bin.display().to_string()), authenticated, detail, host, hint, login }
}

#[tauri::command(async)]
pub fn forge_prs(state: State<'_, AppState>) -> Result<Value, String> {
    let root = root(&state)?;
    Forge::detect(&root)?.json(&root, &Op::ListPrs)
}

/// The PR detail tab's data (Conversation, Checks, merge box).
#[tauri::command(async)]
pub fn forge_pr_detail(state: State<'_, AppState>, number: u64) -> Result<Value, String> {
    let root = root(&state)?;
    Forge::detect(&root)?.json(&root, &Op::PrDetail(number))
}

/// The PR detail tab's Files: `gh pr diff` / `glab mr diff --raw`.
#[tauri::command(async)]
pub fn forge_pr_diff(state: State<'_, AppState>, number: u64) -> Result<String, String> {
    let root = root(&state)?;
    Forge::detect(&root)?.run(&root, &Op::PrDiff(number))
}

/// The merge box's promote preflight: `agent-kit promote rules --base <base> --json` (kit #1418;
/// advisory, read-only: the base branch rules the kit does not model).
#[tauri::command(async)]
pub fn kit_promote_rules(state: State<'_, AppState>, base: String) -> Result<Value, String> {
    if !crate::hostreq::valid_branch(&base) {
        return Err(format!("Not a branch name: {base}"));
    }
    let root = root(&state)?;
    gitlab_not_yet(&root, "agent-kit promote rules")?;
    promote_json(crate::conflicts::kit(&root, &["promote", "rules", "--base", &base, "--json"])?)
}

/// After a promote merged from its card: `agent-kit promote wait --pr <n> --json` (kit #1417;
/// read-only, bounded) until the forge reports it merged or closed.
#[tauri::command(async)]
pub fn kit_promote_wait(state: State<'_, AppState>, number: u64) -> Result<Value, String> {
    if number == 0 {
        return Err("No PR number".into());
    }
    let root = root(&state)?;
    gitlab_not_yet(&root, "agent-kit promote wait")?;
    promote_json(crate::conflicts::kit(&root, &["promote", "wait", "--pr", &number.to_string(), "--cap-minutes", "10", "--json"])?)
}

/// The kit's promote helpers call `gh` (ADR 2026-12-05 point 11): on a GitLab workspace they
/// say so instead of failing with gh's error.
fn gitlab_not_yet(root: &Path, what: &str) -> Result<(), String> {
    match resolve_dir(root).provider {
        Provider::GitLab => Err(format!("{what}: not available on GitLab yet (the kit reads GitHub branch rules through gh)")),
        Provider::GitHub => Ok(()),
    }
}

/// The kit's JSON, or a clear note when the engine predates `agent-kit promote`.
fn promote_json(out: std::process::Output) -> Result<Value, String> {
    crate::conflicts::kit_json(&out).map_err(|e| if e.contains("agent-kit conflicts") { "This engine has no `agent-kit promote` (kit #1417/#1418): update it in Settings → Engine…, or check the base branch rules on the forge".into() } else { e })
}

/// Recent workflow runs, optionally only those of `branch`.
#[tauri::command(async)]
pub fn forge_runs(state: State<'_, AppState>, branch: Option<String>) -> Result<Value, String> {
    let branch = branch.map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
    if let Some(b) = &branch {
        if !crate::hostreq::valid_branch(b) {
            return Err(format!("Not a branch name: {b}"));
        }
    }
    let root = root(&state)?;
    Forge::detect(&root)?.json(&root, &Op::Runs { branch })
}

/// The operator's own click in the CI/CD tab: rerun the failed jobs of one run.
#[tauri::command(async)]
pub fn forge_rerun_failed(state: State<'_, AppState>, run_id: u64) -> Result<String, String> {
    let root = root(&state)?;
    Forge::detect(&root)?.run(&root, &Op::RerunFailed(run_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_argv_never_admin_or_auto() {
        for m in [MergeMethod::Squash, MergeMethod::Merge, MergeMethod::Rebase] {
            let a = Provider::GitHub.argv(&Op::Merge(12, m, None));
            assert_eq!(a, vec!["pr".to_string(), "merge".into(), "12".into(), format!("--{}", m.as_str())]);
            let oid = "0123456789abcdef0123456789abcdef01234567";
            let p = Provider::GitHub.argv(&Op::Merge(12, m, Some(oid.into())));
            assert_eq!(&p[4..], ["--match-head-commit", oid]);
            assert_eq!(Provider::GitHub.argv(&Op::Merge(12, m, Some("--admin".into()))).len(), 4, "a non-sha head is dropped");
            assert!(!a.iter().any(|x| x == "--admin" || x == "--auto"));
        }
    }

    #[test]
    fn list_and_rerun_argv() {
        let a = Provider::GitHub.argv(&Op::ListPrs);
        assert_eq!(&a[..2], ["pr", "list"]);
        assert!(a.contains(&PR_LIST_FIELDS.to_string()));
        assert_eq!(Provider::GitHub.argv(&Op::RerunFailed(99)), ["run", "rerun", "99", "--failed"]);
        let r = Provider::GitHub.argv(&Op::Runs { branch: Some("feat/x".into()) });
        assert_eq!(&r[r.len() - 2..], ["--branch", "feat/x"]);
    }

    #[test]
    fn pr_create_argv_is_fixed_fields_only() {
        let a = Provider::GitHub.argv(&Op::PrCreate { base: "main".into(), head: "staging".into(), title: "T; rm -rf /".into(), body: "$(x)".into() });
        assert_eq!(a, ["pr", "create", "--base", "main", "--head", "staging", "--title", "T; rm -rf /", "--body", "$(x)"]);
        assert!(!a.iter().any(|x| x == "--web" || x == "--fill" || x == "--draft"));
    }

    #[test]
    fn pr_detail_argv_reads_body_labels_and_checks() {
        let a = Provider::GitHub.argv(&Op::PrDetail(4));
        assert_eq!(&a[..4], ["pr", "view", "4", "--json"]);
        for f in ["body", "labels", "statusCheckRollup", "headRefOid", "mergeStateStatus"] {
            assert!(a[4].split(',').any(|x| x == f), "{f}");
        }
    }

    #[test]
    fn update_branch_and_close_argv_are_fixed() {
        let u = Provider::GitHub.argv(&Op::PrUpdateBranch(5));
        assert_eq!(u, ["pr", "update-branch", "5"]);
        assert!(!u.iter().any(|x| x == "--rebase"));
        let c = Provider::GitHub.argv(&Op::PrClose(5));
        assert_eq!(c, ["pr", "close", "5"]);
        assert!(!c.iter().any(|x| x == "--delete-branch" || x == "-d"));
    }

    // ---- GitLab (ADR 2026-12-05 colony-forge-provider-layer) ----

    const OID: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn gitlab_merge_argv_never_auto_merge_or_admin() {
        for m in [MergeMethod::Squash, MergeMethod::Merge, MergeMethod::Rebase] {
            for head in [None, Some(OID.to_string()), Some("--admin".to_string())] {
                let a = Provider::GitLab.argv(&Op::Merge(12, m, head.clone()));
                assert_eq!(&a[..5], ["mr", "merge", "12", "--yes", "--auto-merge=false"], "{m:?} {head:?}");
                assert!(a.iter().any(|x| x == "--yes") && a.iter().any(|x| x == "--auto-merge=false"));
                for bad in ["--admin", "--auto", "--auto-merge", "--auto-merge=true", "--rebase", "-r", "-d", "--remove-source-branch", "--skip-ci"] {
                    assert!(!a.iter().any(|x| x == bad), "{bad} in {a:?}");
                }
                assert_eq!(a.iter().any(|x| x == "--squash"), m == MergeMethod::Squash, "squash only for the squash method");
                match head.as_deref() {
                    Some(OID) => assert_eq!(&a[a.len() - 2..], ["--sha", OID]),
                    _ => assert!(!a.iter().any(|x| x == "--sha"), "a non-sha head is dropped"),
                }
            }
        }
    }

    #[test]
    fn gitlab_argv_per_operation() {
        let g = |op: Op| Provider::GitLab.argv(&op);
        assert_eq!(g(Op::AuthStatus), ["auth", "status"]);
        assert_eq!(g(Op::ListPrs), ["mr", "list", "-P", "50", "-F", "json"]);
        assert!(!g(Op::ListPrs).iter().any(|x| x == "--state" || x == "--limit"), "glab rejects both");
        assert_eq!(g(Op::PrView(7)), ["mr", "view", "7", "-F", "json"]);
        assert_eq!(g(Op::PrDetail(7)), ["mr", "view", "7", "-F", "json"]);
        assert_eq!(g(Op::PrPipeline(7)), ["ci", "get", "--merge-request", "7", "-F", "json"]);
        assert_eq!(g(Op::PrChecks(7)), ["ci", "get", "--merge-request", "7"]);
        assert_eq!(g(Op::PrDiff(7)), ["mr", "diff", "7", "--raw"]);
        assert_eq!(g(Op::PrWeb(7)), ["mr", "view", "7", "--web"]);
        assert_eq!(g(Op::Runs { branch: None }), ["ci", "list", "-P", "30", "-F", "json"]);
        assert_eq!(g(Op::Runs { branch: Some("feat/x".into()) }), ["ci", "list", "-P", "30", "-F", "json", "--ref", "feat/x"]);
        assert_eq!(g(Op::RunsAt { sha: OID.into() }), ["ci", "list", "-P", "30", "-F", "json", "--sha", OID]);
        assert_eq!(g(Op::RecentPipelines), ["ci", "list", "-P", "100", "-F", "json"]);
        assert_eq!(g(Op::RunView(5003)), ["ci", "get", "-p", "5003", "-F", "json"]);
        assert_eq!(g(Op::RetryPipeline { project: 7, pipeline: 5003 }), ["api", "--method", "POST", "projects/7/pipelines/5003/retry"]);
        assert_eq!(g(Op::Project(7)), ["api", "projects/7"]);
        assert_eq!(g(Op::PrRebase(7)), ["mr", "rebase", "7"]);
        assert!(!g(Op::PrRebase(7)).iter().any(|x| x == "--skip-ci"));
        assert_eq!(g(Op::PrClose(7)), ["mr", "close", "7"]);
        let c = g(Op::PrCreate { base: "main".into(), head: "staging".into(), title: "T; rm -rf /".into(), body: "$(x)".into() });
        assert_eq!(c, ["mr", "create", "--source-branch", "staging", "--target-branch", "main", "--title", "T; rm -rf /", "--description", "$(x)", "--yes", "--push=false", "--remove-source-branch=false"]);
        assert!(c.iter().any(|x| x == "--remove-source-branch=false"), "a Colony MR never inherits delete-source-branch");
        for bad in ["--fill", "-f", "--web", "-w", "--draft", "--auto-merge", "--remove-source-branch", "--remove-source-branch=true", "-d"] {
            assert!(!c.iter().any(|x| x == bad), "{bad}");
        }
    }

    #[test]
    fn provider_only_operations_have_no_argv_on_the_other_forge() {
        // An empty argv is refused before a spawn (Forge::output).
        for op in [Op::PrRebase(1), Op::PrPipeline(1), Op::RunsAt { sha: OID.into() }, Op::RecentPipelines, Op::Project(1), Op::RetryPipeline { project: 1, pipeline: 2 }] {
            assert!(Provider::GitHub.argv(&op).is_empty(), "{op:?}");
        }
        for op in [Op::PrUpdateBranch(1), Op::RerunFailed(1), Op::RunsAt { sha: "main".into() }, Op::RetryPipeline { project: 0, pipeline: 2 }, Op::Project(0)] {
            assert!(Provider::GitLab.argv(&op).is_empty(), "{op:?}");
        }
        assert!(Provider::GitLab.unsupported(&Op::PrUpdateBranch(1)).contains("rebase-branch"));
        assert!(Provider::GitHub.unsupported(&Op::PrRebase(1)).contains("GitLab-only"));
    }

    #[test]
    fn spawn_env_turns_glab_telemetry_and_prompts_off() {
        let env = Provider::GitLab.env();
        for kv in [("GLAB_SEND_TELEMETRY", "false"), ("GLAB_NO_PROMPT", "1"), ("GLAB_CHECK_UPDATE", "false"), ("GLAB_SHOW_WHATS_NEW", "false"), ("NO_COLOR", "1")] {
            assert!(env.contains(&kv), "{kv:?}");
        }
        assert_eq!(Provider::GitHub.env(), &[("GH_PROMPT_DISABLED", "1"), ("GH_NO_UPDATE_NOTIFIER", "1"), ("NO_COLOR", "1")]);
        assert_eq!((Provider::GitLab.bin_name(), Provider::GitLab.override_env()), ("glab", "COLONY_GLAB_BIN"));
    }

    #[test]
    fn login_and_missing_hints_name_the_exact_command() {
        assert_eq!(Provider::GitLab.login_command(Some("gitlab.example.com")), "glab auth login --hostname gitlab.example.com");
        assert_eq!(Provider::GitLab.login_command(None), "glab auth login", "never assumes gitlab.com");
        assert_eq!(Provider::GitHub.login_command(Some("github.com")), "gh auth login");
        assert!(Provider::GitLab.missing(Some("gitlab.example.com")).ends_with("glab auth login --hostname gitlab.example.com"));
        assert_eq!(Provider::GitHub.missing(None), "gh (GitHub CLI) not found on PATH: install it and run gh auth login");
    }

    #[test]
    fn remote_hosts() {
        for (url, host) in [
            ("https://github.com/o/r.git", Some("github.com")),
            ("git@github.com:o/r.git", Some("github.com")),
            ("ssh://git@gitlab.example.com:2222/g/r.git", Some("gitlab.example.com")),
            ("git@gitlab.example.com:g/sub/r.git", Some("gitlab.example.com")),
            ("https://user@GitLab.Example.com/g/r", Some("gitlab.example.com")),
            ("/srv/git/r.git", None),
            ("../r.git", None),
            ("file:///srv/git/r.git", None),
            ("./dir:with/colon", None),
            ("https://bad host/x", None),
            ("ext::sh -c x", None),
        ] {
            assert_eq!(remote_host(url).as_deref(), host, "{url}");
        }
    }

    #[test]
    fn provider_resolution_order() {
        let gh = Some("https://github.com/o/r.git");
        let gl = Some("git@gitlab.example.com:g/r.git");
        // (b) the origin host decides without a config.
        assert_eq!(resolve(None, gh), Resolved { provider: Provider::GitHub, host: Some("github.com".into()), hint: None });
        assert_eq!(resolve(None, gl), Resolved { provider: Provider::GitLab, host: Some("gitlab.example.com".into()), hint: None });
        // (a) the config wins; a mismatch is a hint.
        assert_eq!(resolve(Some("gitlab"), gl).provider, Provider::GitLab);
        assert_eq!(resolve(Some("gitlab"), gl).hint, None);
        let m = resolve(Some("gitlab"), gh);
        assert_eq!(m.provider, Provider::GitLab);
        assert!(m.hint.unwrap().contains("the config wins"));
        assert_eq!(resolve(Some("github"), gl).provider, Provider::GitHub);
        // An unsupported provider falls back to the remote, with a hint.
        let b = resolve(Some("bitbucket"), gl);
        assert_eq!(b.provider, Provider::GitLab);
        assert!(b.hint.unwrap().contains("bitbucket"));
        // (c) no origin: GitHub, and the panel says so.
        let n = resolve(None, None);
        assert_eq!(n.provider, Provider::GitHub);
        assert!(n.hint.unwrap().contains("No origin remote"));
        assert_eq!(resolve(Some("gitlab"), None).provider, Provider::GitLab);
        // A local-path origin (scratch clones, the smoke, the tests) stays GitHub, silently.
        for local in ["/tmp/origin.git", "file:///tmp/origin.git", "../origin.git"] {
            assert_eq!(resolve(None, Some(local)), Resolved { provider: Provider::GitHub, host: None, hint: None }, "{local}");
        }
    }

    #[test]
    fn resolves_a_repository_from_its_config_and_origin() {
        let dir = crate::hostreq::test_dir("forge-resolve");
        let g = |args: &[&str]| gitops::git(&dir, args).unwrap();
        g(&["init", "-q", "-b", "main"]);
        assert_eq!(resolve_dir(&dir).provider, Provider::GitHub);
        g(&["remote", "add", "origin", "git@gitlab.example.com:g/r.git"]);
        assert_eq!(resolve_dir(&dir), Resolved { provider: Provider::GitLab, host: Some("gitlab.example.com".into()), hint: None });
        g(&["remote", "set-url", "origin", "https://github.com/o/r.git"]);
        std::fs::create_dir_all(dir.join(".cursor")).unwrap();
        std::fs::write(dir.join(".cursor/agent-kit.config.json"), r#"{"git":{"provider":"gitlab","providerKind":"gitlab-self-hosted"}}"#).unwrap();
        let r = resolve_dir(&dir.join(".cursor"));
        assert_eq!(r.provider, Provider::GitLab, "read from the repository top");
        assert!(r.hint.is_some());
        // An insteadOf shorthand resolves through the rewrite, as the forge CLI sees it.
        std::fs::remove_file(dir.join(".cursor/agent-kit.config.json")).unwrap();
        g(&["config", "url.https://github.com/.insteadOf", "gh:"]);
        g(&["remote", "set-url", "origin", "gh:o/r.git"]);
        assert_eq!(resolve_dir(&dir), Resolved { provider: Provider::GitHub, host: Some("github.com".into()), hint: None });
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// End to end through the fixture CLI: every glab spawn has telemetry off, and the
    /// fetch-and-normalize step returns gh-shaped records.
    #[test]
    fn fake_glab_end_to_end() {
        let dir = crate::hostreq::test_dir("fake-glab");
        let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../packaging/smoke/fake-glab.sh").canonicalize().unwrap();
        let f = Forge { provider: Provider::GitLab, bin };
        let prs = f.json(&dir, &Op::ListPrs).unwrap();
        assert_eq!(prs.as_array().unwrap().len(), 3);
        assert_eq!(prs[0]["number"], 41);
        assert_eq!(prs[0]["statusCheckRollup"][0]["conclusion"], "SUCCESS", "joined on the head sha, MR ref first");
        assert_eq!(prs[1]["isCrossRepository"], true);
        assert_eq!(prs[2]["statusCheckRollup"][0]["status"], "IN_PROGRESS");
        let v = f.json(&dir, &Op::PrView(44)).unwrap();
        assert_eq!((v["headRefName"].as_str(), v["baseRefName"].as_str()), (Some("staging"), Some("main")));
        assert_eq!(v["gitlab"]["project"]["mergeMethod"], "merge", "a promote view carries the project settings");
        let d = f.json(&dir, &Op::PrDetail(41)).unwrap();
        assert_eq!(d["statusCheckRollup"].as_array().unwrap().len(), 2);
        assert_eq!(d["statusCheckRollup"][1]["conclusion"], "NEUTRAL");
        assert!(d["gitlab"].get("project").is_none(), "no project read for a squash MR");
        let runs = f.json(&dir, &Op::RunsAt { sha: "1111111111111111111111111111111111111111".into() }).unwrap();
        assert_eq!(runs[1]["conclusion"], "failure");
        assert!(f.run(&dir, &Op::RerunFailed(5003)).unwrap().contains("pending"));
        assert!(f.checks_text(&dir, 41).contains("Pipeline #5002"));
        assert!(f.run(&dir, &Op::PrUpdateBranch(41)).unwrap_err().contains("GitHub-only"));
        let proof = std::fs::read_to_string(dir.join("glab-proof.txt")).unwrap();
        let lines: Vec<&str> = proof.lines().collect();
        assert_eq!(
            lines,
            [
                "mr list -P 50 -F json",
                "ci list -P 100 -F json",
                "mr view 44 -F json",
                "api projects/7",
                "mr view 41 -F json",
                "ci get --merge-request 41 -F json",
                "ci list -P 30 -F json --sha 1111111111111111111111111111111111111111",
                "ci get -p 5003 -F json",
                "api --method POST projects/7/pipelines/5003/retry",
                "ci get --merge-request 41",
            ]
        );
        let env = std::fs::read_to_string(dir.join("glab-env.txt")).unwrap();
        assert_eq!(env.lines().count(), lines.len());
        assert!(env.lines().all(|l| l == "GLAB_SEND_TELEMETRY=false GLAB_NO_PROMPT=1 GLAB_CHECK_UPDATE=false GLAB_SHOW_WHATS_NEW=false NO_COLOR=1"), "{env}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_methods_parse() {
        assert_eq!(MergeMethod::parse("rebase"), Some(MergeMethod::Rebase));
        assert_eq!(MergeMethod::parse("--admin"), None);
        assert_eq!(MergeMethod::default(), MergeMethod::Squash);
    }
}
