// First-run forge choice (ADR 2026-12-05 colony-forge-provider-layer, p3): the Pull requests
// card's block from src/forgesetup.ts, rendered on the small DOM of ./test-dom.mjs with the
// Tauri commands answered by fixtures. The backend half (host validation, the auth argv, the
// exit-code-only check, the kitconfig write) is unit-tested in src-tauri/src/forge/setup.rs.
// Run: pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { elements, liveSinks, setInvoke } from "./test-dom.mjs";

const { ForgeSetupBlock, authLine, choiceOf, showForgeSetup } = await import("../src/forgesetup.ts");
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const tick = () => new Promise((r) => setTimeout(r, 0));
const find = (root, pred) => elements(root).find(pred);
const byData = (root, key, value) => find(root, (e) => e.dataset[key] === value);

const SETUP = { needed: true, suggested: "gitlab", host: "git.example.com", hint: null, canSave: true };
const authOk = (provider, host) => ({ provider, installed: true, authenticated: true, login: provider === "gitlab" ? (host ? `glab auth login --hostname ${host}` : "glab auth login") : "gh auth login", install: "", host, hostHint: null, error: null });

test("the first-run decision: only when the kit config has no git.provider", () => {
  assert.equal(showForgeSetup(SETUP), true);
  assert.equal(showForgeSetup({ ...SETUP, needed: false }), false, "git.provider is set");
  assert.equal(showForgeSetup(null), false, "no folder, or the backend failed");
  assert.equal(showForgeSetup(undefined), false);
  assert.equal(choiceOf(SETUP), "gitlab", "preselected from the origin host");
  assert.equal(choiceOf({ ...SETUP, suggested: "github" }), "github");
  assert.equal(choiceOf({ ...SETUP, suggested: "bitbucket" }), "github", "anything else falls back to GitHub, as the resolver does");
});

test("the login line: install hint, the exact login command, or logged in", () => {
  const base = { provider: "gitlab", installed: true, authenticated: false, login: "glab auth login --hostname git.example.com", install: "Install the GitLab CLI (glab) 1.133 or later: https://gitlab.com/gitlab-org/cli", host: "git.example.com" };
  const missing = authLine({ ...base, installed: false });
  assert.ok(!missing.ok && missing.text.includes("glab is not installed") && missing.text.includes("1.133"));
  assert.equal(missing.command, "glab auth login --hostname git.example.com");
  const out = authLine(base);
  assert.ok(!out.ok && out.text.includes("not logged in on git.example.com") && out.text.includes("never runs the login"));
  assert.equal(out.command, base.login);
  assert.deepEqual(authLine({ ...base, authenticated: true }), { ok: true, text: "glab is logged in on git.example.com.", command: null });
  assert.deepEqual(authLine({ provider: "github", installed: true, authenticated: true, login: "gh auth login", install: "" }), { ok: true, text: "gh is logged in.", command: null });
});

