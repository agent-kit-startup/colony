// The Colony bar panel's content (Colony.qml hosts it in its KeyboardPanel). A file of its own so
// it can be drawn without the layer-shell popup. It only draws: Colony.qml owns the status, the
// keyboard cursor and the commands, and gets a row back through `chosen` / `pointed`.
//
// Per open Colony window: its folder and open gates, the mission (HANDOFF plan, progress n/m,
// next to-do), and its live runs and agent chats (a click focuses that tab in Colony). Then the
// commands, which only open something in Colony (Run plan / Run queue open their dialog there).
// The row under the keyboard cursor or the pointer is marked by its 1px border colour only: the
// fill stays transparent, and there is no side bar.
import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

Item {
  id: body

  property var model: Model.parse("")
  property var rows: []
  property string cursorKey: ""
  property bool cursorActive: false
  property color foreground: Commons.Color.foreground
  property color urgent: Commons.Color.urgent
  property string fontFamily: Style.font.family

  signal chosen(var row)
  signal pointed(string key)

  readonly property color dim: Qt.rgba(foreground.r, foreground.g, foreground.b, 0.6)
  readonly property color rule: Qt.rgba(foreground.r, foreground.g, foreground.b, 0.14)

  implicitWidth: Style.space(360)
  implicitHeight: column.implicitHeight

  function rowFor(key) {
    return Model.rowFor(body.rows, key)
  }

  Column {
    id: column
    anchors.left: parent.left
    anchors.right: parent.right
    anchors.top: parent.top
    spacing: Style.space(12)

    // ---------- Hero: the mark, Colony, the status line ----------
    Row {
      width: parent.width
      spacing: Style.space(12)

      Plain {
        id: heroGlyph
        text: Model.GLYPH.colony
        color: body.model.gates > 0 ? body.urgent : body.foreground
        font.pixelSize: Style.font.display
        anchors.verticalCenter: parent.verticalCenter
      }

      Column {
        width: parent.width - heroGlyph.width - parent.spacing
        anchors.verticalCenter: parent.verticalCenter
        spacing: Style.space(2)

        Plain {
          width: parent.width
          text: "Colony"
          font.pixelSize: Style.font.title
          font.bold: true
        }
        Plain {
          width: parent.width
          text: Model.summary(body.model).toUpperCase()
          color: body.model.gates > 0 ? body.urgent : body.dim
          font.pixelSize: Style.font.caption
          font.bold: true
          font.letterSpacing: 1.2
        }
      }
    }

    // ---------- One section per open Colony window ----------
    Repeater {
      model: body.model.list

      Column {
        id: section
        required property var modelData
        readonly property var win: modelData
        readonly property int hidden: Math.max(0, win.launches.length - Model.SHOWN_LAUNCHES)
        width: column.width
        spacing: Style.space(6)

        Rectangle { width: parent.width; height: 1; color: body.rule }

        Item {
          width: parent.width
          implicitHeight: Math.max(sectionName.implicitHeight, sectionGates.implicitHeight)

          Plain {
            id: sectionName
            anchors.left: parent.left
            anchors.right: sectionGates.left
            anchors.rightMargin: Style.space(8)
            text: section.win.name.toUpperCase()
            color: body.dim
            font.pixelSize: Style.font.caption
            font.bold: true
            font.letterSpacing: 1.2
          }
          Plain {
            id: sectionGates
            anchors.right: parent.right
            text: section.win.gates === 0 ? "no gates" : section.win.gates === 1 ? "1 gate" : section.win.gates + " gates"
            color: section.win.gates > 0 ? body.urgent : body.dim
            font.pixelSize: Style.font.caption
            font.bold: section.win.gates > 0
          }
        }

        // The mission: plan, progress n/m with its meter, and the next to-do.
        Column {
          width: parent.width
          spacing: Style.space(4)
          visible: section.win.mission !== null

          Item {
            width: parent.width
            implicitHeight: Math.max(planName.implicitHeight, planProgress.implicitHeight)
            Plain {
              id: planName
              anchors.left: parent.left
              anchors.right: planProgress.left
              anchors.rightMargin: Style.space(8)
              text: section.win.mission ? section.win.mission.plan : ""
              font.pixelSize: Style.font.body
              font.bold: true
            }
            Plain {
              id: planProgress
              anchors.right: parent.right
              text: Model.progress(section.win.mission)
              font.pixelSize: Style.font.body
            }
          }

          Rectangle {
            width: parent.width
            height: Style.space(4)
            radius: height / 2
            visible: !!section.win.mission && section.win.mission.total > 0
            color: Qt.rgba(body.foreground.r, body.foreground.g, body.foreground.b, 0.12)
            Rectangle {
              height: parent.height
              radius: parent.radius
              color: body.foreground
              width: section.win.mission && section.win.mission.total > 0
                ? Math.max(parent.height, parent.width * section.win.mission.done / section.win.mission.total) : 0
            }
          }

          Plain {
            width: parent.width
            visible: !!section.win.mission && section.win.mission.next !== ""
            text: section.win.mission ? "Next: " + section.win.mission.next : ""
            color: body.dim
            font.pixelSize: Style.font.bodySmall
          }
        }

        Plain {
          width: parent.width
          visible: section.win.mission === null
          text: "No active plan"
          color: body.dim
          font.pixelSize: Style.font.bodySmall
        }

        // Live runs and agent chats: a click (or Enter) focuses that tab in this window.
        Repeater {
          model: section.win.launches.slice(0, Model.SHOWN_LAUNCHES)

          Choice {
            required property var modelData
            width: section.width
            rowKey: Model.launchKey(section.win, modelData)
            available: section.win.control
            glyph: modelData.state === "gate" ? Model.GLYPH.gate : Model.GLYPH[modelData.kind]
            glyphColor: modelData.state === "gate" ? body.urgent : body.foreground
            label: modelData.label
            detail: Model.STATES[modelData.state]
            detailColor: modelData.state === "gate" ? body.urgent : body.dim
            hint: section.win.control ? Model.KINDS[modelData.kind] + ": show this tab in Colony" : "This Colony window cannot be asked from the bar; update Colony"
          }
        }

        Plain {
          width: parent.width
          visible: section.hidden > 0
          text: "+" + section.hidden + " more in Colony"
          color: body.dim
          font.pixelSize: Style.font.bodySmall
        }
      }
    }

    // ---------- Commands: each only opens something in Colony ----------
    Rectangle { width: parent.width; height: 1; color: body.rule }

    Grid {
      id: commands
      width: parent.width
      columns: 2
      columnSpacing: Style.space(6)
      rowSpacing: Style.space(6)

      Repeater {
        model: Model.COMMANDS

        Choice {
          required property var modelData
          width: (commands.width - commands.columnSpacing) / 2
          rowKey: "command:" + modelData.id
          available: Model.commandEnabled(modelData.id, body.model)
          bordered: true
          glyph: modelData.glyph
          label: modelData.label
          hint: modelData.id === "run-plan" ? "Opens the Run plan dialog in Colony; nothing runs until you press Start there"
            : modelData.id === "run-queue" ? "Opens the Run queue dialog in Colony; nothing runs until you press Start there"
            : modelData.id === "inbox" ? "Opens the Inbox of the Colony window"
            : "Focuses Colony, or starts it"
        }
      }
    }
  }

  // Plain text in the panel's font and colour: never rich text (status text is untrusted).
  component Plain: Text {
    textFormat: Text.PlainText
    color: body.foreground
    font.family: body.fontFamily
    elide: Text.ElideRight
    maximumLineCount: 1
  }

  // A row or a command. Under the cursor only its 1px border colour changes; the fill is
  // always transparent. An unavailable one is dimmed and takes no clicks.
  component Choice: Rectangle {
    id: choice
    property string rowKey: ""
    property string glyph: ""
    property color glyphColor: body.foreground
    property string label: ""
    property string detail: ""
    property color detailColor: body.dim
    property string hint: ""
    property bool bordered: false
    property bool available: true
    readonly property bool hot: available && body.cursorActive && body.cursorKey === rowKey

    implicitHeight: Math.max(choiceGlyph.implicitHeight, choiceLabel.implicitHeight) + Style.spacing.controlPaddingY * 2
    color: "transparent"
    radius: Style.cornerRadius
    border.width: 1
    border.color: hot ? body.foreground : bordered ? body.rule : "transparent"
    // Dimmed, not `enabled: false`: a disabled item would not show its tooltip.
    opacity: available ? 1 : 0.45

    Plain {
      id: choiceGlyph
      anchors.left: parent.left
      anchors.leftMargin: Style.spacing.controlPaddingX
      anchors.verticalCenter: parent.verticalCenter
      text: choice.glyph
      color: choice.glyphColor
      font.pixelSize: Style.font.icon
    }
    Plain {
      id: choiceLabel
      anchors.left: choiceGlyph.right
      anchors.leftMargin: Style.space(8)
      anchors.right: choiceDetail.left
      anchors.rightMargin: Style.space(8)
      anchors.verticalCenter: parent.verticalCenter
      text: choice.label
      font.pixelSize: Style.font.body
    }
    Plain {
      id: choiceDetail
      anchors.right: parent.right
      anchors.rightMargin: Style.spacing.controlPaddingX
      anchors.verticalCenter: parent.verticalCenter
      text: choice.detail
      color: choice.detailColor
      font.pixelSize: Style.font.bodySmall
    }

    // Hover still works on a disabled row, so its tooltip can say why.
    MouseArea {
      id: choiceMouse
      anchors.fill: parent
      hoverEnabled: true
      cursorShape: choice.available ? Qt.PointingHandCursor : Qt.ArrowCursor
      onEntered: if (choice.available) body.pointed(choice.rowKey)
      onClicked: {
        var row = choice.available ? body.rowFor(choice.rowKey) : null
        if (row) body.chosen(row)
      }
    }

    PanelToolTip {
      visible: choice.hint !== "" && choiceMouse.containsMouse
      text: choice.hint
      fontFamily: body.fontFamily
    }
  }
}
