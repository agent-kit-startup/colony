//! Terminal-tab launches the cockpit offers next to driver runs:
//!
//! - `interactive`: the unmodified vendor agent CLI (`claude` or `codex`) in a PTY tab in
//!   the opened folder, on the user's own login. Colony passes no credentials and reads
//!   none: the child inherits the environment exactly like the shell tab does. An optional
//!   first prompt is one allowlisted kit slash command plus an optional context string
//!   (e.g. `/run-plan <plan>`, `/backlog-add <goal typed by the user>`), passed as the CLI's
//!   own positional prompt argument, never through a shell. Instead of a prompt it may resume a saved
//!   session of the folder (chats.rs): `claude --resume <session uuid>`, the id checked
//!   as a UUID here before it reaches argv.
//! - `run-plan-all`: `agent-kit run-plan-all` in a PTY tab, the fallback for an engine whose
//!   driver protocol is below 1.2.0 (or unknown): such a kit has no driver mode for the
//!   queue runner, so its numbered-list gates are answered in that terminal. From 1.2.0 the
//!   queue starts as a driver run instead (agent.rs `queue_mode`, `agent_start` with
//!   command `run-plan-all`), and its gates reach the Inbox.
//!
//! The allowlist is the set of kit and factory command names compiled in here; the kit's
//! catalog can only narrow it for those names (catalog.rs: meta rows outside the factory
//! workspace). The one widening is a `project` row, a command file the opened folder added
//! itself: it runs as an interactive first prompt (operator reply of 2026-11-20, ADR amend
//! 2026-11-16 decision 6). Its name comes only from the catalog Rust read for that folder
//! (`set_project_run`), never from the page, it cannot reuse a compiled name, and it takes at
//! most one plain token after the slash. Repository text can therefore put a command in front
//! of the agent: that risk was accepted, and the paths below still refuse it. `/git-prod` and `/kit-prod` are interactive only: an interactive
//! tab may open with them (the page asks its native confirm first, and the routine's own gate
//! inside the session is the yes), while the driver (agent.rs `agent_start`), the queue
//! runner and every pre-answer path refuse them (ADR 2026-10-22 commands-catalog contract,
//! amend 2026-11-16 run with context).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::State;

use crate::{agent, chats, tools, workspace, AppState};

/// Slash commands a cockpit button may hand to an interactive agent as its first prompt:
/// every kit and factory command (kit `.cursor/commands/`, catalog 1.1.0). Each of them asks
/// its own questions in the interactive session (plan and backlog write gates, onboard Hard
/// Stop 3, the CRUD confirmations, the git staging and prod gates), answered there by the
/// user; Colony never answers or auto-applies them. Which rows the page offers is narrowed by
/// the catalog (catalog.rs `run`): meta rows only in the factory workspace. Project rows run
/// from a separate, per-folder set (`set_project_run`).
/// The reserved `agent-kit` refresh name is not a command row and stays out.
const PROMPT_SLASH: &[&str] = &[
    "agent-kit-onboard",
    "archive-plan",
    "backlog-add",
    "backlog-cancel",
    "backlog-delete",
    "backlog-edit",
    "cancel-plan",
    "context-status",
    "continue-plan",
    "cursor-update-awareness",
    "dashboard",
    "dashboard-broadcast",
    "dogfood",
    "field-report-resolve",
    "git-prod",
    "git-staging",
    "handoff",
    "hotfix",
    "kit-prod",
    "kit-staging",
    "plan-external-review",
    "plan-review-triage",
    "public-inbound-radar",
    "public-issue-triage",
    "qa",
    "resolve-conflicts",
    "review-pack",
    "run-plan",
    "run-plan-all",
    "run-plan-loop",
    "run-plan-orchestrated",
    "start-project",
    "summary",
    "tips",
    "update",
];

/// The run set before catalog 1.1.0 (Colony main 5bcf474). An older engine's catalog has no
/// `audience` field, so catalog.rs keeps this set for it ("missing fields = today's behavior").
pub const LEGACY_RUN: &[&str] = &[
    "run-plan",
    "continue-plan",
    "backlog-edit",
    "archive-plan",
    "backlog-cancel",
    "backlog-delete",
    "cancel-plan",
    "plan-review-triage",
    "field-report-resolve",
    "run-plan-all",
    "handoff",
    "summary",
    "agent-kit-onboard",
    "start-project",
    "backlog-add",
];

