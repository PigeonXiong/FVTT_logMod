import {
  MODULE_ID, FORMAT_ACTION, FORMAT_SESSION, FORMAT_VERSIONS, SCENE_EMBEDDED, STORAGE_SCHEMA, i18n
} from "./constants.js";
import {
  actorRoot, tokenSource, sceneRoot, actorDerived, owningActor, combatSceneId, toPlain
} from "./serialize.js";
import { environmentInfo, exporterInfo, usersInfo, statusEffectsInfo } from "./meta.js";
import { getSetting } from "./settings.js";
import { storageDelete, storagePut } from "./storage.js";

/** Save the buffer this long after the last change, but at least this often while changes keep coming. */
const SAVE_DEBOUNCE_MS = 3000;
const SAVE_MAX_WAIT_MS = 15000;

const IDLE = "idle";
const RECORDING = "recording";
const FROZEN = "frozen";

const escapeHTML = s => String(s ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[c]);

/**
 * In-memory recorder for one Scene, running in the current user's browser only.
 *
 * Data model
 * - Every observed change gets a local sequence number (seq) in the order this client received it.
 * - The state of the Scene is stored as "units": the scene root, each token, each actor root, each embedded item,
 *   each actor effect, the derived values of each actor, each combat, each measured template, and each user's targets.
 *   A unit keeps a list of versions [{seq, json}]; a new version is stored only when the unit's JSON changed.
 *   The state at any seq is "the latest version of every unit at or before that seq" (exact copies, no diffing).
 * - Chat messages are not copied into units: every message created, edited or deleted while recording keeps its own
 *   version list, and the creation order is kept in messageOrder.
 * - Actions are marked on chat messages (a start and an end); marks are only stored, the cut is decided offline.
 * - The whole buffer is saved to IndexedDB (debounced) so it survives a page reload.
 */
export class Recorder {
  constructor() {
    this._hooksRegistered = false;
    this._saveTimer = null;
    /** Called after any state change so the UI can refresh. */
    this.onStateChange = () => {};
    /** Called once a recording has stopped (reason). */
    this.onStopped = () => {};
    this._clear();
  }

  _clear() {
    if ( this._saveTimer ) clearTimeout(this._saveTimer);
    this._saveTimer = null;
    this._firstDirtyAt = null;
    this._dirty = false;
    this._saveWarned = false;
    this.actions = [];
    this.openStart = null;
    this.sessionExportedAt = null;
    this.restored = null;
    this.status = IDLE;
    this.sessionId = null;
    this.sceneId = null;
    this.sceneName = null;
    this.startedAt = null;
    this.stoppedAt = null;
    this.stopReason = null;
    this.seq = 0;
    this.units = new Map();
    this.actorKeys = new Map();
    this.actors = new Map();
    this.tokenActor = new Map();
    this.events = [];
    this.messages = new Map();
    this.messageOrder = [];
    this.gaps = [];
    this.chars = 0;
    this.exportCount = 0;
    this._pending = new Map();
    this._flushQueued = false;
    this._memoryWarned = false;
  }

  /* -------------------------------------------- */
  /*  Status                                      */
  /* -------------------------------------------- */

  get isRecording() {
    return this.status === RECORDING;
  }

  get isFrozen() {
    return this.status === FROZEN;
  }

  get hasBuffer() {
    return this.status !== IDLE;
  }

  get approxMB() {
    return this.chars / 1e6;
  }

  statusText() {
    if ( this.status === IDLE ) return i18n("FVTTLOGMOD.Status.Idle");
    const data = {
      scene: this.sceneName,
      events: this.events.length,
      messages: this.messageOrder.length,
      actions: this.actions.length,
      mb: this.approxMB.toFixed(1)
    };
    if ( this.status === RECORDING ) return i18n("FVTTLOGMOD.Status.Recording", data);
    return i18n("FVTTLOGMOD.Status.Frozen", data);
  }

  /* -------------------------------------------- */
  /*  Lifecycle                                   */
  /* -------------------------------------------- */

  start() {
    if ( this.status === RECORDING ) return false;
    const scene = canvas?.ready ? canvas.scene : null;
    if ( !scene ) {
      ui.notifications.warn(i18n("FVTTLOGMOD.Notify.NoScene"));
      return false;
    }
    this._clear();
    this.refreshMarks();
    this.status = RECORDING;
    this.sessionId = foundry.utils.randomID(8);
    this.sceneId = scene.id;
    this.sceneName = scene.name;
    this.startedAt = new Date().toISOString();
    this._captureBaseline(scene);
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Started", { scene: scene.name }));
    this._announce("FVTTLOGMOD.Chat.Started");
    this._touch();
    this.onStateChange();
    return true;
  }

