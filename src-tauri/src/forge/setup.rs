//! First-run forge choice (ADR 2026-12-05 colony-forge-provider-layer, p3): when the folder's
//! `.cursor/agent-kit.config.json` has no `git.provider`, the Pull requests card offers GitHub
//! (gh) or GitLab (glab, self-hosted included), preselects what the one resolver (`resolve`)
//! picks from the `origin` remote, checks the chosen CLI's login and shows the exact login
//! command. The choice is saved only through kitconfig's `git.provider` write
//! (`kitconfig::set_provider_at`); nothing else is persisted.
//!
//! The login check decides on the exit code alone: stdin, stdout and stderr of
//! `gh auth status` / `glab auth status [--hostname <h>]` go to /dev/null, so nothing the CLI
//! prints (a masked token line included) reaches the UI or a log. Colony never passes
//! `--show-token`, never sets or reads `GH_TOKEN` / `GITLAB_TOKEN`, and never runs the login
//! itself (it is interactive): it shows the command.
//!
//! The GitLab hostname field only feeds that check and the displayed login command: glab
//! resolves the host from the `origin` remote for every real call (ADR point 1), so a typed host
//! that differs from the remote's gets a hint. The host is validated here (letters, digits,
//! dots and hyphens, optional `:port`, no leading `-`) and passed as its own argv element.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use super::{config_state, remote_host, repo_inputs, resolve_dir, ConfigProvider, Forge, Provider, Resolved};
use crate::{kitconfig, workspace, AppState};

/// Longest host name (DNS), before an optional `:port`.
const MAX_HOST: usize = 253;
/// How long the login check may take (`auth status` may ask an unreachable instance).
const AUTH_TIMEOUT: Duration = Duration::from_secs(20);

/// A host name for `glab auth status --hostname` and the login command, lowercased; else why
/// not. Labels of letters, digits and hyphens (none empty, none starting or ending with `-`,
/// at most 63 bytes), joined by dots, plus an optional `:port` (1-65535).
pub fn valid_host(h: &str) -> Result<String, String> {
    let shown: String = h.chars().take(80).collect();
    let bad = || format!("Not a host name: {shown:?} (letters, digits, dots and hyphens, optionally :port)");
    if h.is_empty() || h.len() > MAX_HOST + 6 {
        return Err(bad());
    }
    let (name, port) = match h.split_once(':') {
        Some((n, p)) => (n, Some(p)),
        None => (h, None),
    };
    if let Some(p) = port {
        let n = (!p.is_empty() && p.len() <= 5 && p.bytes().all(|c| c.is_ascii_digit())).then(|| p.parse::<u32>().ok()).flatten();
        if !matches!(n, Some(1..=65535)) {
            return Err(bad());
        }
    }
    if name.is_empty() || name.len() > MAX_HOST || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-') {
        return Err(bad());
    }
    if name.split('.').any(|l| l.is_empty() || l.len() > 63 || l.starts_with('-') || l.ends_with('-')) {
        return Err(bad());
    }
    Ok(h.to_ascii_lowercase())
}

/// The login check's argv (pure, unit-tested): `auth status`, plus `--hostname <h>` for glab
/// when a host is known. Never `--show-token`.
pub fn auth_status_argv(p: Provider, host: Option<&str>) -> Vec<String> {
    let mut a = vec!["auth".to_string(), "status".to_string()];
    if let (Provider::GitLab, Some(h)) = (p, host) {
        a.extend(["--hostname".to_string(), h.to_string()]);
    }
    a
}

/// Where to get the CLI (text only; Colony installs nothing).
pub fn install_hint(p: Provider) -> &'static str {
    match p {
        Provider::GitHub => "Install the GitHub CLI (gh): https://cli.github.com",
        Provider::GitLab => "Install the GitLab CLI (glab) 1.133 or later: https://gitlab.com/gitlab-org/cli",
    }
}

fn parse_provider(s: &str) -> Result<Provider, String> {
    match s {
        "github" => Ok(Provider::GitHub),
        "gitlab" => Ok(Provider::GitLab),
        _ => Err(format!("Not a forge Colony supports: {:?} (github or gitlab)", s.chars().take(40).collect::<String>())),
    }
}

/// The typed host against the `origin` host (ports aside): the remote wins for real calls.
pub fn host_hint(typed: Option<&str>, origin: Option<&str>) -> Option<String> {
    let typed = typed?;
    let name = typed.split(':').next().unwrap_or(typed);
    match origin {
        Some(o) if o == name => None,
        Some(o) => Some(format!("The origin remote is on {o}: glab resolves the host from the remote, so the pull request views talk to {o}. {typed} is used only for this login check and the login command")),
        None => Some(format!("The origin remote names no forge host: glab resolves the host from the remote, so {typed} is used only for this login check and the login command")),
    }
}

