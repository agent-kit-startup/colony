.pragma library
// Pure logic of the Colony bar panel (Colony.qml owns the button and the popup, PanelBody.qml
// draws the popup's content): read `colony status --bar`, list what the keyboard can reach,
// and give the argv of each command. No QML types here, so scripts/omarchy-panel.test.mjs
// runs it under node.
//
// `colony status --bar` from schemaVersion 1 adds `windowList` to the counts the 1.1.0 widget
// reads (text, tooltip, class, gates, runs, windows). Without schemaVersion (an older `colony`
// on PATH) the panel shows the counts only and keeps the commands that older Colony knows.
// Everything in it is untrusted text: shown as plain text, capped, and passed on only as argv.

var SCHEMA_VERSION = 1
var MAX_WINDOWS = 8
var MAX_LAUNCHES = 12
/** Launch rows drawn per window; the rest are counted ("+3 more in Colony"). */
var SHOWN_LAUNCHES = 6

var GLYPH = {
  run: String.fromCodePoint(0xf040a), // md-play
  queue: String.fromCodePoint(0xf0411), // md-playlist_play
  chat: String.fromCodePoint(0xf0b79), // md-chat
  gate: String.fromCodePoint(0xf0e47), // md-hand_back_right
  inbox: String.fromCodePoint(0xf009a), // md-bell, as the Colony Inbox menu entry
  colony: String.fromCodePoint(0xe22e) // fae-planet, as the Colony menu entries
}

/** The bar panel's commands. Each only opens something in Colony: Run plan the Run plan
 *  dialog, Run queue the Run queue lightbox; nothing runs until Start is pressed there. */
var COMMANDS = [
  { id: "run-plan", label: "Run plan", flag: "--run-plan", glyph: GLYPH.run },
  { id: "run-queue", label: "Run queue", flag: "--run-queue", glyph: GLYPH.queue },
  { id: "inbox", label: "Open Inbox", flag: "--inbox", glyph: GLYPH.inbox },
  { id: "open", label: "Open Colony", flag: "", glyph: GLYPH.colony }
]

var KINDS = { run: "Agent run", queue: "Queue run", chat: "Agent chat" }
var STATES = { starting: "starting", running: "running", gate: "gate waits" }

/** One line of plain text, at most `max` characters. */
function line(v, max) {
  if (typeof v !== "string") return ""
  var t = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim()
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}

/** Several lines (a tooltip), each one cleaned, at most `max` characters in all. */
function lines(v, max) {
  if (typeof v !== "string") return ""
  var t = v.split("\n").map(function(l) { return line(l, max) }).filter(function(l) { return l !== "" }).join("\n")
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}

function count(v) {
  return typeof v === "number" && isFinite(v) && v > 0 ? Math.min(Math.floor(v), 100000) : 0
}

/** A center tab the window can focus: `run:<n>` or `term:<n>` (Colony checks it again). */
function validTab(t) {
  return typeof t === "string" && /^(run|term):[0-9]{1,9}$/.test(t)
}

function validPid(p) {
  return typeof p === "number" && Math.floor(p) === p && p > 0 && p < 4294967296
}

function empty(tooltip) {
  return { ok: false, versioned: false, gates: 0, runs: 0, windows: 0, tooltip: tooltip, list: [] }
}

function missionOf(m) {
  if (!m || typeof m !== "object") return null
  var plan = line(m.plan, 80)
  if (plan === "") return null
  var total = count(m.total)
  return { plan: plan, done: Math.min(count(m.done), total), total: total, next: line(m.next, 160) }
}

function launchesOf(list) {
  if (!Array.isArray(list)) return []
  var out = []
  for (var i = 0; i < list.length && out.length < MAX_LAUNCHES; i++) {
    var l = list[i]
    if (!l || typeof l !== "object" || !validTab(l.tab) || !KINDS[l.kind] || !STATES[l.state]) continue
    out.push({ tab: l.tab, kind: l.kind, label: line(l.label, 80) || KINDS[l.kind], state: l.state })
  }
  return out
}