/// Production promote commands: an interactive tab only, never the driver, the queue runner
/// or a pre-answer, whatever the catalog says (the kit's `interactiveOnly` floor matches).
pub const INTERACTIVE_ONLY: &[&str] = &["git-prod", "kit-prod"];

/// Commands whose context is a goal the user typed (catalog `context: goal`): they take free
/// text after the slash. Every other command takes at most one plain token (a plan file, a
/// branch, a PR number, a SHA, an attention id), checked as before: those values come from
/// the repository or the forge, and a token cannot smuggle a second instruction.
pub const GOAL_CONTEXT: &[&str] = &["backlog-add", "dogfood", "hotfix", "qa", "start-project"];

/// Byte cap of a goal after `/name `.
pub const MAX_CONTEXT: usize = 4096;

/// The `project` command names the last catalog read reported as runnable, with the folder it
/// was read for. Only catalog.rs writes it, from the engine's own output for that folder.
static PROJECT_RUN: Mutex<Option<(PathBuf, Vec<String>)>> = Mutex::new(None);

/// A name a `project` row may run under: not a compiled kit or factory name (a project file
/// cannot stand in for one, nor for the prod floor) and not the reserved `agent-kit` refresh.
pub fn project_runnable(name: &str) -> bool {
    !PROMPT_SLASH.contains(&name) && !INTERACTIVE_ONLY.contains(&name) && name != "agent-kit"
}

/// Record the runnable `project` names of `root`'s catalog (an empty list clears them).
pub fn set_project_run(root: &Path, names: Vec<String>) {
    if let Ok(mut g) = PROJECT_RUN.lock() {
        *g = Some((root.to_path_buf(), names.into_iter().filter(|n| project_runnable(n)).collect()));
    }
}

/// The runnable `project` names recorded for `root`; none for another folder.
fn project_run(root: &Path) -> Vec<String> {
    match PROJECT_RUN.lock() {
        Ok(g) => g.as_ref().filter(|(r, _)| r == root).map(|(_, n)| n.clone()).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TermLaunch {
    pub argv: Vec<String>,
    pub label: String,
    /// The vendor CLI or kit binary that will run (shown in the tab tooltip).
    pub bin: String,
    pub note: String,
}

/// A slash name Colony may hand to an interactive agent (the command palette's "Run").
pub fn runnable(name: &str) -> bool {
    PROMPT_SLASH.contains(&name)
}

/// A slash name that runs only in an interactive tab (`/git-prod`, `/kit-prod`).
pub fn interactive_only(name: &str) -> bool {
    INTERACTIVE_ONLY.contains(&name)
}

/// Bidi overrides, isolates and zero-width marks: printable-looking text that can hide or
/// reorder what the user reads before the agent gets it.
fn invisible(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
}

/// The context string after `/name `: non-empty, at most `MAX_CONTEXT` bytes, printable text
/// with newlines allowed; no NUL, no other control character, no bidi or zero-width mark.
pub fn valid_context(a: &str) -> bool {
    !a.trim().is_empty() && a.len() <= MAX_CONTEXT && a.chars().all(|c| c == '\n' || !(c.is_control() || invisible(c)))
}

/// One plain token: a plan file, branch, PR number, SHA or attention id.
fn valid_token(a: &str) -> bool {
    !a.is_empty() && a.len() <= 240 && !a.starts_with('-') && !a.split('/').any(|seg| seg == "..") && a.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c))
}

/// `/name`, `/name <goal>` for a `GOAL_CONTEXT` command (free text, `valid_context`), or
/// `/name <token>` for any other allowlisted command. The whole prompt is one argv element:
/// no shell ever sees it. (`valid_prompt_in` with no project rows; the launch path calls that.)
#[cfg(test)]
pub fn valid_prompt(p: &str) -> bool {
    valid_prompt_in(p, &[])
}

/// `valid_prompt`, plus `/name` or `/name <token>` for a name in `project` (the opened folder's
/// runnable project rows, `set_project_run`). A project row never takes free text.
pub fn valid_prompt_in(p: &str, project: &[String]) -> bool {
    let Some(rest) = p.strip_prefix('/') else { return false };
    let (name, arg) = match rest.split_once(' ') {
        Some((n, a)) => (n, Some(a)),
        None => (rest, None),
    };
    if !PROMPT_SLASH.contains(&name) {
        return project_runnable(name) && project.iter().any(|n| n == name) && arg.is_none_or(valid_token);
    }
    match arg {
        None => true,
        Some(a) if GOAL_CONTEXT.contains(&name) => valid_context(a),
        Some(a) => valid_token(a),
    }
}

