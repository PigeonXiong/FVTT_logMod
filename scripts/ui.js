import { MODULE_ID, LAYER_NAME, i18n } from "./constants.js";
import { canUseRecorder, getSetting } from "./settings.js";
import { exportWorldSnapshot } from "./world-snapshot.js";
import { downloadJSON, formatBytes } from "./download.js";
import { fileStamp } from "./meta.js";
import { Recorder } from "./recorder.js";
import { storageGet, storageDelete } from "./storage.js";

/** Indirection so the download can be replaced in tests. */
export const io = { download: downloadJSON };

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

/* -------------------------------------------- */
/*  Left-side controls, chat menu, chat marks   */
/* -------------------------------------------- */

export function registerUI(recorder) {
  recorder.onStateChange = () => refreshControls();
  recorder.onStopped = () => {
    if ( getSetting("autoExportOnStop") ) exportSession(recorder, { auto: true });
  };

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
        { name: "status", title: recorder.statusText(), icon: statusIcon },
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
          name: "session",
          title: "FVTTLOGMOD.Controls.ExportSession",
          icon: "fa-solid fa-file-export",
          button: true,
          visible: recorder.hasBuffer,
          onClick: () => exportSession(recorder)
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
    const usable = () => canUseRecorder() && recorder.hasBuffer;
    options.push(
      {
        name: "FVTTLOGMOD.Menu.MarkStart",
        icon: '<i class="fa-solid fa-flag"></i>',
        condition: li => {
          const id = messageIdOf(li);
          return usable() && recorder.canMark(id) && (id !== recorder.openStart);
        },
        callback: li => markStart(recorder, messageIdOf(li))
      },
      {
        name: "FVTTLOGMOD.Menu.MarkEnd",
        icon: '<i class="fa-solid fa-flag-checkered"></i>',
        condition: li => usable() && recorder.canEndAt(messageIdOf(li)),
        callback: li => markEnd(recorder, messageIdOf(li))
      },
      {
        name: "FVTTLOGMOD.Menu.SingleExport",
        icon: '<i class="fa-solid fa-file-arrow-down"></i>',
        condition: li => usable() && getSetting("singleExport") && recorder.canEndAt(messageIdOf(li)),
        callback: li => exportSingle(recorder, messageIdOf(li))
      },
      {
        name: "FVTTLOGMOD.Menu.ClearStart",
        icon: '<i class="fa-solid fa-xmark"></i>',
        condition: () => usable() && !!recorder.openStart,
        callback: () => recorder.clearOpenStart()
      },
      {
        name: "FVTTLOGMOD.Menu.RemoveMarks",
        icon: '<i class="fa-solid fa-eraser"></i>',
        condition: li => usable() && recorder.hasMarks(messageIdOf(li)),
        callback: li => {
          const n = recorder.removeMarksAt(messageIdOf(li));
          ui.notifications.info(i18n("FVTTLOGMOD.Notify.MarksRemoved", { n }));
        }
      }
    );
  });

  // Keep mark colours when the chat log re-renders a message.
  Hooks.on("renderChatMessage", (message, html) => {
    const cls = recorder.markClasses(message.id);
    if ( cls.length ) rootOf(html)?.classList.add(...cls);
  });
}

/** Keyboard shortcuts: mark the newest chat message as the start or the end of an action. Call during init. */
export function registerKeybindings(recorder) {
  const mark = kind => {
    if ( !canUseRecorder() || !recorder.hasBuffer ) {
      ui.notifications.warn(i18n("FVTTLOGMOD.Notify.NotRecording"));
      return true;
    }
    const id = recorder.latestMessageId();
    if ( !id ) {
      ui.notifications.warn(i18n("FVTTLOGMOD.Notify.NoMessage"));
      return true;
    }
    if ( kind === "start" ) markStart(recorder, id);
    else if ( !recorder.openStart ) ui.notifications.warn(i18n("FVTTLOGMOD.Notify.NeedStart"));
    else if ( recorder.canEndAt(id) ) markEnd(recorder, id);
    return true;
  };
  game.keybindings.register(MODULE_ID, "markStart", {
    name: "FVTTLOGMOD.Keys.MarkStart.Name",
    hint: "FVTTLOGMOD.Keys.MarkStart.Hint",
    editable: [{ key: "KeyS", modifiers: ["Control", "Alt"] }],
    onDown: () => mark("start")
  });
  game.keybindings.register(MODULE_ID, "markEnd", {
    name: "FVTTLOGMOD.Keys.MarkEnd.Name",
    hint: "FVTTLOGMOD.Keys.MarkEnd.Hint",
    editable: [{ key: "KeyE", modifiers: ["Control", "Alt"] }],
    onDown: () => mark("end")
  });
}

/* -------------------------------------------- */
/*  Actions                                     */
/* -------------------------------------------- */

function markStart(recorder, id) {
  if ( recorder.markStart(id) ) ui.notifications.info(i18n("FVTTLOGMOD.Notify.StartMarked"));
}