function windowOf(w) {
  if (!w || typeof w !== "object" || !validPid(w.pid)) return null
  return {
    pid: w.pid,
    name: line(w.folder, 80) || "no folder",
    gates: count(w.gates),
    runs: count(w.runs),
    control: w.control === true,
    mission: missionOf(w.mission),
    launches: launchesOf(w.launches)
  }
}

/** `colony status --bar` output, read defensively. */
function parse(raw) {
  var s
  try {
    s = JSON.parse(raw)
  } catch (e) {
    return empty("Colony: status unavailable")
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) return empty("Colony: status unavailable")
  var versioned = typeof s.schemaVersion === "number" && s.schemaVersion >= SCHEMA_VERSION
  var list = []
  if (versioned && Array.isArray(s.windowList)) {
    for (var i = 0; i < s.windowList.length && list.length < MAX_WINDOWS; i++) {
      var w = windowOf(s.windowList[i])
      if (w) list.push(w)
    }
  }
  return {
    ok: true,
    versioned: versioned,
    gates: count(s.gates),
    runs: count(s.runs),
    windows: count(s.windows),
    tooltip: lines(s.tooltip, 600) || "Colony",
    list: list
  }
}

/** The hero's status line. */
function summary(model) {
  if (!model.ok) return "Status unavailable"
  if (model.windows === 0) return "Not running"
  var parts = []
  if (model.gates > 0) parts.push(model.gates === 1 ? "1 gate waits" : model.gates + " gates wait")
  if (model.runs > 0) parts.push(model.runs === 1 ? "1 live run" : model.runs + " live runs")
  if (parts.length === 0) parts.push(model.windows === 1 ? "Idle" : model.windows + " windows, idle")
  return parts.join(" · ")
}

/** "3/6" for a mission with to-dos, "" without. */
function progress(mission) {
  return mission && mission.total > 0 ? mission.done + "/" + mission.total : ""
}

/** Run plan, Run queue and the Inbox need a running window; Run plan and Run queue also a
 *  Colony that knows them (versioned status). Open Colony always works: it starts Colony. */
function commandEnabled(id, model) {
  if (id === "open") return true
  if (!model.ok || model.windows === 0) return false
  if (id === "inbox") return true
  return model.versioned
}

function launchKey(w, l) {
  return "launch:" + w.pid + ":" + l.tab
}

/** What the keyboard reaches, in reading order: each window's launch rows that can be
 *  focused (its control socket answers), then the enabled commands. */
function rows(model) {
  var out = []
  for (var i = 0; i < model.list.length; i++) {
    var w = model.list[i]
    var shown = w.launches.slice(0, SHOWN_LAUNCHES)
    for (var j = 0; j < shown.length; j++) {
      if (w.control) out.push({ key: launchKey(w, shown[j]), kind: "launch", pid: w.pid, tab: shown[j].tab })
    }
  }
  for (var c = 0; c < COMMANDS.length; c++) {
    if (commandEnabled(COMMANDS[c].id, model)) out.push({ key: "command:" + COMMANDS[c].id, kind: "command", id: COMMANDS[c].id })
  }
  return out
}

function indexOfKey(list, key) {
  for (var i = 0; i < list.length; i++) if (list[i].key === key) return i
  return -1
}

/** The key `step` rows away from `key` (clamped); the first row when `key` is gone. */
function move(list, key, step) {
  if (list.length === 0) return ""
  var i = indexOfKey(list, key)
  if (i < 0) return list[0].key
  return list[Math.max(0, Math.min(list.length - 1, i + step))].key
}

/** The row for `key`, or null. */
function rowFor(list, key) {
  var i = indexOfKey(list, key)
  return i < 0 ? null : list[i]
}

/** The argv a row runs (`command` is the widget's colonyCommand), or null. A launch row asks
 *  its own window over that window's control socket and never starts Colony. */
function argv(row, command) {
  if (!row) return null
  if (row.kind === "launch") {
    if (!validTab(row.tab) || !validPid(row.pid)) return null
    return [command, "--focus-tab=" + row.tab, "--window=" + row.pid]
  }
  for (var i = 0; i < COMMANDS.length; i++) {
    if (COMMANDS[i].id === row.id) return COMMANDS[i].flag ? [command, COMMANDS[i].flag] : [command]
  }
  return null
}