/// The first-run state of the open folder.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ForgeSetup {
    /// The kit config exists, parses and has no `git.provider`: offer the choice.
    needed: bool,
    /// `github` or `gitlab`: what the resolver picks without a config (the origin host).
    suggested: String,
    /// The `origin` host (prefills the GitLab hostname field); none for a local path or no origin.
    host: Option<String>,
    /// The resolver's hint (no origin remote, assuming GitHub).
    hint: Option<String>,
    /// The file kitconfig writes (the open folder's) is the one the resolver reads (the
    /// repository top's), so a saved choice takes effect.
    can_save: bool,
}

pub fn setup_at(workspace: &Path) -> ForgeSetup {
    let (top, _) = repo_inputs(workspace);
    let needed = config_state(&top) == ConfigProvider::Absent;
    // The key is absent, so this is what Forge::detect resolves: the origin host, else GitHub.
    let Resolved { provider, host, hint } = resolve_dir(workspace);
    let same_file = match (kitconfig::resolve(workspace), kitconfig::resolve(&top)) {
        (Ok((a, _)), Ok((b, _))) => a == b,
        _ => false,
    };
    ForgeSetup { needed, suggested: provider.as_str().into(), host, hint, can_save: needed && same_file }
}

/// The login check of one provider: exit code only.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AuthCheck {
    provider: String,
    /// The CLI was found (PATH, or `COLONY_GH_BIN` / `COLONY_GLAB_BIN`).
    installed: bool,
    /// `auth status` exited 0.
    authenticated: bool,
    /// The exact login command, built here from the validated host.
    login: String,
    install: String,
    /// The validated host the check used (GitLab only).
    host: Option<String>,
    /// The typed host differs from the origin remote's.
    host_hint: Option<String>,
    /// The CLI could not be started (never its output).
    error: Option<String>,
}

pub fn auth_check_at(cwd: &Path, provider: &str, host: Option<&str>) -> Result<AuthCheck, String> {
    let (p, host) = check_input(provider, host)?;
    let bin = Forge::for_resolved(Resolved { provider: p, host: host.clone(), hint: None }).ok().map(|f| f.bin);
    Ok(check_with(cwd, p, host, bin))
}

/// The provider and the validated host (GitLab only), else why nothing is spawned.
fn check_input(provider: &str, host: Option<&str>) -> Result<(Provider, Option<String>), String> {
    let p = parse_provider(provider)?;
    let host = match (p, host.filter(|h| !h.is_empty())) {
        (Provider::GitLab, Some(h)) => Some(valid_host(h)?),
        _ => None,
    };
    Ok((p, host))
}

/// Run the check with `bin` (none: the CLI is not installed).
fn check_with(cwd: &Path, p: Provider, host: Option<String>, bin: Option<PathBuf>) -> AuthCheck {
    let origin = repo_inputs(cwd).1.as_deref().and_then(remote_host);
    let host_hint = if p == Provider::GitLab { host_hint(host.as_deref(), origin.as_deref()) } else { None };
    let mut out = AuthCheck {
        provider: p.as_str().into(),
        installed: bin.is_some(),
        authenticated: false,
        login: p.login_command(host.as_deref()),
        install: install_hint(p).into(),
        host: host.clone(),
        host_hint,
        error: None,
    };
    let Some(bin) = bin else { return out };
    let child = Command::new(&bin)
        .args(auth_status_argv(p, host.as_deref()))
        .current_dir(cwd)
        .envs(p.env().iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => {
            out.error = Some(format!("{} failed to start: {e}", bin.display()));
            return out;
        }
    };
    // An unreachable instance must not leave the check spinning: give up after AUTH_TIMEOUT.
    let deadline = Instant::now() + AUTH_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(s)) => {
                out.authenticated = s.success();
                break;
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                out.error = Some(format!("{} auth status gave no answer within {} s", p.bin_name(), AUTH_TIMEOUT.as_secs()));
                break;
            }
            Err(e) => {
                let _ = child.kill();
                out.error = Some(format!("{} auth status: {e}", p.bin_name()));
                break;
            }
        }
    }
    out
}

/// The Pull requests card's first-run state (never an error: no folder means nothing to offer).
#[tauri::command(async)]
pub fn forge_setup(state: State<'_, AppState>) -> Result<ForgeSetup, String> {
    Ok(setup_at(&workspace::workspace_root(&state)?))
}