  stop(reason = "user") {
    if ( this.status !== RECORDING ) return false;
    this._flush();
    this.status = FROZEN;
    this.stoppedAt = new Date().toISOString();
    this.stopReason = reason;
    const key = reason === "user" ? "FVTTLOGMOD.Notify.Stopped"
      : (reason.startsWith("scene") ? "FVTTLOGMOD.Notify.StoppedScene" : "FVTTLOGMOD.Notify.StoppedOther");
    ui.notifications.info(i18n(key, { scene: this.sceneName }));
    this._announce("FVTTLOGMOD.Chat.Stopped");
    this._dirty = true;
    this.saveNow();
    this.onStateChange();
    this.onStopped(reason);
    return true;
  }

  clear() {
    if ( this.status === RECORDING ) return false;
    this._clear();
    this.refreshMarks();
    storageDelete(this.storageKey()).catch(err => console.warn(`${MODULE_ID} | could not delete the saved buffer`, err));
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Cleared"));
    this.onStateChange();
    return true;
  }

  /* -------------------------------------------- */
  /*  Persistence (IndexedDB in this browser)     */
  /* -------------------------------------------- */

  storageKey() {
    return `${game.world.id}|${game.user.id}`;
  }

  _touch() {
    if ( this.status === IDLE ) return;
    this._dirty = true;
    const now = Date.now();
    this._firstDirtyAt ??= now;
    if ( this._saveTimer ) clearTimeout(this._saveTimer);
    const wait = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, this._firstDirtyAt + SAVE_MAX_WAIT_MS - now));
    this._saveTimer = setTimeout(() => this.saveNow(), wait);
  }

  async saveNow() {
    if ( this._saveTimer ) clearTimeout(this._saveTimer);
    this._saveTimer = null;
    this._firstDirtyAt = null;
    if ( (this.status === IDLE) || !this._dirty ) return;
    this._dirty = false;
    try {
      // IndexedDB copies the value synchronously when put() is called, so later changes do not leak in.
      await storagePut(this.storageKey(), this._dump());
    } catch(err) {
      console.warn(`${MODULE_ID} | could not save the recording buffer`, err);
      if ( !this._saveWarned ) {
        this._saveWarned = true;
        ui.notifications.warn(i18n("FVTTLOGMOD.Notify.SaveFailed", { error: err?.message ?? err }));
      }
    }
  }

  _dump() {
    return {
      schema: STORAGE_SCHEMA,
      saved_at: Date.now(),
      world: game.world.id,
      user: game.user.id,
      status: this.status,
      sessionId: this.sessionId,
      sceneId: this.sceneId,
      sceneName: this.sceneName,
      startedAt: this.startedAt,
      stoppedAt: this.stoppedAt,
      stopReason: this.stopReason,
      seq: this.seq,
      units: this.units,
      actorKeys: this.actorKeys,
      actors: this.actors,
      tokenActor: this.tokenActor,
      events: this.events,
      messages: this.messages,
      messageOrder: this.messageOrder,
      gaps: this.gaps,
      chars: this.chars,
      exportCount: this.exportCount,
      actions: this.actions,
      openStart: this.openStart,
      sessionExportedAt: this.sessionExportedAt,
      restored: this.restored
    };
  }

  /** Short description of a saved buffer, for the restore prompt. */
  static describeSaved(saved) {
    return {
      scene: saved.sceneName,
      events: saved.events?.length ?? 0,
      messages: saved.messageOrder?.length ?? 0,
      actions: saved.actions?.length ?? 0,
      saved: new Date(saved.saved_at).toLocaleString(),
      exported: !!saved.sessionExportedAt
    };
  }

  /** Load a saved buffer. It comes back frozen: marks can still be added and it can be exported. */
  restoreFrom(saved) {
    if ( this.status === RECORDING ) return false;
    this._clear();
    for ( const key of ["sessionId", "sceneId", "sceneName", "startedAt", "stoppedAt", "stopReason", "seq", "units",
      "actorKeys", "actors", "tokenActor", "events", "messages", "messageOrder", "gaps", "chars", "exportCount",
      "actions", "openStart", "sessionExportedAt"] ) {
      if ( saved[key] !== undefined ) this[key] = saved[key];
    }
    const wasRecording = saved.status === RECORDING;
    this.status = FROZEN;
    if ( wasRecording ) {
      this.stopReason = "reload";
      this.stoppedAt = new Date(saved.saved_at).toISOString();
    }
    this.restored = saved.restored ?? { saved_at: new Date(saved.saved_at).toISOString(), was_recording: wasRecording };
    this._dirty = true;
    this.saveNow();
    this.refreshMarks();
    this.onStateChange();
    return true;
  }

  /** Post a recording notice as a whisper to the recording user only. */
  _announce(key) {
    const content = `<p class="fvtt-logmod-notice">${i18n(key, {
      user: escapeHTML(game.user.name),
      scene: escapeHTML(this.sceneName)
    })}</p>`;
    ChatMessage.create({
      content,
      speaker: { alias: i18n("FVTTLOGMOD.Title") },
      whisper: [game.user.id],
      flags: { [MODULE_ID]: { notice: true, session: this.sessionId } }
    }).catch(err => console.warn(`${MODULE_ID} | could not post the recording notice`, err));
  }

  /* -------------------------------------------- */
  /*  Unit storage                                */
  /* -------------------------------------------- */

  _event(entry) {
    const seq = ++this.seq;
    const e = { seq, t: Date.now(), ...entry };
    if ( e.changes === undefined ) delete e.changes;
    this.events.push(e);
    this.chars += 120 + (e.changes ? JSON.stringify(e.changes).length : 0);
    this._touch();
    return seq;
  }

  _plainChanges(changes) {
    if ( !changes ) return undefined;
    try {
      return toPlain(changes, { maxDepth: 16 });
    } catch(err) {
      return { error: String(err?.message ?? err) };
    }
  }

  _put(key, seq, value) {
    const json = (value === null || value === undefined) ? null : JSON.stringify(value);
    let versions = this.units.get(key);
    if ( !versions ) {
      if ( json === null ) return;
      versions = [];
      this.units.set(key, versions);
    }
    const last = versions[versions.length - 1];
    if ( last && (last.json === json) ) return;
    versions.push({ seq, json });
    if ( json ) this.chars += json.length;
    this._checkMemory();
  }

  _checkMemory() {
    if ( this._memoryWarned ) return;
    if ( this.approxMB > getSetting("memoryWarnMB") ) {
      this._memoryWarned = true;
      ui.notifications.warn(i18n("FVTTLOGMOD.Notify.Memory", { mb: this.approxMB.toFixed(0) }));
    }
  }

  _keysOf(uuid) {
    let keys = this.actorKeys.get(uuid);
    if ( !keys ) {
      keys = new Set();
      this.actorKeys.set(uuid, keys);
    }
    return keys;
  }

  /** Queue a capture to run once the current batch of hooks has finished (so derived data is prepared). */
  _schedule(jobKey, seq, fn) {
    this._pending.set(jobKey, { seq, fn });
    if ( this._flushQueued ) return;
    this._flushQueued = true;
    queueMicrotask(() => this._flush());
  }

  _flush() {
    this._flushQueued = false;
    if ( this.status !== RECORDING ) {
      this._pending.clear();
      return;
    }
    const jobs = Array.from(this._pending.values());
    this._pending.clear();
    for ( const { seq, fn } of jobs ) {
      try {
        fn(seq);
      } catch(err) {
        console.error(`${MODULE_ID} | capture failed`, err);
      }
    }
  }

  /* -------------------------------------------- */
  /*  Capturing                                   */
  /* -------------------------------------------- */

  _scene() {
    return game.scenes.get(this.sceneId) ?? null;
  }

  _sceneToken(id) {
    return this._scene()?.tokens.get(id) ?? null;
  }

  _isSceneCombat(combat) {
    const sid = combatSceneId(combat);
    return !sid || (sid === this.sceneId);
  }

  _targetsOf(user) {
    return Array.from(user.targets ?? [], t => t.id).sort();
  }

  _captureBaseline(scene) {
    const seq = 0;
    this._put("scene", seq, sceneRoot(scene, SCENE_EMBEDDED));
    for ( const token of scene.tokens ) this._trackToken(token, seq);
    for ( const combat of game.combats ) {
      if ( this._isSceneCombat(combat) ) this._put(`combat|${combat.id}`, seq, combat.toObject());
    }
    for ( const template of scene.templates ) this._put(`template|${template.id}`, seq, template.toObject());
    for ( const user of game.users ) this._put(`targets|${user.id}`, seq, this._targetsOf(user));
  }

  _trackToken(token, seq) {
    if ( !token ) return;
    this._put(`token|${token.id}`, seq, tokenSource(token));
    const actor = token.actor;
    if ( !actor ) return;
    const uuid = actor.uuid;
    this.tokenActor.set(token.id, uuid);
    let entry = this.actors.get(uuid);
    if ( !entry ) {
      entry = {
        uuid,
        linked: !!token.actorLink,
        actorId: actor.id,
        baseActorId: token.actorId ?? null,
        tokenId: token.id,
        tokenIds: new Set()
      };
      this.actors.set(uuid, entry);
      entry.tokenIds.add(token.id);
      this._captureActor(entry, seq);
    }
    else entry.tokenIds.add(token.id);
  }

  _untrackToken(tokenId, seq, { keepToken = false } = {}) {
    if ( !keepToken ) this._put(`token|${tokenId}`, seq, null);
    const uuid = this.tokenActor.get(tokenId);
    this.tokenActor.delete(tokenId);
    if ( !uuid ) return;
    const entry = this.actors.get(uuid);
    if ( !entry ) return;
    entry.tokenIds.delete(tokenId);
    if ( entry.tokenIds.size ) return;
    this.actors.delete(uuid);
    this._dropActor(uuid, seq);
  }

  _resolveActor(entry) {
    if ( entry.linked ) return game.actors.get(entry.actorId) ?? null;
    return this._sceneToken(entry.tokenId)?.actor ?? null;
  }

  /** Re-read the whole actor and store the units that changed (items and effects included). */
  _captureActor(entry, seq) {
    const u = entry.uuid;
    const actor = this._resolveActor(entry);
    if ( !actor ) {
      this._dropActor(u, seq);
      return;
    }
    const keys = this._keysOf(u);
    const present = new Set();
    const put = (key, value) => {
      keys.add(key);
      present.add(key);
      this._put(key, seq, value);
    };
    put(`actor|${u}`, actorRoot(actor));
    for ( const item of actor.items ) put(`item|${u}|${item.id}`, item.toObject());
    for ( const effect of actor.effects ) put(`effect|${u}|${effect.id}`, effect.toObject());
    if ( getSetting("recordDerived") ) put(`derived|${u}`, actorDerived(actor));
    for ( const key of keys ) {
      if ( !present.has(key) ) this._put(key, seq, null);
    }
  }

  _dropActor(uuid, seq) {
    for ( const key of this._keysOf(uuid) ) this._put(key, seq, null);
  }

  /** Tracked actor entries affected by a change to this actor (including unlinked tokens built from it). */
  _affected(actor) {
    if ( !actor ) return [];
    const out = [];
    const direct = this.actors.get(actor.uuid);
    if ( direct ) out.push(direct);
    if ( !actor.isToken ) {
      for ( const e of this.actors.values() ) {
        if ( !e.linked && (e.baseActorId === actor.id) && (e !== direct) ) out.push(e);
      }
    }
    return out;
  }

  _scheduleActors(entries, seq) {
    for ( const e of entries ) this._schedule(`actor|${e.uuid}`, seq, s => this._captureActor(e, s));
  }

  /* -------------------------------------------- */
  /*  Hooks                                       */
  /* -------------------------------------------- */

  registerHooks() {
    if ( this._hooksRegistered ) return;
    this._hooksRegistered = true;
    const on = (name, fn) => Hooks.on(name, (...args) => {
      if ( this.status !== RECORDING ) return;
      try {
        fn(...args);
      } catch(err) {
        console.error(`${MODULE_ID} | error in ${name} handler`, err);
      }
    });

    // Actors (linked actors, synthetic actors of unlinked tokens, and the base actors of unlinked tokens)
    on("updateActor", (actor, changes, options, userId) => this._onActor(actor, "update", userId, changes));
    on("deleteActor", (actor, options, userId) => this._onActor(actor, "delete", userId));
    for ( const doc of ["Item", "ActiveEffect"] ) {
      on(`create${doc}`, (d, options, userId) => this._onEmbedded(d, "create", userId));
      on(`update${doc}`, (d, changes, options, userId) => this._onEmbedded(d, "update", userId, changes));
      on(`delete${doc}`, (d, options, userId) => this._onEmbedded(d, "delete", userId));
    }

    // Tokens and templates on the recorded scene
    on("createToken", (t, options, userId) => this._onToken(t, "create", userId));
    on("updateToken", (t, changes, options, userId) => this._onToken(t, "update", userId, changes));
    on("deleteToken", (t, options, userId) => this._onToken(t, "delete", userId));
    on("createMeasuredTemplate", (d, options, userId) => this._onTemplate(d, "create", userId));
    on("updateMeasuredTemplate", (d, changes, options, userId) => this._onTemplate(d, "update", userId, changes));
    on("deleteMeasuredTemplate", (d, options, userId) => this._onTemplate(d, "delete", userId));

    // Combat
    on("createCombat", (c, options, userId) => this._onCombat(c, "create", "Combat", c.id, userId));
    on("updateCombat", (c, changes, options, userId) => this._onCombat(c, "update", "Combat", c.id, userId, changes));
    on("deleteCombat", (c, options, userId) => this._onCombat(c, "delete", "Combat", c.id, userId));
    on("createCombatant", (d, options, userId) => this._onCombat(d.parent, "create", "Combatant", d.id, userId));
    on("updateCombatant", (d, changes, options, userId) => {
      this._onCombat(d.parent, "update", "Combatant", d.id, userId, changes);
    });
    on("deleteCombatant", (d, options, userId) => this._onCombat(d.parent, "delete", "Combatant", d.id, userId));

    // Scene
    on("updateScene", (scene, changes, options, userId) => {
      if ( scene.id !== this.sceneId ) return;
      const seq = this._event({ kind: "update", doc: "Scene", id: scene.id, user: userId,
        changes: this._plainChanges(changes) });
      this._schedule("scene", seq, s => {
        const sc = this._scene();
        if ( sc ) this._put("scene", s, sceneRoot(sc, SCENE_EMBEDDED));
      });
    });
    on("deleteScene", scene => {
      if ( scene.id === this.sceneId ) this.stop("scene_deleted");
    });

    // Chat
    on("createChatMessage", (m, options, userId) => this._onMessage(m, "create", userId));
    on("updateChatMessage", (m, changes, options, userId) => this._onMessage(m, "update", userId, changes));
    on("deleteChatMessage", (m, options, userId) => this._onMessage(m, "delete", userId));

    // Targets (fires for every user's targets, not only this client's)
    on("targetToken", (user, token, targeted) => {
      if ( token?.document?.parent?.id !== this.sceneId ) return;
      const seq = this._event({ kind: targeted ? "target" : "untarget", doc: "Token", id: token.id, user: user.id });
      this._schedule(`targets|${user.id}`, seq, s => this._put(`targets|${user.id}`, s, this._targetsOf(user)));
    });

    // Leaving the recorded scene stops the recording
    const checkScene = () => {
      if ( (this.status === RECORDING) && (canvas?.scene?.id !== this.sceneId) ) this.stop("scene_changed");
    };
    on("canvasInit", checkScene);
    on("canvasReady", checkScene);
    on("renderSceneControls", checkScene);

    // Connection gaps: changes made while disconnected are not seen
    game.socket?.on?.("disconnect", () => {
      if ( this.status !== RECORDING ) return;
      const seq = this._event({ kind: "socket-disconnect" });
      this.gaps.push({ from_seq: seq, to_seq: null });
    });
    game.socket?.on?.("connect", () => {
      if ( this.status !== RECORDING ) return;
      const gap = this.gaps.find(g => g.to_seq === null);
      if ( gap ) gap.to_seq = this._event({ kind: "socket-reconnect" });
    });
  }

  _onActor(actor, action, userId, changes) {
    const entries = this._affected(actor);
    if ( !entries.length ) return;
    const seq = this._event({ kind: action, doc: "Actor", uuid: actor.uuid, user: userId,
      changes: this._plainChanges(changes) });
    this._scheduleActors(entries, seq);
  }

  _onEmbedded(doc, action, userId, changes) {
    const actor = owningActor(doc);
    const entries = this._affected(actor);
    if ( !entries.length ) return;
    const seq = this._event({ kind: action, doc: doc.documentName, uuid: doc.uuid, actor: actor.uuid, user: userId,
      changes: this._plainChanges(changes) });
    this._scheduleActors(entries, seq);
  }

  _onToken(token, action, userId, changes) {
    if ( token.parent?.id !== this.sceneId ) return;
    const seq = this._event({ kind: action, doc: "Token", id: token.id, user: userId,
      changes: this._plainChanges(changes) });
    const id = token.id;
    if ( action === "delete" ) {
      this._schedule(`token|${id}`, seq, s => this._untrackToken(id, s));
      return;
    }
    if ( action === "create" ) {
      this._schedule(`token|${id}`, seq, s => this._trackToken(this._sceneToken(id), s));
      return;
    }
    const relink = changes && (("actorLink" in changes) || ("actorId" in changes));
    this._schedule(`token|${id}`, seq, s => {
      const t = this._sceneToken(id);
      if ( !t ) return;
      if ( relink ) {
        this._untrackToken(id, s, { keepToken: true });
        this._trackToken(t, s);
      }
      else this._put(`token|${id}`, s, tokenSource(t));
    });
    // ActorDelta changes also arrive as updateActor on the synthetic actor; re-read it here as a safety net.
    if ( changes && ("delta" in changes) ) {
      const entry = this.actors.get(this.tokenActor.get(id));
      if ( entry ) this._scheduleActors([entry], seq);
    }
  }

  _onTemplate(doc, action, userId, changes) {
    if ( doc.parent?.id !== this.sceneId ) return;
    const seq = this._event({ kind: action, doc: "MeasuredTemplate", id: doc.id, user: userId,
      changes: this._plainChanges(changes) });
    const id = doc.id;
    this._schedule(`template|${id}`, seq, s => {
      const t = this._scene()?.templates.get(id);
      this._put(`template|${id}`, s, t ? t.toObject() : null);
    });
  }

  _onCombat(combat, action, docName, docId, userId, changes) {
    if ( !combat || !this._isSceneCombat(combat) ) return;
    const seq = this._event({ kind: action, doc: docName, id: docId, combat: combat.id, user: userId,
      changes: this._plainChanges(changes) });
    const id = combat.id;
    this._schedule(`combat|${id}`, seq, s => {
      const c = game.combats.get(id);
      this._put(`combat|${id}`, s, c ? c.toObject() : null);
    });
  }

  _onMessage(message, action, userId, changes) {
    const seq = this._event({ kind: action, doc: "ChatMessage", id: message.id, user: userId,
      changes: action === "update" ? this._plainChanges(changes) : undefined });
    let rec = this.messages.get(message.id);
    if ( action === "create" ) {
      rec = { seq, versions: [], deleted_seq: null };
      this.messages.set(message.id, rec);
      this.messageOrder.push({ seq, id: message.id });
    }
    else if ( !rec ) {
      // A message created before recording started was edited or deleted during the recording.
      rec = { seq: null, versions: [], deleted_seq: null };
      this.messages.set(message.id, rec);
    }
    if ( action === "delete" ) rec.deleted_seq = seq;
    const json = JSON.stringify(message.toObject());
    const last = rec.versions[rec.versions.length - 1];
    if ( !last || (last.json !== json) ) {
      rec.versions.push({ seq, json });
      this.chars += json.length;
    }
    this._checkMemory();
  }

  /* -------------------------------------------- */
  /*  Action marks                                */
  /* -------------------------------------------- */

  /** Creation seq of a message recorded by this buffer, or null if it was created before recording started. */
  creationSeq(messageId) {
    return this.messages.get(messageId)?.seq ?? null;
  }

  /** A message can be marked if this buffer saw it being created (so the state before it is known). */
  canMark(messageId) {
    return this.hasBuffer && (this.creationSeq(messageId) !== null);
  }

  canEndAt(messageId) {
    if ( !this.hasBuffer || !this.openStart ) return false;
    const s = this.creationSeq(this.openStart);
    const e = this.creationSeq(messageId);
    return (s !== null) && (e !== null) && (e >= s);
  }

  /** The newest message seen by this buffer, ignoring deleted messages and the logger's own notices. */
  latestMessageId() {
    for ( let i = this.messageOrder.length - 1; i >= 0; i-- ) {
      const { id } = this.messageOrder[i];
      if ( this.messages.get(id)?.deleted_seq ) continue;
      if ( game.messages.get(id)?.flags?.[MODULE_ID]?.notice ) continue;
      return id;
    }
    return null;
  }

  /** Open an action at this message (replaces an open start that was never closed). */
  markStart(messageId) {
    if ( !this.canMark(messageId) ) return false;
    this.openStart = messageId;
    this._marksChanged();
    return true;
  }

  /** Close the open action at this message. Returns the new action, or null. */
  markEnd(messageId, note = null) {
    if ( !this.canEndAt(messageId) ) return null;
    const action = {
      index: this.actions.length + 1,
      start_message_id: this.openStart,
      end_message_id: messageId,
      marked_at: new Date().toISOString(),
      note
    };
    this.actions.push(action);
    this.openStart = null;
    this._marksChanged();
    return action;
  }

  clearOpenStart() {
    this.openStart = null;
    this._marksChanged();
  }

  /** Message ids that are the start or end of a closed action. */
  hasMarks(messageId) {
    return this.actions.some(a => (a.start_message_id === messageId) || (a.end_message_id === messageId));
  }

  /** Remove every closed action that starts or ends at this message. */
  removeMarksAt(messageId) {
    const before = this.actions.length;
    this.actions = this.actions.filter(a => (a.start_message_id !== messageId) && (a.end_message_id !== messageId));
    this.actions.forEach((a, i) => a.index = i + 1);
    this._marksChanged();
    return before - this.actions.length;
  }

  _marksChanged() {
    this._dirty = true;
    this._touch();
    this.refreshMarks();
    this.onStateChange();
  }

  /** CSS classes for a chat message element, from the marks. */
  markClasses(messageId) {
    const out = [];
    if ( messageId === this.openStart ) out.push("fvtt-logmod-mark-open");
    if ( this.actions.some(a => a.start_message_id === messageId) ) out.push("fvtt-logmod-mark-start");
    if ( this.actions.some(a => a.end_message_id === messageId) ) out.push("fvtt-logmod-mark-end");
    return out;
  }

  /** Re-apply mark classes to every rendered chat message (chat log and popouts). */
  refreshMarks() {
    const all = ["fvtt-logmod-mark-open", "fvtt-logmod-mark-start", "fvtt-logmod-mark-end"];
    for ( const el of document.querySelectorAll(".chat-message[data-message-id]") ) {
      el.classList.remove(...all);
      const cls = this.markClasses(el.dataset.messageId);
      if ( cls.length ) el.classList.add(...cls);
    }
  }

  /* -------------------------------------------- */
  /*  Reconstruction and export                   */
  /* -------------------------------------------- */

  static _latestAt(versions, seq) {
    let found = null;
    for ( const v of versions ) {
      if ( v.seq > seq ) break;
      found = v;
    }
    return found;
  }

  /** Full state of the recorded scene as it was right after event `seq`. */
  snapshotAt(seq) {
    const out = { seq, scene: null, tokens: [], actors: [], combats: [], templates: [], targets: {} };
    const actors = new Map();
    const actorOf = uuid => {
      let a = actors.get(uuid);
      if ( !a ) {
        a = { uuid, root: null, items: [], effects: [], derived: null };
        actors.set(uuid, a);
      }
      return a;
    };
    for ( const [key, versions] of this.units ) {
      const v = Recorder._latestAt(versions, seq);
      if ( !v || (v.json === null) ) continue;
      const data = JSON.parse(v.json);
      const [kind, a] = key.split("|");
      switch ( kind ) {
        case "scene": out.scene = data; break;
        case "token": out.tokens.push(data); break;
        case "actor": actorOf(a).root = data; break;
        case "item": actorOf(a).items.push(data); break;
        case "effect": actorOf(a).effects.push(data); break;
        case "derived": actorOf(a).derived = data; break;
        case "combat": out.combats.push(data); break;
        case "template": out.templates.push(data); break;
        case "targets": out.targets[a] = data; break;
      }
    }
    out.actors = Array.from(actors.values()).filter(x => x.root);
    out.token_actor = {};
    for ( const t of out.tokens ) out.token_actor[t._id] = this._tokenActorUuid(t);
    return out;
  }

  /** Which actor a token shows (needed to join tokens and actors offline). */
  _tokenActorUuid(t) {
    if ( t.actorLink ) return `Actor.${t.actorId}`;
    return `Scene.${this.sceneId}.Token.${t._id}.Actor.${t.actorId}`;
  }

  /** All versions of one chat message seen while recording. */
  _messageRecord(id) {
    const rec = this.messages.get(id);
    return {
      id,
      seq: rec?.seq ?? null,
      deleted_seq: rec?.deleted_seq ?? null,
      versions: (rec?.versions ?? []).map(v => ({ seq: v.seq, data: JSON.parse(v.json) }))
    };
  }

  /** One message as it was at `seq` (the form used by single action records). */
  _messageAt(id, seq) {
    const rec = this.messages.get(id);
    const versions = (rec?.versions ?? []).filter(v => v.seq <= seq);
    const last = versions[versions.length - 1];
    const data = last ? JSON.parse(last.json) : (game.messages.get(id)?.toObject() ?? null);
    return {
      id,
      seq: rec?.seq ?? null,
      deleted: !!rec?.deleted_seq && (rec.deleted_seq <= seq),
      data,
      history: versions.length > 1 ? versions.map(v => ({ seq: v.seq, data: JSON.parse(v.json) })) : undefined
    };
  }

  /**
   * Where an action sits in the buffer. State boundaries are widened on purpose: the start state is the state right
   * after the message before the start message, the end state is the state right before the message after the end
   * message (or the last seq). Everything in between is kept, so the exact cut is decided offline.
   */
  _actionWindow(startId, endId) {
    const order = this.messageOrder;
    const iStart = order.findIndex(m => m.id === startId);
    const iEnd = order.findIndex(m => m.id === endId);
    const prev = iStart > 0 ? order[iStart - 1] : null;
    const next = (iEnd >= 0) && (iEnd < order.length - 1) ? order[iEnd + 1] : null;
    return {
      iStart,
      iEnd,
      start_message_id: startId,
      end_message_id: endId,
      start_message_seq: this.creationSeq(startId),
      end_message_seq: this.creationSeq(endId),
      prev_message_id: prev?.id ?? null,
      next_message_id: next?.id ?? null,
      state_start_seq: prev ? prev.seq : 0,
      state_end_seq: next ? next.seq - 1 : this.seq
    };
  }

  /** Messages created before recording started (by timestamp), newest last. */
  _contextBefore(limitSeq) {
    const n = getSetting("contextCount");
    if ( !(n > 0) ) return [];
    const started = Date.parse(this.startedAt ?? "") || Infinity;
    const before = game.messages.contents.filter(m => {
      const s = this.creationSeq(m.id);
      if ( s !== null ) return (limitSeq !== undefined) && (s < limitSeq);
      return (m.timestamp ?? 0) <= started;
    });
    return before.slice(-n).map(m => ({ id: m.id, seq: this.creationSeq(m.id), data: m.toObject() }));
  }

  _referencedDocs(snapshots) {
    const tracked = Array.from(this.actors.keys());
    const origins = new Set();
    const collect = effect => {
      const o = effect?.origin;
      if ( (typeof o !== "string") || !o ) return;
      // A relative UUID (".Item.abc") can only point inside the same actor, which is already in the snapshot.
      if ( o.startsWith(".") ) return;
      if ( tracked.some(u => o.startsWith(`${u}.`) || (o === u)) ) return;
      origins.add(o);
    };
    for ( const snap of snapshots ) {
      for ( const a of snap.actors ) {
        a.effects.forEach(collect);
        for ( const item of a.items ) (item.effects ?? []).forEach(collect);
      }
    }
    const out = {};
    for ( const uuid of origins ) {
      try {
        const doc = fromUuidSync(uuid);
        out[uuid] = { as_of: "export_time", data: doc?.toObject ? doc.toObject() : (doc ?? null) };
      } catch(err) {
        out[uuid] = { as_of: "export_time", data: null, error: String(err?.message ?? err) };
      }
    }
    return out;
  }

  _recordingInfo() {
    return {
      session_id: this.sessionId,
      scene: { id: this.sceneId, name: this.sceneName },
      status: this.status,
      started_at: this.startedAt,
      stopped_at: this.stoppedAt,
      stop_reason: this.stopReason,
      last_seq: this.seq,
      restored_after_reload: this.restored
    };
  }

  /**
   * The whole buffer in one record: every unit version (the seq-0 versions are the state when recording started),
   * every event, every message version, and the marked actions. Any state in between can be rebuilt offline.
   */
  buildSessionRecord() {
    if ( this.status === RECORDING ) this._flush();
    const units = {};
    for ( const [key, versions] of this.units ) {
      units[key] = versions.map(v => ({ seq: v.seq, data: v.json === null ? null : JSON.parse(v.json) }));
    }
    const created = this.messageOrder.map(m => this._messageRecord(m.id));
    const preexisting = Array.from(this.messages.entries())
      .filter(([, rec]) => rec.seq === null)
      .map(([id]) => this._messageRecord(id));
    const actions = this.actions.map(a => {
      const w = this._actionWindow(a.start_message_id, a.end_message_id);
      delete w.iStart;
      delete w.iEnd;
      return { index: a.index, marked_at: a.marked_at, note: a.note ?? null, ...w };
    });
    const openStart = this.openStart
      ? { message_id: this.openStart, message_seq: this.creationSeq(this.openStart) } : null;
    return {
      format: FORMAT_SESSION,
      format_version: FORMAT_VERSIONS.session,
      exported_at: new Date().toISOString(),
      exporter: exporterInfo(),
      environment: environmentInfo(),
      recording: this._recordingInfo(),
      integrity: {
        connection_gaps: this.gaps,
        complete: (this.gaps.length === 0) && !this.restored?.was_recording
      },
      users: usersInfo(),
      actions,
      open_start: openStart,
      context_messages: this._contextBefore(),
      messages: created,
      preexisting_messages_changed: preexisting,
      units,
      timeline: this.events,
      referenced: this._referencedDocs([this.snapshotAt(0), this.snapshotAt(this.seq)]),
      status_effects: statusEffectsInfo()
    };
  }

  /** A self-contained record of one action (optional; the session record is the main export). */
  buildActionRecord(startId, endId, note = null) {
    if ( this.status === RECORDING ) this._flush();
    const w = this._actionWindow(startId, endId);
    if ( (w.iStart < 0) || (w.iEnd < 0) || (w.iEnd < w.iStart) ) throw new Error("Invalid start/end messages");
    const stateStart = this.snapshotAt(w.state_start_seq);
    const messages = this.messageOrder.slice(w.iStart, w.iEnd + 1).map(m => this._messageAt(m.id, w.state_end_seq));
    const timeline = this.events.filter(e => (e.seq > w.state_start_seq) && (e.seq <= w.state_end_seq));
    const unitVersions = [];
    for ( const [key, versions] of this.units ) {
      for ( const v of versions ) {
        if ( (v.seq > w.state_start_seq) && (v.seq <= w.state_end_seq) ) {
          unitVersions.push({ seq: v.seq, unit: key, data: v.json === null ? null : JSON.parse(v.json) });
        }
      }
    }
    unitVersions.sort((a, b) => a.seq - b.seq);
    const gaps = this.gaps.filter(g => (g.from_seq <= w.state_end_seq) && ((g.to_seq ?? Infinity) > w.state_start_seq));
    delete w.iStart;
    delete w.iEnd;
    this.exportCount += 1;
    this._touch();
    return {
      format: FORMAT_ACTION,
      format_version: FORMAT_VERSIONS.action,
      record_id: `${this.sessionId}-${String(this.exportCount).padStart(3, "0")}`,
      exported_at: new Date().toISOString(),
      exporter: exporterInfo(),
      environment: environmentInfo(),
      recording: this._recordingInfo(),
      anchors: w,
      integrity: {
        connection_gaps: gaps,
        complete: gaps.length === 0
      },
      note,
      users: usersInfo(),
      context_messages: this._contextBefore(w.start_message_seq),
      messages,
      next_message: w.next_message_id ? this._messageAt(w.next_message_id, this.seq) : null,
      state_start: stateStart,
      timeline,
      unit_versions: unitVersions,
      referenced: this._referencedDocs([stateStart]),
      status_effects: statusEffectsInfo()
    };
  }
}
