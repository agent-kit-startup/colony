// Colony bar widget for omarchy-shell (installed by Colony: Settings → Omarchy integration…; its
// Update brings a newer one, never on its own). The same bar-widget kind as Omarchy's agents
// plugin: this file owns the bar button and the popup (a KeyboardPanel), PanelBody.qml draws
// the popup's content and Model.js holds the logic.
//
// Polls `colony status --bar`, which aggregates the status files the running Colony windows
// keep in $XDG_RUNTIME_DIR/colony/ (Waybar-style JSON, plus the versioned `windowList`). The
// button is the Colony mark (colony-icon.svg, written next to this file), white and tinted with
// the bar's foreground, or its urgent colour while a gate waits (the Tray's MultiEffect pattern).
// Left click (or `omarchy-shell missionkit.colony toggle`) opens the panel; right click
// focuses Colony. In the panel, arrows (or hjkl) move, Enter or Space runs, Esc closes.
//
// Every command goes to Colony as argv (Util.execArgv) and only opens something there: Run plan
// and Run queue open their dialog through the single-instance socket, and nothing runs until
// Start is pressed in Colony. A live run or chat row asks its own window to show that tab.
import QtQuick
import QtQuick.Effects
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

Panel {
  id: root
  moduleName: "missionkit.colony"
  ipcTarget: "missionkit.colony"

  // The command this widget polls and starts. Colony writes its own binary name here when
  // it installs the widget (a distro package may install it under another name).
  readonly property string colonyCommand: "colony"

  property var status: Model.parse("")
  readonly property int gates: status.gates
  readonly property int windows: status.windows
  readonly property var rows: Model.rows(status)
  property string cursorKey: ""
  property bool cursorActive: false

  readonly property color foreground: root.bar ? root.bar.foreground : Commons.Color.foreground
  readonly property color urgent: root.bar ? root.bar.urgent : Commons.Color.urgent
  readonly property string fontFamily: root.bar ? root.bar.fontFamily : Style.font.family
  readonly property color tint: root.gates > 0 ? root.urgent : root.foreground

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  function apply(text) {
    root.status = Model.parse(text)
    if (root.cursorKey !== "" && !Model.rowFor(root.rows, root.cursorKey)) root.cursorKey = Model.move(root.rows, "", 0)
  }

  function refresh() {
    if (!statusProc.running) statusProc.running = true
  }

  function run(row) {
    var argv = Model.argv(row, root.colonyCommand)
    if (!argv) return
    Util.execArgv(argv)
    root.close()
  }

  function moveCursor(step) {
    if (!root.cursorActive) {
      root.cursorActive = true
      if (!Model.rowFor(root.rows, root.cursorKey)) root.cursorKey = Model.move(root.rows, "", 0)
      return
    }
    root.cursorKey = Model.move(root.rows, root.cursorKey, step)
  }

  onOpenedChanged: {
    if (!root.opened) return
    root.cursorActive = false
    root.cursorKey = Model.move(root.rows, "", 0)
    root.refresh()
  }

  Process {
    id: statusProc
    command: [root.colonyCommand, "status", "--bar"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.apply(text)
    }
  }

  Timer {
    interval: root.opened ? 1500 : 3000
    running: true
    repeat: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }

  // ---------- Bar button ----------
  Item {
    id: button
    anchors.fill: parent
    implicitWidth: content.implicitWidth + 12
    implicitHeight: root.bar ? root.bar.barSize : 26
    opacity: root.windows > 0 ? 1.0 : 0.5

    Row {
      id: content
      anchors.centerIn: parent
      spacing: 4

      Item {
        width: 21
        height: 16
        anchors.verticalCenter: parent.verticalCenter

        Image {
          id: mark
          anchors.fill: parent
          source: Qt.resolvedUrl("colony-icon.svg")
          fillMode: Image.PreserveAspectFit
          smooth: true
          // Decode at physical pixels so the mark stays sharp on HiDPI.
          sourceSize.width: Math.round(width * Math.max(1, Screen.devicePixelRatio))
          sourceSize.height: Math.round(height * Math.max(1, Screen.devicePixelRatio))
          // Kept as a hidden layer so the effect can sample it as a texture.
          visible: false
          layer.enabled: true
        }

        MultiEffect {
          anchors.fill: mark
          source: mark
          visible: mark.status === Image.Ready
          colorization: 1.0
          colorizationColor: root.tint
        }

        // Without the SVG (an install from before it shipped): the Nerd Font ringed planet.
        Text {
          anchors.centerIn: parent
          visible: mark.status !== Image.Ready
          textFormat: Text.PlainText
          text: Model.GLYPH.colony
          color: root.tint
          font.family: root.fontFamily
          font.pixelSize: 14
        }
      }

      Text {
        anchors.verticalCenter: parent.verticalCenter
        visible: root.gates > 0
        textFormat: Text.PlainText
        text: root.gates
        color: root.tint
        font.family: root.fontFamily
        font.pixelSize: 12
      }
    }

    MouseArea {
      anchors.fill: parent
      hoverEnabled: true
      acceptedButtons: Qt.LeftButton | Qt.RightButton
      cursorShape: Qt.PointingHandCursor
      onEntered: if (root.bar && !root.opened) root.bar.showTooltip(button, root.status.tooltip)
      onExited: if (root.bar) root.bar.hideTooltip(button)
      onClicked: function(mouse) {
        if (root.bar) root.bar.hideTooltip(button)
        if (mouse.button === Qt.RightButton) root.run({ kind: "command", id: "open" })
        else root.toggle()
      }
    }
  }

  // ---------- Popup (its content is built on the first open) ----------
  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(360))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight, Style.space(760))

    content: PanelKeyCatcher {
      anchors.fill: parent
      implicitHeight: panelBody.implicitHeight
      onMoveRequested: function(dx, dy) { root.moveCursor(dy !== 0 ? dy : dx) }
      onActivateRequested: if (root.cursorActive) root.run(Model.rowFor(root.rows, root.cursorKey))
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }

      PanelBody {
        id: panelBody
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        model: root.status
        rows: root.rows
        cursorKey: root.cursorKey
        cursorActive: root.cursorActive
        foreground: root.foreground
        urgent: root.urgent
        fontFamily: root.fontFamily
        onPointed: function(key) {
          root.cursorActive = true
          root.cursorKey = key
        }
        onChosen: function(row) { root.run(row) }
      }
    }
  }
}
