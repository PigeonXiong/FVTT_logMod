import { MODULE_ID, LAYER_NAME, i18n } from "./constants.js";
import { canUseRecorder, getSetting } from "./settings.js";
import { exportWorldSnapshot } from "./world-snapshot.js";
import { downloadJSON, formatBytes } from "./download.js";
import { fileStamp } from "./meta.js";

const rootOf = html => (html instanceof HTMLElement ? html : html?.[0]) ?? null;
const messageIdOf = li => (li instanceof HTMLElement ? li.dataset.messageId : li?.[0]?.dataset?.messageId) ?? null;

export function refreshControls() {
  if ( ui.controls ) ui.controls.initialize();
}

/** An empty canvas layer so the left-side control group can be selected like the built-in ones. */
export function registerLayer() {
  class LogmodLayer extends InteractionLayer {
    static get layerOptions() {
      return foundry.utils.mergeObject(super.layerOptions, { name: LAYER_NAME, zIndex: 0 });
    }
  }
  CONFIG.Canvas.layers[LAYER_NAME] = { layerClass: LogmodLayer, group: "interface" };
}

export function registerUI(recorder) {
  recorder.onStateChange = () => refreshControls();

  Hooks.on("getSceneControlButtons", controls => {
    if ( !canUseRecorder() ) return;
    const statusIcon = recorder.isRecording ? "fa-solid fa-circle-dot"
      : (recorder.isFrozen ? "fa-solid fa-snowflake" : "fa-solid fa-circle-info");
    controls.push({
      name: MODULE_ID,
      title: "FVTTLOGMOD.Controls.Group",
      icon: "fa-solid fa-book-open",
      layer: LAYER_NAME,
      visible: true,
      activeTool: "status",
      tools: [
        {
          name: "status",
          title: recorder.statusText(),
          icon: statusIcon
        },
        {
          name: "world",
          title: "FVTTLOGMOD.Controls.World",
          icon: "fa-solid fa-box-archive",
          button: true,
          visible: game.user.isGM,
          onClick: () => exportWorldSnapshot()
        },
        {
          name: "start",
          title: "FVTTLOGMOD.Controls.Start",
          icon: "fa-solid fa-circle-play",
          button: true,
          visible: !recorder.isRecording,
          onClick: () => startRecording(recorder)
        },
        {
          name: "stop",
          title: "FVTTLOGMOD.Controls.Stop",
          icon: "fa-solid fa-circle-stop",
          button: true,
          visible: recorder.isRecording,
          onClick: () => recorder.stop("user")
        },
        {
          name: "clear",
          title: "FVTTLOGMOD.Controls.Clear",
          icon: "fa-solid fa-trash-can",
          button: true,
          visible: recorder.isFrozen,
          onClick: () => confirmThen("FVTTLOGMOD.Dialog.ClearTitle", "FVTTLOGMOD.Dialog.ClearContent",
            () => recorder.clear())
        }
      ]
    });
  });

  // Recording indicator on the group icon, and a live status text on the status tool.
  Hooks.on("renderSceneControls", (app, html) => {
    const root = rootOf(html);
    if ( !root ) return;
    const group = root.querySelector(`.scene-control[data-control="${MODULE_ID}"]`);
    group?.classList.toggle("fvtt-logmod-recording", recorder.isRecording);
    group?.classList.toggle("fvtt-logmod-frozen", recorder.isFrozen);
    const status = root.querySelector(`[id="tools-panel-${MODULE_ID}"] .control-tool[data-tool="status"]`);
    status?.addEventListener("mouseenter", () => {
      status.dataset.tooltip = recorder.statusText();
    });
  });

  // Right-click entries on chat messages. v11 passes (html, options), v12 passes (app, html, options).
  Hooks.on("getChatLogEntryContext", (...args) => {
    const options = args[args.length - 1];
    if ( !Array.isArray(options) ) return;
    options.push(
      {
        name: "FVTTLOGMOD.Menu.SetStart",
        icon: '<i class="fa-solid fa-flag"></i>',
        condition: li => {
          const id = messageIdOf(li);
          return canUseRecorder() && recorder.canStartAt(id) && (id !== recorder.startAnchor);
        },
        callback: li => {
          if ( recorder.setStart(messageIdOf(li)) ) ui.notifications.info(i18n("FVTTLOGMOD.Notify.StartSet"));
        }
      },
      {
        name: "FVTTLOGMOD.Menu.SetEnd",
        icon: '<i class="fa-solid fa-flag-checkered"></i>',
        condition: li => canUseRecorder() && recorder.canEndAt(messageIdOf(li)),
        callback: li => exportAction(recorder, messageIdOf(li))
      },
      {
        name: "FVTTLOGMOD.Menu.ClearStart",
        icon: '<i class="fa-solid fa-xmark"></i>',
        condition: () => canUseRecorder() && !!recorder.startAnchor,
        callback: () => recorder.clearStart()
      }
    );
  });

  // Keep the start marker when the chat log re-renders a message.
  Hooks.on("renderChatMessage", (message, html) => {
    if ( message.id !== recorder.startAnchor ) return;
    rootOf(html)?.classList.add("fvtt-logmod-anchor");
  });
}