/// `gh auth status` / `glab auth status [--hostname <host>]` for the chosen provider.
#[tauri::command(async)]
pub fn forge_auth_check(state: State<'_, AppState>, provider: String, host: Option<String>) -> Result<AuthCheck, String> {
    auth_check_at(&workspace::workspace_root(&state)?, &provider, host.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitops;

    #[test]
    fn host_names_are_validated_strictly() {
        for (ok, want) in [
            ("gitlab.com", "gitlab.com"),
            ("git.example.com", "git.example.com"),
            ("Git.Example.COM", "git.example.com"),
            ("git.example.com:8443", "git.example.com:8443"),
            ("localhost", "localhost"),
            ("10.0.0.5:2222", "10.0.0.5:2222"),
            ("a-b.c-d.example", "a-b.c-d.example"),
        ] {
            assert_eq!(valid_host(ok).as_deref(), Ok(want), "{ok}");
        }
        let long = format!("{}.com", "a".repeat(250));
        let label = format!("{}.com", "a".repeat(64));
        for bad in [
            "",
            "-oProxyCommand=x",
            "--hostname",
            "-x.example.com",
            "x-.example.com",
            ".example.com",
            "example.com.",
            "a..b",
            "git example.com",
            " git.example.com",
            "git.example.com ",
            "git.example.com\n",
            "a;b",
            "a;rm -rf /",
            "$(id)",
            "host$(id).com",
            "a`id`",
            "a|b",
            "a&b",
            "a/b",
            "a\\b",
            "a_b.com",
            "https://git.example.com",
            "user@git.example.com",
            "git.example.com:",
            "git.example.com:0",
            "git.example.com:65536",
            "git.example.com:123456",
            "git.example.com:80x",
            "git.example.com:-1",
            "git.example.com:80:81",
            "ünï.example",
            long.as_str(),
            label.as_str(),
        ] {
            assert!(valid_host(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn auth_status_argv_per_provider() {
        assert_eq!(auth_status_argv(Provider::GitHub, None), ["auth", "status"]);
        assert_eq!(auth_status_argv(Provider::GitHub, Some("git.example.com")), ["auth", "status"], "gh checks github.com");
        assert_eq!(auth_status_argv(Provider::GitLab, None), ["auth", "status"], "glab resolves the host from the remote");
        let a = auth_status_argv(Provider::GitLab, Some("git.example.com:8443"));
        assert_eq!(a, ["auth", "status", "--hostname", "git.example.com:8443"], "the host is its own element");
        for p in [Provider::GitHub, Provider::GitLab] {
            for h in [None, Some("git.example.com")] {
                let a = auth_status_argv(p, h);
                assert!(!a.iter().any(|x| x.contains("show-token") || x == "-t"), "{a:?}");
                assert!(!a.iter().any(|x| x.contains(' ')), "no shell string: {a:?}");
            }
        }
    }

    #[test]
    fn the_typed_host_against_the_origin_host() {
        assert_eq!(host_hint(None, Some("git.example.com")), None);
        assert_eq!(host_hint(Some("git.example.com"), Some("git.example.com")), None);
        assert_eq!(host_hint(Some("git.example.com:8443"), Some("git.example.com")), None, "a port is not a mismatch");
        let h = host_hint(Some("gitlab.other.org"), Some("git.example.com")).unwrap();
        assert!(h.contains("git.example.com") && h.contains("gitlab.other.org") && h.contains("resolves the host from the remote"), "{h}");
        assert!(host_hint(Some("gitlab.other.org"), None).unwrap().contains("names no forge host"));
    }

    fn repo(tag: &str, origin: Option<&str>, config: Option<&str>) -> PathBuf {
        let dir = crate::hostreq::test_dir(tag);
        gitops::git(&dir, &["init", "-q", "-b", "main"]).unwrap();
        if let Some(o) = origin {
            gitops::git(&dir, &["remote", "add", "origin", o]).unwrap();
        }
        std::fs::create_dir_all(dir.join(".cursor")).unwrap();
        if let Some(c) = config {
            std::fs::write(dir.join(".cursor/agent-kit.config.json"), c).unwrap();
        }
        dir
    }

    #[test]
    fn the_first_run_choice_shows_only_when_git_provider_is_absent() {
        let gl = Some("git@git.example.com:group/project.git");
        // Absent from a valid config: offered, GitLab preselected from the origin host.
        let d = repo("setup-absent", gl, Some(r#"{"schemaVersion":1,"git":{"workflow":"homolog-prod"}}"#));
        assert_eq!(setup_at(&d), ForgeSetup { needed: true, suggested: "gitlab".into(), host: Some("git.example.com".into()), hint: None, can_save: true });
        // `null` counts as absent; github.com preselects GitHub.
        let d = repo("setup-null", Some("https://github.com/o/r.git"), Some(r#"{"git":{"provider":null}}"#));
        let s = setup_at(&d);
        assert!(s.needed && s.suggested == "github" && s.host.as_deref() == Some("github.com"));
        // No origin: GitHub with the resolver's hint, and no host to prefill.
        let d = repo("setup-no-origin", None, Some("{}"));
        let s = setup_at(&d);
        assert!(s.needed && s.suggested == "github" && s.host.is_none() && s.hint.unwrap().contains("No origin remote"));
        // Set (to anything, even a forge Colony does not support): not offered.
        for c in [r#"{"git":{"provider":"gitlab"}}"#, r#"{"git":{"provider":"github"}}"#, r#"{"git":{"provider":"other"}}"#] {
            let d = repo("setup-set", gl, Some(c));
            assert!(!setup_at(&d).needed, "{c}");
        }
        // No file (not onboarded), invalid JSON or a non-string value: not offered.
        for c in [None, Some("{ broken"), Some("[]"), Some(r#"{"git":{"provider":1}}"#)] {
            let d = repo("setup-unusable", gl, c);
            let s = setup_at(&d);
            assert!(!s.needed && !s.can_save, "{c:?}");
        }
        // A subfolder opened as the workspace: the resolver reads the top's file, kitconfig
        // would write the subfolder's, so the choice is shown but cannot be saved there.
        let d = repo("setup-sub", gl, Some("{}"));
        std::fs::create_dir_all(d.join("pkg")).unwrap();
        let s = setup_at(&d.join("pkg"));
        assert!(s.needed && !s.can_save);
    }

    #[test]
    fn the_saved_choice_goes_through_kitconfig_and_ends_the_first_run() {
        let d = repo("setup-save", Some("https://github.com/o/r.git"), Some("{\n  \"git\": {\n    \"workflow\": \"homolog-prod\"\n  }\n}\n"));
        assert!(setup_at(&d).needed);
        assert_eq!(resolve_dir(&d).provider, Provider::GitHub);
        kitconfig::set_provider_at(&d, "gitlab").unwrap();
        assert_eq!(std::fs::read_to_string(d.join(".cursor/agent-kit.config.json")).unwrap(), "{\n  \"git\": {\n    \"workflow\": \"homolog-prod\",\n    \"provider\": \"gitlab\"\n  }\n}\n");
        assert!(!setup_at(&d).needed, "the first run ends once git.provider is set");
        let r = resolve_dir(&d);
        assert_eq!(r.provider, Provider::GitLab, "the resolver reads the saved choice");
        assert!(r.hint.unwrap().contains("the config wins"), "the remote mismatch stays a hint");
    }

    #[test]
    fn a_bad_provider_or_host_spawns_nothing() {
        let d = repo("setup-bad", Some("git@git.example.com:g/r.git"), Some("{}"));
        assert!(auth_check_at(&d, "bitbucket", None).unwrap_err().contains("github or gitlab"));
        for h in ["-oProxyCommand=x", "a;b", "$(id)", "git example.com"] {
            assert!(auth_check_at(&d, "gitlab", Some(h)).unwrap_err().contains("Not a host name"), "{h}");
        }
    }

    /// Through the fixture CLI: the argv carries the host as its own element, every glab spawn
    /// has telemetry and prompts off, and the result carries no CLI output.
    #[test]
    fn the_glab_login_check_reads_the_exit_code_only() {
        let d = repo("setup-glab", Some("git@git.example.com:g/r.git"), Some("{}"));
        let bin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../packaging/smoke/fake-glab.sh").canonicalize().unwrap();
        let (p, host) = check_input("gitlab", Some("GitLab.Other.org")).unwrap();
        let r = check_with(&d, p, host, Some(bin));
        assert!(r.installed && r.authenticated && r.error.is_none());
        assert_eq!(std::fs::read_to_string(d.join("glab-proof.txt")).unwrap(), "auth status --hostname gitlab.other.org\n");
        assert_eq!(std::fs::read_to_string(d.join("glab-env.txt")).unwrap(), "GLAB_SEND_TELEMETRY=false GLAB_NO_PROMPT=1 GLAB_CHECK_UPDATE=false GLAB_SHOW_WHATS_NEW=false NO_COLOR=1\n");
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("Logged in") && !json.contains("smoke"), "no CLI output in the result: {json}");
        assert_eq!(r.login, "glab auth login --hostname gitlab.other.org");
        assert!(r.host_hint.as_deref().unwrap().contains("git.example.com"));
        assert!(r.install.contains("1.133"));
        // A failing exit code is "not logged in", with the exact login command.
        let r = check_with(&d, Provider::GitLab, None, Some(PathBuf::from("false")));
        assert!(r.installed && !r.authenticated);
        assert_eq!(r.login, "glab auth login");
        // Not installed: the install hint and the login command, nothing spawned.
        let r = check_with(&d, Provider::GitHub, None, None);
        assert!(!r.installed && !r.authenticated && r.login == "gh auth login" && r.install.contains("cli.github.com"));
    }
}
