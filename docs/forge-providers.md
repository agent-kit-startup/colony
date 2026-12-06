# Forge providers

Colony's Pull requests card, PR detail tab, CI/CD tab and host requests (`merge-pr`, `rerun-checks`, `open-pr`, `update-branch`, `rebase-branch`, `close-pr`) talk to the forge through the operator's own command-line client. Colony never reads, stores or relays a token: every call runs the CLI as you, with the CLI's own login.

## Supported providers

| Provider | CLI | Notes |
|---|---|---|
| GitHub | `gh` | github.com. |
| GitLab | `glab` 1.133 or later | gitlab.com and self-hosted instances. The host always comes from the `origin` remote; Colony never assumes `gitlab.com`. |

## How Colony picks the provider

For the folder you open, in this order:

1. `git.provider` in `.cursor/agent-kit.config.json`: `github` or `gitlab` (`providerKind: gitlab-self-hosted` changes nothing but where the host comes from).
2. Without it, the host of the `origin` remote: `github.com` is GitHub, any other host is GitLab on that host. Local-path origins (scratch clones, bare repositories on disk) count as no host.
3. No `origin` remote: GitHub, and the Pull requests card says that no remote was found.

When `git.provider` names one provider and the `origin` host points at the other, the config wins and the card shows the mismatch as a hint. A `git.provider` value other than `github` or `gitlab` (for example `bitbucket` or `other`) is shown as a hint, and the `origin` host decides.

For GitLab, `glab` resolves the instance from the repository's remote, so every real call goes to the `origin` host. Environment variables such as `GITLAB_HOST`, `GITLAB_URI` or `GL_HOST` in your own environment override that inside `glab` itself (see `glab config --help`); Colony does not set them.

## First run

When `.cursor/agent-kit.config.json` exists and has no `git.provider`, the Pull requests card shows a short setup block above the list (the list keeps loading as usual):

- **Provider:** GitHub (`gh`) or GitLab (`glab`, self-hosted included), preselected from the `origin` remote with the rules above.
- **GitLab host:** prefilled from the `origin` host. It is used only for the login check (`glab auth status --hostname <host>`) and for the login command shown to you; it is not saved. If you type a host that differs from the `origin` host, the block says so: the remote still decides where the PR views go.
- **Login check:** `gh auth status` or `glab auth status [--hostname <host>]`. Colony reads only the exit code; the command's output is discarded and never shown or logged. Colony never passes `--show-token` and never sets or reads `GH_TOKEN` or `GITLAB_TOKEN`.
- **Save:** writes `"provider": "github"` or `"provider": "gitlab"` under `git` in `.cursor/agent-kit.config.json`, the same field Settings → Kit config edits. Every other byte of the file stays as it was. Saving needs the repository's top folder to be the open folder (that is the file Colony reads), and the file must already exist: run `/agent-kit-onboard` first if it does not.

The block disappears once `git.provider` is set. To change the provider later, use Settings → Kit config.

## Logging in

Colony never runs the login itself (it is interactive). When the CLI is missing or logged out, the Pull requests card, the CI/CD tab and the first-run block show the exact command to run in a terminal:

| Provider | Install | Login |
|---|---|---|
| GitHub | <https://cli.github.com> | `gh auth login` |
| GitLab | <https://gitlab.com/gitlab-org/cli> (1.133 or later) | `glab auth login --hostname <host>` (the `origin` host, or the host typed in the first-run block) |

Host names are validated before they reach a command (letters, digits, dots and hyphens, an optional `:port`, no leading `-`) and are passed as a separate argument, never through a shell.

## Environment

| Variable | Effect |
|---|---|
| `COLONY_GH_BIN` | Use this `gh` binary instead of the one on `PATH`. |
| `COLONY_GLAB_BIN` | Use this `glab` binary instead of the one on `PATH`. |

Colony sets a non-interactive environment on every spawn:

| CLI | Variables |
|---|---|
| `gh` | `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1`, `NO_COLOR=1` |
| `glab` | `GLAB_SEND_TELEMETRY=false` (glab sends usage data to the instance by default; this keeps Colony's no-telemetry promise), `GLAB_NO_PROMPT=1`, `GLAB_CHECK_UPDATE=false`, `GLAB_SHOW_WHATS_NEW=false`, `NO_COLOR=1` |

## Differences on GitLab

GitLab records are mapped into the same shape as GitHub's, so the cards, gates and typed-yes rules are the same. Where GitLab differs:

- **Update branch:** `update-branch` (a merge of the base into the head) is GitHub-only. On GitLab the Pull requests card offers `rebase-branch` instead (`glab mr rebase <iid>`), behind its own approval card with a typed `yes`. It is refused for a fork MR and when the source branch is `main`, the staging branch or another long-lived branch. A rebase changes the head, so pending merge cards for that MR need a new approval.
- **Merge:** always `glab mr merge <iid> --yes --auto-merge=false --sha <head>` (plus `--squash` when the rule's method is squash). Colony never enables auto-merge and never passes a remove-source-branch flag.
- **Promote and staging sync:** refused when the project is fast-forward only, when its squash option is "always", when the MR has squash ticked, or when the MR would delete its source branch on merge; the refusal names the setting to change. MRs Colony opens for a promote or a staging sync are created with source-branch removal off.
- **Kit helpers:** `agent-kit promote rules`, `agent-kit promote wait` and the Ship lane snapshot read GitHub through `gh`. On a GitLab folder they show "not available on GitLab yet" instead of failing.
- **Not shown on GitLab:** the Bot author filter (GitLab has no bot flag on an author), additions and deletions, and approvals.
