//! Native menu bar (File, View, Go, Terminal, Run, Help; kit ADR 2026-10-24 amend 2026-11-11).
//! The items come from `src/menu.json`, the one
//! command source: its `menus` are this bar, its `config` the action rows of the Settings
//! view (settings only; the window renders those, never here). Every id sits in exactly one
//! of the two and is a key of the window's action map (src/main.ts `runAction`); the tests
//! below check that against main.ts. A click emits `colony-menu` with the item id to the
//! main window; the window runs the action.
//!
//! No accelerators and no mnemonics: GTK binds them on the window, before the webview,
//! and would take Ctrl+P, Alt+F, ... from the terminals and the editor. The window's own
//! keyboard handler keeps the shortcuts.

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuBuilder, MenuItemKind, Submenu, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::AppState;

/// The event the window listens to (payload: the item id).
pub const EVENT: &str = "colony-menu";

const SPEC: &str = include_str!("../../src/menu.json");

#[derive(Deserialize, Debug)]
struct Spec {
    menus: Vec<SpecMenu>,
    /// The groups of the Settings view, in order (src/main.ts renders them).
    #[serde(default)]
    groups: Vec<String>,
    /// The action rows of the Settings view (src/main.ts renders them; not in the bar).
    #[serde(default)]
    config: Vec<SpecItem>,
}

#[derive(Deserialize, Debug)]
struct SpecMenu {
    label: String,
    items: Vec<SpecItem>,
}

#[derive(Deserialize, Debug)]
struct SpecItem {
    #[serde(default)]
    id: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    separator: bool,
    /// A `config` row: the group label of the Settings view it sits under.
    #[serde(default)]
    group: String,
    /// A submenu of a bar menu (View → Splits): its own items, one level deep; the submenu
    /// itself has a label and no id.
    #[serde(default)]
    items: Vec<SpecItem>,
}

impl SpecItem {
    fn is_submenu(&self) -> bool {
        !self.items.is_empty()
    }
}

/// The action items of one menu, a submenu's items in its place, separators left out.
fn actions(items: &[SpecItem]) -> impl Iterator<Item = &SpecItem> {
    items.iter().filter(|i| !i.separator).flat_map(|i| if i.is_submenu() { i.items.iter().filter(|c| !c.separator).collect::<Vec<_>>() } else { vec![i] })
}

/// One menu of the installed menu bar, read back from the window (COLONY_SMOKE, tests).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MenuState {
    label: String,
    items: Vec<MenuItemState>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MenuItemState {
    id: String,
    label: String,
    enabled: bool,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b':')
}

fn parse_str(text: &str) -> Result<Spec, String> {
    let spec: Spec = serde_json::from_str(text).map_err(|e| format!("src/menu.json: {e}"))?;
    let mut seen = std::collections::HashSet::new();
    let mut check = |i: &SpecItem| {
        if !valid_id(&i.id) || !seen.insert(i.id.clone()) {
            return Err(format!("src/menu.json: bad or duplicate id {:?}", i.id));
        }
        if i.label.trim().is_empty() || i.label.contains('&') || i.label.contains('_') {
            return Err(format!("src/menu.json: label of {} is empty or has a mnemonic marker", i.id));
        }
        Ok(())
    };
    for m in &spec.menus {
        if m.label.trim().is_empty() || m.items.is_empty() {
            return Err("src/menu.json: a menu without a label or items".into());
        }
        for i in m.items.iter().filter(|i| !i.separator) {
            if !i.is_submenu() {
                check(i)?;
                continue;
            }
            // A submenu: a plain label, no id, one level of plain items.
            if !i.id.is_empty() || i.label.trim().is_empty() || i.label.contains('&') || i.label.contains('_') {
                return Err(format!("src/menu.json: the submenu {:?} of {} needs a plain label and no id", i.label, m.label));
            }
            for c in i.items.iter().filter(|c| !c.separator) {
                if c.is_submenu() {
                    return Err(format!("src/menu.json: the submenu {:?} nests another one", i.label));
                }
                check(c)?;
            }
        }
    }
    // One id, one place: a Settings row may not repeat a menu bar item (nor carry a separator:
    // the Settings view draws its own groups).
    for i in &spec.config {
        check(i)?;
        if !spec.groups.contains(&i.group) {
            return Err(format!("src/menu.json: the Settings row {} names no group of `groups`", i.id));
        }
    }
    let mut seen_groups = std::collections::HashSet::new();
    if spec.groups.iter().any(|g| g.trim().is_empty() || !seen_groups.insert(g)) {
        return Err("src/menu.json: `groups` has an empty or duplicate group".into());
    }
    Ok(spec)
}