test("the block: shown only when needed, GitLab preselected with the origin host, saved through kitconfig", async () => {
  const calls = [];
  let answer = (cmd, args) => {
    if (cmd === "forge_auth_check") return authOk(args.provider, args.host);
    if (cmd === "kit_config_set_provider") return { exists: true };
    throw new Error(cmd);
  };
  setInvoke(async (cmd, args) => {
    calls.push([cmd, args]);
    return answer(cmd, args);
  });
  const statuses = [];
  let saved = 0;
  const block = new ForgeSetupBlock({ status: (m) => statuses.push(m), saved: () => saved++ });

  block.update({ ...SETUP, needed: false });
  assert.equal(block.el.hidden, true);
  assert.equal(calls.length, 0, "not needed: nothing is checked");
  block.update(null);
  assert.equal(block.el.hidden, true);

  block.update(SETUP);
  await tick();
  assert.equal(block.el.hidden, false);
  const pressed = (id) => byData(block.el, "choice", id).getAttribute("aria-pressed");
  assert.equal(pressed("gitlab"), "true");
  assert.equal(pressed("github"), "false");
  const input = byData(block.el, "field", "forge-host");
  assert.equal(input.value, "git.example.com", "prefilled from the origin remote");
  assert.deepEqual(calls.at(-1), ["forge_auth_check", { provider: "gitlab", host: "git.example.com" }]);
  assert.match(byData(block.el, "forgeAuth", "").textContent, /glab is logged in on git\.example\.com/);

  // A list refresh with the same state keeps the typed host and checks nothing again.
  input.value = "gitlab.other.org";
  const n = calls.length;
  block.update({ ...SETUP });
  assert.equal(input.value, "gitlab.other.org");
  assert.equal(calls.length, n);

  // A typed host goes to the backend as typed (validated there); its mismatch hint is text.
  answer = (cmd, args) => ({ ...authOk(args.provider, args.host), authenticated: false, hostHint: "The origin remote is on git.example.com: glab resolves the host from the remote" });
  input.dispatchEvent({ type: "change" });
  await tick();
  assert.deepEqual(calls.at(-1), ["forge_auth_check", { provider: "gitlab", host: "gitlab.other.org" }]);
  const hint = byData(block.el, "forgeHostHint", "");
  assert.equal(hint.hidden, false);
  assert.match(hint.textContent, /resolves the host from the remote/);
  assert.equal(byData(block.el, "forgeLogin", "").textContent, "glab auth login --hostname gitlab.other.org", "the backend's command, shown as text");

  // A refused host shows the backend's reason; nothing else is rendered from it.
  answer = () => {
    throw new Error('Not a host name: "a;rm -rf /" (letters, digits, dots and hyphens, optionally :port)');
  };
  input.value = "a;rm -rf /";
  input.dispatchEvent({ type: "change" });
  await tick();
  assert.match(byData(block.el, "forgeAuth", "").textContent, /Not a host name/);
  assert.equal(byData(block.el, "forgeLogin", ""), undefined, "no login command for a refused host");

  // GitHub: no host field, gh auth status with no host.
  answer = (cmd, args) => (cmd === "forge_auth_check" ? { ...authOk(args.provider, null), authenticated: false } : { exists: true });
  byData(block.el, "choice", "github").click();
  await tick();
  assert.equal(pressed("github"), "true");
  assert.equal(find(block.el, (e) => e.className === "forge-setup-host").hidden, true, "no host field for GitHub");
  assert.deepEqual(calls.at(-1), ["forge_auth_check", { provider: "github", host: null }]);
  assert.equal(byData(block.el, "forgeLogin", "").textContent, "gh auth login");

  // Save writes git.provider through the kitconfig command, and nothing else.
  byData(block.el, "act", "forge-setup-save").click();
  await tick();
  assert.deepEqual(calls.at(-1), ["kit_config_set_provider", { provider: "github" }]);
  assert.equal(saved, 1);
  assert.equal(block.el.hidden, true, "gone at once, before the card reloads");
  assert.ok(statuses.at(-1).includes("git.provider set to github"));
  assert.ok(!calls.some(([c]) => c === "kit_config_write_raw" || c === "kit_config_set"), "no raw write, no other field");
  assert.ok(!calls.some(([, a]) => a && "hostname" in a), "the host is never saved");

  // Once git.provider is set the block goes away.
  block.update({ ...SETUP, needed: false });
  assert.equal(block.el.hidden, true);
  assert.deepEqual(liveSinks(), [], "rendered as text: no markup sink written");
});

test("the block cannot save when the open folder is not the repository top", async () => {
  setInvoke(async (cmd, args) => authOk(args.provider, args.host));
  const block = new ForgeSetupBlock({ status: () => {}, saved: () => {} });
  block.update({ ...SETUP, canSave: false });
  await tick();
  const save = byData(block.el, "act", "forge-setup-save");
  assert.equal(save.disabled, true);
  assert.match(save.title, /repository's top folder/);
});

test("source: the block sits beside the PR list, never in front of it; text only; border-only selection", async () => {
  const forge = await read("src/forge.ts");
  const setup = await read("src/forgesetup.ts");
  const css = await read("src/hostreq.css");
  assert.match(forge, /this\.hintEl, this\.setup\.el, this\.filtersEl/);
  assert.match(forge, /saved: \(\) => this\.reloadAfterSave\(\)/);
  assert.match(forge, /if \(this\.loading\) this\.reloadQueued = true;/, "a save during a load reloads once that load ends");
  assert.match(forge, /void forgeSetupApi\.setup\(\)\.then\(\(s\) => this\.setup\.update\(s\), \(\) => this\.setup\.update\(null\)\);/, "not awaited: the list loads as before");
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(setup));
  assert.ok(!/show-token|GITLAB_TOKEN|GH_TOKEN/.test(setup));
  const selected = css.match(/button\.forge-choice\[aria-pressed="true"\] \{([^}]*)\}/);
  assert.ok(selected, "a selected rule");
  assert.equal(selected[1].trim(), "border-color: var(--blue);", "the selected option changes only its border colour");
  const block = css.slice(css.indexOf("/* First-run forge choice")).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/border-left|inset|box-shadow/.test(block), "no accent bar or inset shadow");
});