function startRecording(recorder) {
  if ( recorder.isFrozen ) {
    confirmThen("FVTTLOGMOD.Dialog.RestartTitle", "FVTTLOGMOD.Dialog.RestartContent", () => recorder.start());
  }
  else recorder.start();
}

function confirmThen(titleKey, contentKey, fn) {
  return Dialog.confirm({
    title: i18n(titleKey),
    content: `<p>${i18n(contentKey)}</p>`,
    yes: () => fn(),
    no: () => null,
    defaultYes: false
  });
}

async function exportAction(recorder, endId) {
  let note = null;
  if ( getSetting("askNote") ) {
    note = await askNote();
    if ( note === false ) return;
  }
  try {
    const record = recorder.buildActionRecord(endId, note);
    const base = `logmod_${game.world.id}_${fileStamp()}_${record.record_id}`;
    const { filename, bytes } = await downloadJSON(record, base, { compress: getSetting("compress") });
    recorder.clearStart();
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Downloaded", { file: filename, size: formatBytes(bytes) }));
  } catch(err) {
    console.error(`${MODULE_ID} | export failed`, err);
    ui.notifications.error(i18n("FVTTLOGMOD.Notify.Failed", { error: err?.message ?? err }));
  }
}

/** Optional free-text note: the spoken request and the GM's ruling. Resolves false if cancelled. */
function askNote() {
  return new Promise(resolve => {
    let done = false;
    const finish = value => {
      if ( done ) return;
      done = true;
      resolve(value);
    };
    new Dialog({
      title: i18n("FVTTLOGMOD.Note.Title"),
      content: `<form class="fvtt-logmod-note">
        <div class="form-group stacked">
          <label>${i18n("FVTTLOGMOD.Note.Request")}</label>
          <textarea name="request" rows="3"></textarea>
        </div>
        <div class="form-group stacked">
          <label>${i18n("FVTTLOGMOD.Note.Ruling")}</label>
          <textarea name="ruling" rows="3"></textarea>
        </div>
      </form>`,
      buttons: {
        ok: {
          icon: '<i class="fa-solid fa-download"></i>',
          label: i18n("FVTTLOGMOD.Note.Export"),
          callback: html => {
            const root = rootOf(html);
            const value = name => root?.querySelector(`[name="${name}"]`)?.value.trim() || null;
            finish({ request_text: value("request"), ruling_note: value("ruling") });
          }
        },
        cancel: {
          icon: '<i class="fa-solid fa-xmark"></i>',
          label: i18n("FVTTLOGMOD.Note.Cancel"),
          callback: () => finish(false)
        }
      },
      default: "ok",
      close: () => finish(false)
    }).render(true);
  });
}