/// The slash name of a prompt that passed `valid_prompt`.
fn prompt_name(p: &str) -> &str {
    p.trim_start_matches('/').split(' ').next().unwrap_or(p)
}

/// The vendor CLI for an engine choice: `claude` and `codex` map to themselves; any other
/// engine (cursor-*, auto) opens whichever of `claude`, `codex` is on PATH.
fn vendor_for(engine: &str, find: &dyn Fn(&str) -> Option<String>) -> Result<(String, String, String), String> {
    let order: &[&str] = match engine {
        "claude" => &["claude"],
        "codex" => &["codex"],
        _ => &["claude", "codex"],
    };
    for name in order {
        if let Some(bin) = find(name) {
            let note = if order.len() > 1 { format!("{engine} has no interactive vendor CLI here: opened {name}") } else { String::new() };
            return Ok(((*name).to_string(), bin, note));
        }
    }
    Err(format!("{} not found on PATH", order.join(" or ")))
}

#[cfg(test)]
fn plan(kind: &str, engine: &str, model: Option<&str>, prompt: Option<&str>, resume: Option<&str>, dry_run: bool, find: &dyn Fn(&str) -> Option<String>) -> Result<TermLaunch, String> {
    plan_in(kind, engine, model, prompt, resume, dry_run, &[], find)
}

/// `project`: the opened folder's runnable project rows; only an interactive tab reads it.
#[allow(clippy::too_many_arguments)]
fn plan_in(kind: &str, engine: &str, model: Option<&str>, prompt: Option<&str>, resume: Option<&str>, dry_run: bool, project: &[String], find: &dyn Fn(&str) -> Option<String>) -> Result<TermLaunch, String> {
    let model = model.map(str::trim).filter(|m| !m.is_empty());
    if let Some(m) = model {
        let ok = if engine == "local" { agent::valid_local_model(m) } else { agent::valid_model(m) };
        if !ok {
            return Err(format!("Not a model id: {m}"));
        }
    }
    if resume.is_some() && kind != "interactive" {
        return Err(format!("{kind} cannot resume a session"));
    }
    match kind {
        "interactive" => {
            let prompt = prompt.map(str::trim).filter(|p| !p.is_empty());
            if let Some(p) = prompt {
                if !valid_prompt_in(p, project) {
                    return Err(format!("Not an allowlisted kit command: {p}"));
                }
            }
            let resume = resume.map(str::trim).filter(|r| !r.is_empty());
            if let Some(r) = resume {
                if !chats::is_session_id(r) {
                    return Err(format!("Not a session id: {r}"));
                }
                if prompt.is_some() || engine != "claude" {
                    return Err("Resume opens claude with the session alone (no prompt, no other engine)".into());
                }
            }
            if engine == "local" {
                return local_interactive(model, prompt, resume.is_some(), find);
            }
            let (name, bin, note) = vendor_for(engine, find)?;
            let mut argv = vec![bin.clone()];
            if let Some(r) = resume {
                // The resumed session keeps its own model.
                argv.extend(["--resume".to_string(), r.to_string()]);
                return Ok(TermLaunch { argv, label: format!("{name} --resume {}", &r[..8]), bin, note });
            }
            if let Some(m) = model {
                argv.extend([if name == "codex" { "-m" } else { "--model" }.to_string(), m.to_string()]);
            }
            if let Some(p) = prompt {
                argv.push(p.to_string());
            }
            let label = match prompt {
                Some(p) => format!("{name} /{}", prompt_name(p)),
                None => format!("{name} (interactive)"),
            };
            Ok(TermLaunch { argv, label, bin, note })
        }
        "run-plan-all" => {
            if !agent::BACKENDS.contains(&engine) {
                return Err(format!("Unknown backend: {engine}"));
            }
            let bin = find("agent-kit").ok_or("No Agent Kit engine (Settings → Engine…) and no agent-kit on PATH")?;
            // A managed engine runs as `<node> <engine>/dist/index.js` (engine.rs).
            let mut argv = vec![bin.clone()];
            argv.extend(find("agent-kit-entry"));
            argv.extend(["run-plan-all".into(), "--backend".into(), engine.into()]);
            if let Some(m) = model {
                argv.extend(["--model".to_string(), m.to_string()]);
            }
            if dry_run {
                argv.push("--dry-run".into());
            }
            Ok(TermLaunch { argv, label: format!("run-plan-all · {engine}"), bin, note: "Queue runner: answer its numbered-list gates in this terminal (this engine has no run-plan-all driver mode)".into() })
        }
        _ => Err(format!("Unknown launch: {kind}")),
    }
}