fn parse() -> Result<Spec, String> {
    parse_str(SPEC)
}

/// Every action id of the menu bar, in menu order.
pub fn ids() -> Vec<String> {
    parse().map(|s| s.menus.iter().flat_map(|m| actions(&m.items).map(|i| i.id.clone()).collect::<Vec<_>>()).collect()).unwrap_or_default()
}

fn spec() -> tauri::Result<Spec> {
    parse().map_err(|e| tauri::Error::Io(std::io::Error::other(e)))
}

fn submenu<R: Runtime, M: Manager<R>>(manager: &M, m: &SpecMenu) -> tauri::Result<Submenu<R>> {
    build_items(manager, &m.label, &m.items)
}

fn build_items<R: Runtime, M: Manager<R>>(manager: &M, label: &str, items: &[SpecItem]) -> tauri::Result<Submenu<R>> {
    let mut sub = SubmenuBuilder::new(manager, label);
    for i in items {
        sub = if i.separator {
            sub.separator()
        } else if i.is_submenu() {
            sub.item(&build_items(manager, &i.label, &i.items)?)
        } else {
            sub.text(i.id.as_str(), &i.label)
        };
    }
    sub.build()
}

/// The menu bar for the main window (native title bar).
pub fn build<R: Runtime, M: Manager<R>>(manager: &M) -> tauri::Result<Menu<R>> {
    let mut bar = MenuBuilder::new(manager);
    for m in &spec()?.menus {
        bar = bar.item(&submenu(manager, m)?);
    }
    bar.build()
}

/// Custom title bar: no GTK menu bar above the webview (it would sit over Colony's own
/// title bar); the title bar's File / View / Go / Terminal / Run / Help buttons open the same menu, by
/// index, as a native popup under the button (logical coordinates in the window).
#[tauri::command]
pub fn menu_popup(window: tauri::WebviewWindow, index: usize, x: f64, y: f64) -> Result<(), String> {
    let spec = spec().map_err(|e| e.to_string())?;
    let m = spec.menus.get(index).ok_or_else(|| format!("No menu {index}"))?;
    let sub = submenu(&window, m).map_err(|e| e.to_string())?;
    window.popup_menu_at(&sub, tauri::LogicalPosition::new(x, y)).map_err(|e| e.to_string())
}

/// A menu click (or the smoke's): hand a known id to the main window.
pub fn forward<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    if !ids().iter().any(|x| x == id) {
        return Err(format!("Unknown menu item: {id}"));
    }
    app.emit_to("main", EVENT, id).map_err(|e| e.to_string())
}

/// The installed menu bar as the window has it (empty when it has none).
#[tauri::command]
pub fn menu_state(window: tauri::WebviewWindow) -> Result<Vec<MenuState>, String> {
    let Some(bar) = window.menu() else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    for kind in bar.items().map_err(|e| e.to_string())? {
        let MenuItemKind::Submenu(sub) = kind else { continue };
        let mut items = Vec::new();
        for item in sub.items().map_err(|e| e.to_string())? {
            // A submenu's items are listed in its place (View → Splits).
            let inner = match item {
                MenuItemKind::Submenu(s) => s.items().map_err(|e| e.to_string())?,
                other => vec![other],
            };
            for item in inner {
                if let MenuItemKind::MenuItem(i) = item {
                    items.push(MenuItemState { id: i.id().0.clone(), label: i.text().map_err(|e| e.to_string())?, enabled: i.is_enabled().map_err(|e| e.to_string())? });
                }
            }
        }
        out.push(MenuState { label: sub.text().map_err(|e| e.to_string())?, items });
    }
    Ok(out)
}