async function markEnd(recorder, id) {
  let note = null;
  if ( getSetting("askNote") ) {
    note = await askNote();
    if ( note === false ) return null;
  }
  const action = recorder.markEnd(id, note);
  if ( action ) ui.notifications.info(i18n("FVTTLOGMOD.Notify.EndMarked", { n: action.index }));
  return action;
}

async function startRecording(recorder) {
  if ( recorder.isFrozen ) {
    return confirmThen("FVTTLOGMOD.Dialog.RestartTitle", "FVTTLOGMOD.Dialog.RestartContent", () => recorder.start());
  }
  let saved = null;
  try {
    saved = await storageGet(recorder.storageKey());
  } catch(err) {
    console.warn(`${MODULE_ID} | could not read the saved buffer`, err);
  }
  if ( saved ) {
    return confirmThen("FVTTLOGMOD.Dialog.OverwriteTitle", "FVTTLOGMOD.Dialog.OverwriteContent", () => recorder.start());
  }
  recorder.start();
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

function exportOptions() {
  return { compress: getSetting("compress"), stripMedia: getSetting("stripInlineMedia") };
}

async function download(data, base) {
  const opts = exportOptions();
  data.export_options = { compressed: opts.compress, strip_inline_media: opts.stripMedia };
  return io.download(data, base, opts);
}

/** Export the whole buffer (state when recording started, every change, every message, the marks). */
export async function exportSession(recorder, { auto = false } = {}) {
  if ( !recorder.hasBuffer ) return null;
  try {
    const record = recorder.buildSessionRecord();
    const base = `logmod_session_${game.world.id}_${recorder.sessionId}_${fileStamp()}`;
    const result = await download(record, base);
    recorder.sessionExportedAt = new Date().toISOString();
    recorder._dirty = true;
    recorder.saveNow();
    const key = auto ? "FVTTLOGMOD.Notify.AutoExported" : "FVTTLOGMOD.Notify.Downloaded";
    ui.notifications.info(i18n(key, { file: result.filename, size: formatBytes(result.bytes) }));
    return result;
  } catch(err) {
    console.error(`${MODULE_ID} | session export failed`, err);
    ui.notifications.error(i18n("FVTTLOGMOD.Notify.Failed", { error: err?.message ?? err }));
    return null;
  }
}

/** Optional: close the open action at this message and download it as its own file. */
async function exportSingle(recorder, endId) {
  const startId = recorder.openStart;
  const action = await markEnd(recorder, endId);
  if ( !action ) return;
  try {
    const record = recorder.buildActionRecord(startId, endId, action.note);
    const base = `logmod_${game.world.id}_${fileStamp()}_${record.record_id}`;
    const { filename, bytes } = await download(record, base);
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Downloaded", { file: filename, size: formatBytes(bytes) }));
  } catch(err) {
    console.error(`${MODULE_ID} | export failed`, err);
    ui.notifications.error(i18n("FVTTLOGMOD.Notify.Failed", { error: err?.message ?? err }));
  }
}

/* -------------------------------------------- */
/*  Saved buffer after a reload                 */
/* -------------------------------------------- */

/** If this browser holds a buffer from before a reload, offer to restore or discard it. */
export async function checkSavedBuffer(recorder) {
  if ( !canUseRecorder() || recorder.hasBuffer ) return;
  let saved = null;
  try {
    saved = await storageGet(recorder.storageKey());
  } catch(err) {
    console.warn(`${MODULE_ID} | could not read the saved buffer`, err);
    return;
  }
  if ( !saved?.units ) return;
  const info = Recorder.describeSaved(saved);
  const exported = info.exported ? i18n("FVTTLOGMOD.Dialog.RestoreExported") : i18n("FVTTLOGMOD.Dialog.RestoreNotExported");
  new Dialog({
    title: i18n("FVTTLOGMOD.Dialog.RestoreTitle"),
    content: `<p>${i18n("FVTTLOGMOD.Dialog.RestoreContent", { ...info, exported })}</p>`,
    buttons: {
      restore: {
        icon: '<i class="fa-solid fa-rotate-left"></i>',
        label: i18n("FVTTLOGMOD.Dialog.Restore"),
        callback: () => {
          recorder.restoreFrom(saved);
          ui.notifications.info(i18n("FVTTLOGMOD.Notify.Restored"));
        }
      },
      discard: {
        icon: '<i class="fa-solid fa-trash-can"></i>',
        label: i18n("FVTTLOGMOD.Dialog.Discard"),
        callback: () => storageDelete(recorder.storageKey())
          .then(() => ui.notifications.info(i18n("FVTTLOGMOD.Notify.Discarded")))
      },
      later: {
        icon: '<i class="fa-solid fa-clock"></i>',
        label: i18n("FVTTLOGMOD.Dialog.Later")
      }
    },
    default: "restore"
  }).render(true);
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
          icon: '<i class="fa-solid fa-check"></i>',
          label: i18n("FVTTLOGMOD.Note.Save"),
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