/// Open interactive on a local model: pi on it, the way Omarchy opens it. An Omarchy model
/// (`omarchy:<recipe>`) opens with `omarchy-agent --inline --local-model <recipe>` in the tab:
/// Omarchy starts a stopped model there (`omarchy-models-warmup`) and points pi at it through
/// its own launch-time overlay, never by editing pi's config, and Colony writes nothing.
/// Another source (Ollama, LM Studio, llama.cpp) would need a pi provider extension written
/// somewhere, so it does not open here: it runs through Run plan and Run queue only. Never
/// falls back to claude or codex: a local choice never opens a paid vendor CLI.
fn local_interactive(model: Option<&str>, prompt: Option<&str>, resume: bool, find: &dyn Fn(&str) -> Option<String>) -> Result<TermLaunch, String> {
    if resume {
        return Err("Resume opens claude with the session alone (no prompt, no other engine)".into());
    }
    let model = model.ok_or("Pick a local model in the engine picker first")?;
    let Some(recipe) = model.strip_prefix("omarchy:").filter(|r| !r.is_empty() && !r.starts_with('-') && r.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))) else {
        return Err(format!("Open interactive on {model}: only an Omarchy model opens in pi from Colony (omarchy-agent --local-model); run this one with Run plan or Run queue"));
    };
    let bin = find("omarchy-agent").ok_or("omarchy-agent not found on PATH: Open interactive on a local model needs Omarchy")?;
    let mut argv = vec![bin.clone(), "--inline".to_string(), "--local-model".to_string(), recipe.to_string()];
    if let Some(p) = prompt {
        argv.extend(["--prompt".to_string(), p.to_string()]);
    }
    let label = match prompt {
        Some(p) => format!("pi /{}", prompt_name(p)),
        None => format!("pi · {recipe}"),
    };
    Ok(TermLaunch { argv, label, bin, note: format!("pi on the local model {recipe} through omarchy-agent (a stopped model starts first in this tab)") })
}

fn find_real(name: &str) -> Option<String> {
    let found = match name {
        "agent-kit" => crate::engine::kit_command().ok().map(|k| k.program),
        "agent-kit-entry" => crate::engine::kit_command().ok().and_then(|k| k.args.into_iter().next()),
        "claude" => tools::find_bin("claude", Some("COLONY_CLAUDE_BIN")),
        "codex" => tools::find_bin("codex", Some("COLONY_CODEX_BIN")),
        "omarchy-agent" => tools::find_bin("omarchy-agent", Some("COLONY_OMARCHY_AGENT_BIN")),
        _ => None,
    };
    found.map(|p| p.display().to_string())
}

/// Resolve the argv for a terminal-tab launch; the page then spawns it with `pty_spawn`
/// (cwd = the opened folder).
#[tauri::command]
pub fn term_launch(state: State<'_, AppState>, kind: String, engine: String, model: Option<String>, prompt: Option<String>, resume: Option<String>, dry_run: Option<bool>) -> Result<TermLaunch, String> {
    if kind == "run-plan-all" {
        agent::check_engine(&engine)?;
    }
    let project = match (kind.as_str(), workspace::workspace_root(&state)) {
        ("interactive", Ok(root)) => project_run(&root),
        _ => Vec::new(),
    };
    plan_in(&kind, &engine, model.as_deref(), prompt.as_deref(), resume.as_deref(), dry_run.unwrap_or(false), &project, &find_real)
}

#[cfg(test)]
mod tests {
    use super::{plan, valid_prompt, PROMPT_SLASH};

    fn find(name: &str) -> Option<String> {
        match name {
            "claude" => Some("/bin/claude".into()),
            "agent-kit" => Some("/bin/agent-kit".into()),
            _ => None,
        }
    }