/// COLONY_SMOKE only: the same path as a click on a menu item (refused when the smoke is off).
#[tauri::command]
pub fn smoke_menu_click(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    if state.startup.lock().ok().and_then(|s| s.smoke.clone()).is_none() {
        return Err("not a smoke run".into());
    }
    forward(&app, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec_parses_with_unique_plain_ids() {
        let spec = parse().unwrap();
        let labels: Vec<&str> = spec.menus.iter().map(|m| m.label.as_str()).collect();
        assert_eq!(labels, ["File", "View", "Go", "Terminal", "Run", "Help"]);
        let ids = ids();
        assert!(ids.len() >= 20, "{ids:?}");
        for want in ["open-folder", "close-window", "terminal", "quick-open", "commands", "run-plan", "interactive", "about"] {
            assert!(ids.iter().any(|i| i == want), "missing {want}");
        }
    }

    /// The ids of one menu of the bar, in order (separators left out).
    fn menu_ids(label: &str) -> Vec<String> {
        let spec = parse().unwrap();
        let m = spec.menus.iter().find(|m| m.label == label).unwrap_or_else(|| panic!("no {label} menu"));
        actions(&m.items).map(|i| i.id.clone()).collect()
    }

    /// The six-menu tree (kit ADR 2026-10-24 amend 2026-11-11, point 1): each id in the menu
    /// its name suggests, in this order. Moving an id to another menu is a decision.
    #[test]
    fn the_six_menus_hold_their_ids() {
        assert_eq!(menu_ids("File"), ["new-window", "open-folder", "new-file", "new-folder", "save", "save-as", "open-in-editor", "file-manager", "settings", "close-window"]);
        let view = menu_ids("View");
        assert_eq!(view.iter().filter(|i| i.starts_with("view:")).count(), 14, "{view:?}");
        assert_eq!(view[..14].iter().filter(|i| i.starts_with("view:")).count(), 14, "the rail items come first: {view:?}");
        assert_eq!(view[13], "view:workspace", "Workspace last, as on the rail: {view:?}");
        // The game item's toggle (amend 2026-11-19, point 4): after the rail rows, before the rest.
        assert_eq!(view[14], "rail-game");
        assert_eq!(view[15..19], ["explorer", "explorer-collapse", "explorer-refresh", "refresh"]);
        assert_eq!(view[19..], ["split-right", "split-down", "pane-close", "pane-focus-left", "pane-focus-right", "pane-focus-up", "pane-focus-down", "pane-focus-next", "pane-focus-prev", "tab-to-pane-left", "tab-to-pane-right", "tab-to-pane-up", "tab-to-pane-down", "pane-swap-left", "pane-swap-right", "pane-swap-up", "pane-swap-down", "pane-move-left", "pane-move-right", "pane-move-up", "pane-move-down", "pane-resize-left", "pane-resize-right", "pane-resize-up", "pane-resize-down", "pane-equalize", "pane-zoom", "pane-layout-reset"]);
        assert_eq!(menu_ids("Go"), ["quick-open", "commands", "explorer-reveal", "nav-back", "nav-forward", "focus-region-next", "focus-region-prev"]);
        assert_eq!(menu_ids("Terminal"), ["new-terminal", "terminal", "dock:bottom", "dock:top", "dock:side", "term-to-panel", "term-to-editor", "term-placement-reset"]);
        assert_eq!(menu_ids("Run"), ["run-plan", "run-queue", "run-elsewhere", "interactive", "start-project", "backlog-add", "hotfix", "qa", "git-staging", "git-prod"]);
        assert_eq!(menu_ids("Help"), ["about", "shortcuts", "check-updates"]);
        // Engine… is a setting: a Settings row, not a Run item.
        assert!(config_ids().iter().any(|i| i == "engine") && !ids().iter().any(|i| i == "engine"));
    }

    /// The rail items of the View menu follow the rail's own order (main.ts RAIL).
    #[test]
    fn view_lists_the_rail_in_rail_order() {
        let rail: Vec<String> = main_ts_block("const RAIL: RailItem[] = [", "\n];").lines().filter_map(|l| l.trim_start().strip_prefix("{ id: \"")?.split('"').next().map(|id| format!("view:{id}"))).collect();
        assert_eq!(rail.len(), 14, "{rail:?}");
        assert_eq!(menu_ids("View")[..14], rail[..]);
    }

    /// Terminal tabs move between the editor area and the panel (kit ADR 2026-10-24 amend
    /// 2026-11-07): the two move actions live in the Terminal menu, after the dock items, so
    /// the palette lists them (its keyboard path; no accelerator).
    #[test]
    fn terminal_move_actions_are_in_terminal() {
        let term = menu_ids("Terminal");
        let at = |id: &str| term.iter().position(|i| i == id).unwrap_or_else(|| panic!("{id} not in Terminal: {term:?}"));
        assert!(at("dock:side") < at("term-to-panel") && at("term-to-panel") < at("term-to-editor"), "{term:?}");
    }

    /// Free tiling (kit ADR 2026-10-24 amend 2026-11-19, point 4): the split actions live in a
    /// Splits submenu at the end of View, so View does not grow by a row per action; one level
    /// deep, a plain label and no id of its own.
    #[test]
    fn splits_live_in_a_view_submenu() {
        let spec = parse().unwrap();
        let view = spec.menus.iter().find(|m| m.label == "View").unwrap();
        let last = view.items.last().unwrap();
        assert!(last.is_submenu() && last.label == "Splits" && last.id.is_empty(), "{last:?}");
        let split: Vec<&str> = last.items.iter().filter(|i| !i.separator).map(|i| i.id.as_str()).collect();
        // t2 split and close; t3 focus, move the tab, swap and move the pane, resize, equalize,
        // zoom (plan colony-free-tiling-2026-11-14).
        assert_eq!(split, ["split-right", "split-down", "pane-close", "pane-focus-left", "pane-focus-right", "pane-focus-up", "pane-focus-down", "pane-focus-next", "pane-focus-prev", "tab-to-pane-left", "tab-to-pane-right", "tab-to-pane-up", "tab-to-pane-down", "pane-swap-left", "pane-swap-right", "pane-swap-up", "pane-swap-down", "pane-move-left", "pane-move-right", "pane-move-up", "pane-move-down", "pane-resize-left", "pane-resize-right", "pane-resize-up", "pane-resize-down", "pane-equalize", "pane-zoom", "pane-layout-reset"]);
        assert!(view.items[..view.items.len() - 1].iter().all(|i| !i.is_submenu()), "one Splits submenu");
        let bar = ids();
        for id in split {
            assert!(bar.iter().any(|i| i == id), "{id} is a menu bar id");
        }
    }

    #[test]
    fn a_submenu_is_one_level_with_a_plain_label() {
        let bad_nest = r#"{"menus":[{"label":"View","items":[{"label":"A","items":[{"label":"B","items":[{"id":"x","label":"X"}]}]}]}]}"#;
        assert!(parse_str(bad_nest).unwrap_err().contains("nests"));
        let with_id = r#"{"menus":[{"label":"View","items":[{"id":"s","label":"S","items":[{"id":"x","label":"X"}]}]}]}"#;
        assert!(parse_str(with_id).unwrap_err().contains("no id"));
        let dup = r#"{"menus":[{"label":"View","items":[{"id":"x","label":"X"},{"label":"S","items":[{"id":"x","label":"Again"}]}]}]}"#;
        assert!(parse_str(dup).unwrap_err().contains("duplicate"));
        let ok = r#"{"menus":[{"label":"View","items":[{"id":"x","label":"X"},{"label":"S","items":[{"id":"y","label":"Y"}]}]}]}"#;
        let spec = parse_str(ok).unwrap();
        assert_eq!(actions(&spec.menus[0].items).map(|i| i.id.as_str()).collect::<Vec<_>>(), ["x", "y"]);
    }

    const MAIN_TS: &str = include_str!("../../src/main.ts");

    /// The action ids of the Settings view (settings only; never in the menu bar).
    fn config_ids() -> Vec<String> {
        parse().unwrap().config.into_iter().map(|i| i.id).collect()
    }

    /// The text of `main.ts` from `start` to the first `end` after it.
    fn main_ts_block(start: &str, end: &str) -> &'static str {
        let from = MAIN_TS.find(start).unwrap_or_else(|| panic!("main.ts has no {start:?}"));
        let rest = &MAIN_TS[from..];
        &rest[..rest.find(end).unwrap_or_else(|| panic!("main.ts: {start:?} has no {end:?}"))]
    }

    /// The keys of the ACTIONS map in main.ts: its lines at a 2-space indent, `"a:b": ...` or `a: ...`.
    fn action_keys() -> Vec<String> {
        main_ts_block("const ACTIONS", "\n};")
            .lines()
            .filter_map(|l| {
                let entry = l.strip_prefix("  ").filter(|e| !e.starts_with(' '))?;
                let key = match entry.strip_prefix('"') {
                    Some(quoted) => quoted.split_once("\":")?.0,
                    None => entry.split_once(':')?.0,
                };
                valid_id(key).then(|| key.to_string())
            })
            .collect()
    }

    /// The quoted strings of a `[...]` list in main.ts that starts after `start`.
    fn quoted_list(after: &str) -> Vec<String> {
        main_ts_block(after, "]").split('"').skip(1).step_by(2).map(String::from).collect()
    }

    /// Every `view:<id>` the window resolves: the rail items, and Workspace's sections.
    fn view_ids() -> Vec<String> {
        let rail = main_ts_block("const RAIL: RailItem[] = [", "\n];");
        let mut out: Vec<String> = rail
            .lines()
            .filter(|l| l.contains("views: "))
            .filter_map(|l| l.split("id: \"").nth(1)?.split('"').next().map(|id| format!("view:{id}")))
            .collect();
        out.extend(quoted_list("const WORKSPACE_SECTIONS = [").into_iter().map(|v| format!("view:{v}")));
        out
    }

    #[test]
    fn no_action_is_in_both_the_menu_bar_and_config() {
        let bar = ids();
        let config = config_ids();
        assert!(!config.is_empty(), "Config has no action rows");
        for id in &config {
            assert!(!bar.contains(id), "{id} is in the menu bar and in Config");
        }
    }

    /// The settings the Settings view may hold as action rows (kit ADR 2026-10-24 amend
    /// 2026-11-11, point 2; Skin, Title bar and Rail are markup in main.ts, under Appearance):
    /// the Engine panel, the Omarchy integration and the raw settings.json, each with the
    /// group label it sits under. Views, commands and About live in the menu bar: a new id
    /// here is a decision.
    const CONFIG_SETTINGS: &[(&str, &str)] = &[("engine", "Engine"), ("omarchy", "Integrations"), ("settings-json", "Files")];

    /// The Settings view's groups, in order (kit ADR 2026-10-24 amend 2026-11-19 point 7).
    /// Appearance is the view's markup in main.ts; App updates, Editor and files and Kit
    /// config are rendered by their modules; the rest hold the CONFIG_SETTINGS rows.
    const SETTINGS_GROUPS: &[&str] = &["Appearance", "App updates", "Engine", "Editor and files", "Kit config", "Integrations", "Files"];

    #[test]
    fn settings_groups_are_in_adr_order() {
        let spec = parse().unwrap();
        assert_eq!(spec.groups, SETTINGS_GROUPS);
        let markup = main_ts_block("<div id=\"settings-pane\"", "</div>\n<div id=\"quick\"");
        assert_eq!(markup.matches("data-group=").count(), 1, "the markup holds Appearance only");
        assert!(markup.contains("data-group=\"Appearance\""));
        assert!(parse_str(r#"{"menus":[],"groups":["A"],"config":[{"id":"x","label":"X","group":"B"}]}"#).is_err(), "a row outside `groups`");
        assert!(parse_str(r#"{"menus":[],"groups":["A","A"],"config":[]}"#).is_err(), "a duplicate group");
    }

    #[test]
    fn config_holds_settings_only() {
        let rows: Vec<(String, String)> = parse().unwrap().config.into_iter().map(|i| (i.id, i.group)).collect();
        let want: Vec<(String, String)> = CONFIG_SETTINGS.iter().map(|(id, group)| (id.to_string(), group.to_string())).collect();
        assert_eq!(rows, want, "the Settings view holds settings only, each under its group (CONFIG_SETTINGS)");
        // Its action rows come from menu.json, not from markup in main.ts.
        let markup = main_ts_block("<div id=\"settings-pane\"", "</div>\n<div id=\"quick\"");
        assert!(!markup.contains("data-cmd"), "main.ts hard-codes a Settings action row: {markup}");
    }

    /// One Settings surface (kit ADR 2026-10-24 amend 2026-11-11, point 2): `settings` (the
    /// gear and File → Settings…) shows the view, the raw file opens from the one
    /// `settings-json` row, and Settings is no Workspace section.
    #[test]
    fn settings_is_one_view() {
        let spec = parse().unwrap();
        let file = spec.menus.iter().find(|m| m.label == "File").unwrap();
        let item = file.items.iter().find(|i| i.id == "settings").unwrap();
        assert_eq!(item.label, "Settings…", "the File item names the view, not the file");
        let actions = main_ts_block("const ACTIONS", "\n};");
        assert!(actions.contains("\n  settings: () => showSettings(),"), "File → Settings… shows the Settings view");
        assert!(actions.contains("\n  \"settings-json\": () => openSettings(),"), "Open settings.json opens the raw file");
        assert!(MAIN_TS.contains("$(\"btn-settings\").addEventListener(\"click\", () => showSettings());"), "the gear shows the same view");
        assert!(!view_ids().iter().any(|v| v == "view:config"), "Settings is not a Workspace section");
        assert!(!main_ts_block("const RAIL: RailItem[] = [", "\n];").contains("config"), "the Workspace tooltip names no Config");
    }

    #[test]
    fn the_rail_has_no_more_menu() {
        // (`top-more-menu` is the top bar's overflow of agent actions, not the rail's More.)
        for gone in ["\"btn-more\"", "\"more-menu\"", "toggleMore", "OFF_RAIL_VIEWS"] {
            assert!(!MAIN_TS.contains(gone), "{gone}: no More menu and no off-rail views (ADR 2026-10-24 amend 2026-10-28)");
        }
    }

    #[test]
    fn every_action_is_in_exactly_one_menu() {
        let keys = action_keys();
        assert!(keys.len() >= 20 && keys.iter().any(|k| k == "new-terminal") && keys.iter().any(|k| k == "settings"), "{keys:?}");
        let all: Vec<String> = ids().into_iter().chain(config_ids()).collect();
        for k in &keys {
            assert_eq!(all.iter().filter(|i| *i == k).count(), 1, "action {k} is not in exactly one of the menu bar and Config");
        }
        let views = view_ids();
        for id in &all {
            if id.starts_with("view:") {
                assert!(views.contains(id), "{id} names no view ({views:?})");
            } else {
                assert!(keys.contains(id), "{id} has no action in main.ts ACTIONS");
            }
        }
    }

    #[test]
    fn view_items_resolve() {
        let views = view_ids();
        for want in ["view:mission", "view:ship", "view:workspace", "view:plans", "view:memory", "view:flight", "view:activity", "view:terminals"] {
            assert!(views.iter().any(|v| v == want), "{want} not in {views:?}");
        }
        assert!(!views.iter().any(|v| v == "view:terminal"), "Terminal is a toggle, not a view");
    }

    #[test]
    fn a_duplicate_id_is_refused() {
        let twice_in_bar = r#"{"menus":[{"label":"A","items":[{"id":"x","label":"X"},{"id":"x","label":"X again"}]}]}"#;
        assert!(parse_str(twice_in_bar).is_err());
        let bar_and_config = r#"{"menus":[{"label":"A","items":[{"id":"x","label":"X"}]}],"config":[{"id":"x","group":"G","label":"X"}]}"#;
        assert!(parse_str(bar_and_config).is_err());
        let twice_in_config = r#"{"menus":[{"label":"A","items":[{"id":"x","label":"X"}]}],"config":[{"id":"y","group":"G","label":"Y"},{"id":"y","group":"G","label":"Y"}]}"#;
        assert!(parse_str(twice_in_config).is_err());
        let fine = r#"{"menus":[{"label":"A","items":[{"id":"x","label":"X"}]}],"groups":["G"],"config":[{"id":"y","group":"G","label":"Y"}]}"#;
        assert_eq!(parse_str(fine).map(|s| s.config.len()), Ok(1));
        let no_group = r#"{"menus":[{"label":"A","items":[{"id":"x","label":"X"}]}],"config":[{"id":"y","label":"Y"}]}"#;
        assert!(parse_str(no_group).is_err());
        let separator_in_config = r#"{"menus":[{"label":"A","items":[{"id":"x","label":"X"}]}],"config":[{"separator":true}]}"#;
        assert!(parse_str(separator_in_config).is_err());
    }

    #[test]
    fn ids_are_checked() {
        assert!(valid_id("view:plans"));
        assert!(!valid_id(""));
        assert!(!valid_id("View"));
        assert!(!valid_id("a b"));
        assert!(!valid_id(&"x".repeat(65)));
    }
}