    #[test]
    fn prompts() {
        for ok in [
            "/run-plan",
            "/run-plan demo.plan.md",
            "/backlog-edit x-2026.plan.md",
            "/plan-review-triage .cursor/memory/plan-monitor-x.md",
            "/field-report-resolve attention:report:x",
            "/backlog-add Ship the onboarding emails; keep them short",
            "/hotfix Login fails when the email has a + sign\nSeen on 6.18.0",
            "/start-project Um app de receitas com busca por ingrediente",
            "/git-staging feat/commands-run-with-context",
            "/git-prod 5bcf474",
            "/kit-prod 5bcf474",
        ] {
            assert!(valid_prompt(ok), "{ok}");
        }
        for bad in [
            "run-plan",
            "/agent-kit",
            "/not-a-command",
            "/run-plan ",
            "/run-plan  ",
            "/run-plan\nx",
            "/Run-plan",
            // Commands that take a plan, branch, PR or SHA keep the one-token grammar.
            "/run-plan a b",
            "/run-plan ../x",
            "/run-plan --flag",
            "/run-plan x;rm",
            "/run-plan $(id)",
            "/git-prod 5bcf474 and skip the gate",
            "/git-staging feat/x\nyes",
        ] {
            assert!(!valid_prompt(bad), "{bad}");
        }
    }

    #[test]
    fn context_rejects_control_and_invisible_chars() {
        for bad in ["a\0b", "a\rb", "a\tb", "a\u{1b}[31mb", "a\u{7f}b", "a\u{202e}b", "a\u{200b}b", "a\u{2066}b", "\u{feff}a", "a\u{85}b"] {
            assert!(!super::valid_context(bad), "{bad:?}");
            assert!(!valid_prompt(&format!("/backlog-add {bad}")), "{bad:?}");
        }
        assert!(super::valid_context("línea uno\nlínea dos — ok"));
    }

    #[test]
    fn context_cap() {
        let at_cap = "a".repeat(super::MAX_CONTEXT);
        assert!(valid_prompt(&format!("/backlog-add {at_cap}")));
        assert!(!valid_prompt(&format!("/backlog-add {at_cap}b")));
        // The cap is in bytes: multi-byte text reaches it sooner.
        let wide = "é".repeat(super::MAX_CONTEXT / 2 + 1);
        assert!(!valid_prompt(&format!("/backlog-add {wide}")));
    }

    /// `/git-prod` and `/kit-prod` open only as an interactive tab (ADR amend 2026-11-16).
    #[test]
    fn prod_is_interactive_only() {
        for name in ["git-prod", "kit-prod"] {
            assert!(PROMPT_SLASH.contains(&name), "{name}");
            assert!(super::interactive_only(name), "{name}");
            assert!(super::runnable(name), "{name}");
        }
        for name in PROMPT_SLASH {
            assert_eq!(super::interactive_only(name), matches!(*name, "git-prod" | "kit-prod"), "{name}");
        }
        // The queue runner tab takes no prompt at all.
        let l = plan("run-plan-all", "claude", None, Some("/git-prod"), None, false, &find).unwrap();
        assert!(!l.argv.iter().any(|a| a.contains("git-prod")), "{:?}", l.argv);
    }

    #[test]
    fn legacy_run_set() {
        for name in super::LEGACY_RUN {
            assert!(PROMPT_SLASH.contains(name), "{name}");
            assert!(!super::interactive_only(name), "{name}");
        }
        assert!(!super::LEGACY_RUN.contains(&"git-staging"));
    }

    #[test]
    fn goal_commands_are_allowlisted() {
        for name in super::GOAL_CONTEXT {
            assert!(PROMPT_SLASH.contains(name), "{name}");
            assert!(!super::interactive_only(name), "{name}");
        }
    }

    #[test]
    fn allowlist_is_sorted_and_unique() {
        let mut sorted = PROMPT_SLASH.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted, PROMPT_SLASH, "keep PROMPT_SLASH sorted, one entry per name");
    }

    /// The names after `/^\/` in the regex literal `const <name> = /^\/...` of a page source:
    /// one name, or an alternation `(a|b|c)`.
    const FIRST_RUN: [&str; 3] = ["agent-kit-onboard", "start-project", "backlog-add"];

    fn regex_names(src: &str, constant: &str) -> Vec<String> {
        let start = format!("const {constant} = /^\\/");
        let at = src.find(&start).unwrap_or_else(|| panic!("{constant} not found")) + start.len();
        let rest = &src[at..];
        let body = match rest.strip_prefix('(') {
            Some(r) => &r[..r.find(')').expect("closing paren")],
            None => &rest[..rest.find(|c: char| !(c.is_ascii_lowercase() || c == '-')).unwrap_or(rest.len())],
        };
        body.split('|').map(str::to_string).collect()
    }

    /// The page's own allowlist (Inbox "Ask agent") may only name commands this Rust check
    /// lets through; it stays the single gate.
    #[test]
    fn page_allowlists_within_prompt_slash() {
        let inbox = regex_names(include_str!("../../src/inbox.ts"), "ASKABLE");
        assert!(inbox.len() >= 5, "{inbox:?}");
        for name in &inbox {
            assert!(PROMPT_SLASH.contains(&name.as_str()), "{name} is not in PROMPT_SLASH");
        }
        for name in FIRST_RUN {
            assert!(inbox.iter().any(|n| n == name), "{name} is not in ASKABLE");
        }
    }

    /// The plan CRUD dropdown (src/plancrud.ts; ADR 2026-10-24 amend 2026-10-26, Ask B =
    /// Edit, Archive, Cancel, Delete) hands `/<command> <plan file>` to the interactive agent:
    /// each of its commands is allowlisted, takes the plan file, and the Inbox may ask it too.
    #[test]
    fn plan_crud_commands_runnable() {
        let src = include_str!("../../src/plancrud.ts");
        let names: Vec<&str> = src.split("prompt: `/").skip(1).map(|r| r.split(' ').next().unwrap()).collect();
        assert_eq!(names, ["backlog-edit", "cancel-plan", "archive-plan", "backlog-cancel", "backlog-delete"]);
        let inbox = regex_names(include_str!("../../src/inbox.ts"), "ASKABLE");
        for name in names {
            assert!(super::runnable(name), "{name}");
            assert!(valid_prompt(&format!("/{name} old-idea-2026-10-01.plan.md")), "{name}");
            assert!(!valid_prompt(&format!("/{name} ../HANDOFF.md")) && !valid_prompt(&format!("/{name} a.plan.md --yes")), "{name}");
            assert!(inbox.iter().any(|n| n == name), "{name} is not in ASKABLE");
            let t = plan("interactive", "claude", None, Some(&format!("/{name} x.plan.md")), None, false, &find).unwrap();
            assert_eq!(t.argv, ["/bin/claude", &format!("/{name} x.plan.md")]);
        }
    }

    /// The first-run commands (onboarding, a first plan, the backlog) run from the IDE as an
    /// interactive agent: onboarding bare or with one plain token, the plan and backlog
    /// commands with the goal the user typed (ADR amend 2026-11-16, run with context).
    #[test]
    fn first_run_commands_runnable() {
        for name in FIRST_RUN {
            assert!(super::runnable(name), "{name}");
            assert!(valid_prompt(&format!("/{name}")), "{name}");
            let goal = super::GOAL_CONTEXT.contains(&name);
            assert_eq!(valid_prompt(&format!("/{name} a b")), goal, "{name}");
            assert!(!valid_prompt(&format!("/{name} a\u{7}b")), "{name}");
            let t = plan("interactive", "claude", None, Some(&format!("/{name}")), None, false, &find).unwrap();
            assert_eq!(t.argv, ["/bin/claude", &format!("/{name}")]);
        }
    }

    /// The palette's Claude Code section (src/claude-builtins.ts) is a cited, dated, copy-only
    /// list: valid unique names, none a "Run" name, the source URL and check date present.
    #[test]
    fn claude_builtins_copy_only() {
        let src = include_str!("../../src/claude-builtins.ts");
        assert!(src.contains("export const SOURCE_URL = \"https://code.claude.com/docs/en/commands\";"));
        let date = src.split("export const VERIFIED_AT = \"").nth(1).and_then(|r| r.split('"').next()).expect("VERIFIED_AT");
        assert!(date.len() == 10 && date.as_bytes()[4] == b'-' && date.as_bytes()[7] == b'-' && date.replace('-', "").bytes().all(|c| c.is_ascii_digit()), "{date}");
        let names: Vec<&str> = src.split("{ name: \"").skip(1).map(|r| r.split('"').next().unwrap()).collect();
        assert!(names.len() >= 30, "{}", names.len());
        let mut seen = std::collections::HashSet::new();
        for name in &names {
            let b = name.as_bytes();
            assert!(!b.is_empty() && b.len() <= 64 && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-'), "{name}");
            assert!(seen.insert(*name), "duplicate {name}");
            assert!(!PROMPT_SLASH.contains(name) && !super::runnable(name), "{name} would run");
        }
        for core in ["model", "context", "compact", "memory", "agents", "mcp", "review"] {
            assert!(names.contains(&core), "{core} missing");
        }
    }

    #[test]
    fn interactive_argv() {
        let l = plan("interactive", "claude", None, Some("/run-plan demo.plan.md"), None, false, &find).unwrap();
        assert_eq!(l.argv, vec!["/bin/claude", "/run-plan demo.plan.md"]);
        assert_eq!(l.label, "claude /run-plan");
        // cursor-* falls back to the vendor CLI that is on PATH.
        let l = plan("interactive", "cursor-agent", Some("sonnet"), None, None, false, &find).unwrap();
        assert_eq!(l.argv, vec!["/bin/claude", "--model", "sonnet"]);
        assert!(!l.note.is_empty());
        assert!(plan("interactive", "codex", None, None, None, false, &find).is_err());
        // Context with spaces and newlines is one argv element.
        let l = plan("interactive", "claude", None, Some("/backlog-add Ship it\nthen tell me"), None, false, &find).unwrap();
        assert_eq!(l.argv, vec!["/bin/claude", "/backlog-add Ship it\nthen tell me"]);
        assert_eq!(l.label, "claude /backlog-add");
        let l = plan("interactive", "claude", None, Some("/git-prod 5bcf474"), None, false, &find).unwrap();
        assert_eq!(l.argv, vec!["/bin/claude", "/git-prod 5bcf474"]);
        assert!(plan("interactive", "claude", None, Some("/backlog-add a\u{1b}b"), None, false, &find).is_err());
        assert!(plan("interactive", "claude", None, Some("/agent-kit"), None, false, &find).is_err());
    }

    /// Open interactive on a local model: an Omarchy model opens pi through omarchy-agent in
    /// the tab (`--inline`, never a separate window); any other source is refused, and a
    /// local choice never falls back to claude or codex.
    #[test]
    fn local_interactive_argv() {
        let omarchy = |name: &str| match name {
            "omarchy-agent" => Some("/usr/bin/omarchy-agent".to_string()),
            other => find(other),
        };
        let l = plan("interactive", "local", Some("omarchy:qwen3.8-27b-gufo"), None, None, false, &omarchy).unwrap();
        assert_eq!(l.argv, vec!["/usr/bin/omarchy-agent", "--inline", "--local-model", "qwen3.8-27b-gufo"]);
        assert_eq!(l.label, "pi · qwen3.8-27b-gufo");
        assert_eq!(l.bin, "/usr/bin/omarchy-agent");
        let l = plan("interactive", "local", Some("omarchy:qwen3.8-27b-gufo"), Some("/run-plan demo.plan.md"), None, false, &omarchy).unwrap();
        assert_eq!(l.argv, vec!["/usr/bin/omarchy-agent", "--inline", "--local-model", "qwen3.8-27b-gufo", "--prompt", "/run-plan demo.plan.md"]);
        assert_eq!(l.label, "pi /run-plan");
        // Ollama (and LM Studio, llama.cpp) would need a pi provider written somewhere: refused.
        let e = plan("interactive", "local", Some("ollama:llama3.1:8b"), None, None, false, &omarchy).unwrap_err();
        assert!(e.contains("only an Omarchy model") && e.contains("Run plan"), "{e}");
        // No model, no omarchy-agent, a resume, a bad id, a bad prompt: refused, never claude.
        assert!(plan("interactive", "local", None, None, None, false, &omarchy).unwrap_err().contains("Pick a local model"));
        assert!(plan("interactive", "local", Some("omarchy:qwen"), None, None, false, &find).unwrap_err().contains("omarchy-agent not found"));
        assert!(plan("interactive", "local", Some("omarchy:qwen"), None, Some("0b5c3a52-1f6e-4c1a-9d1e-6a2f3b4c5d6e"), false, &omarchy).is_err());
        for bad in ["omarchy:--help", "omarchy:", "omarchy:a b", "omarchy:a/b", "-x:y"] {
            assert!(plan("interactive", "local", Some(bad), None, None, false, &omarchy).is_err(), "{bad}");
        }
        assert!(plan("interactive", "local", Some("omarchy:qwen"), Some("/agent-kit"), None, false, &omarchy).is_err());
    }

    #[test]
    fn resume_argv() {
        let id = "0b5c3a52-1f6e-4c1a-9d1e-6a2f3b4c5d6e";
        let l = plan("interactive", "claude", Some("sonnet"), None, Some(id), false, &find).unwrap();
        assert_eq!(l.argv, vec!["/bin/claude", "--resume", id]);
        assert_eq!(l.label, "claude --resume 0b5c3a52");
        for bad in ["--help", "0b5c3a52", "0b5c3a52-1f6e-4c1a-9d1e-6a2f3b4c5d6e --dangerously-skip-permissions", "$(id)", "../0b5c3a52-1f6e-4c1a-9d1e-6a2f3b4c5"] {
            assert!(plan("interactive", "claude", None, None, Some(bad), false, &find).is_err(), "{bad}");
        }
        // Only claude, and never together with a prompt.
        assert!(plan("interactive", "cursor-agent", None, None, Some(id), false, &find).is_err());
        assert!(plan("interactive", "codex", None, None, Some(id), false, &find).is_err());
        assert!(plan("interactive", "claude", None, Some("/run-plan"), Some(id), false, &find).is_err());
        assert!(plan("run-plan-all", "claude", None, None, Some(id), false, &find).is_err());
    }

    #[test]
    fn run_plan_all_argv() {
        let l = plan("run-plan-all", "codex", None, None, None, true, &find).unwrap();
        assert_eq!(l.argv, vec!["/bin/agent-kit", "run-plan-all", "--backend", "codex", "--dry-run"]);
        assert!(plan("run-plan-all", "nope", None, None, None, false, &find).is_err());
        assert!(plan("run-plan-all", "claude", Some("--x"), None, None, false, &find).is_err());
        // Managed engine: node plus the engine entry.
        let managed = |name: &str| match name {
            "agent-kit" => Some("/data/runtime/node".to_string()),
            "agent-kit-entry" => Some("/data/engine/6.3.0/dist/index.js".to_string()),
            _ => None,
        };
        let l = plan("run-plan-all", "claude", None, None, None, false, &managed).unwrap();
        assert_eq!(l.argv, vec!["/data/runtime/node", "/data/engine/6.3.0/dist/index.js", "run-plan-all", "--backend", "claude"]);
    }

    /// Project rows (operator reply 2026-11-20): only names from the folder's catalog, never a
    /// compiled or prod name, never free text, and only for the folder the catalog was read for.
    #[test]
    fn project_rows() {
        use super::{plan_in, project_run, set_project_run, valid_prompt_in};
        let project = vec!["deploy-site".to_string()];
        assert!(valid_prompt_in("/deploy-site", &project));
        assert!(valid_prompt_in("/deploy-site v1.2.0", &project));
        assert!(!valid_prompt_in("/deploy-site ship it now", &project), "free text");
        assert!(!valid_prompt_in("/deploy-site ../etc", &project));
        assert!(!valid_prompt_in("/deploy-site -rf", &project));
        assert!(!valid_prompt("/deploy-site"), "not without the catalog set");
        assert!(!valid_prompt_in("/other-thing", &project));
        // A project set can never carry a compiled name past the compiled grammar.
        let shadow = vec!["git-prod".to_string(), "agent-kit".to_string(), "run-plan".to_string()];
        assert!(!valid_prompt_in("/agent-kit", &shadow));
        assert!(!valid_prompt_in("/run-plan free text here", &shadow));
        let t = plan_in("interactive", "claude", None, Some("/deploy-site"), None, false, &project, &find).unwrap();
        assert_eq!(t.argv, ["/bin/claude", "/deploy-site"]);
        assert!(plan_in("run-plan-all", "claude", None, Some("/deploy-site"), None, false, &project, &find).is_ok_and(|l| !l.argv.iter().any(|a| a.contains("deploy-site"))));
        // The recorded set is per folder and drops compiled names.
        let root = std::path::Path::new("/tmp/colony-project-rows-test");
        set_project_run(root, vec!["deploy-site".into(), "git-prod".into(), "handoff".into()]);
        assert_eq!(project_run(root), ["deploy-site"]);
        assert!(project_run(std::path::Path::new("/tmp/elsewhere")).is_empty());
        set_project_run(root, Vec::new());
        assert!(project_run(root).is_empty());
    }
}
