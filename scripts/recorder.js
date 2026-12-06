import { MODULE_ID, FORMAT_ACTION, FORMAT_VERSION, SCENE_EMBEDDED, i18n } from "./constants.js";
import {
  actorRoot, tokenSource, sceneRoot, actorDerived, owningActor, combatSceneId, toPlain
} from "./serialize.js";
import { environmentInfo, exporterInfo, usersInfo, statusEffectsInfo } from "./meta.js";
import { getSetting } from "./settings.js";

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
 */
export class Recorder {
  constructor() {
    this._hooksRegistered = false;
    /** Called after any state change so the UI can refresh. */
    this.onStateChange = () => {};
    this._clear();
  }

  _clear() {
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
    this.startAnchor = null;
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
    this._clearAnchorMarks();
    this._clear();
    this.status = RECORDING;
    this.sessionId = foundry.utils.randomID(8);
    this.sceneId = scene.id;
    this.sceneName = scene.name;
    this.startedAt = new Date().toISOString();
    this._captureBaseline(scene);
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Started", { scene: scene.name }));
    this._announce("FVTTLOGMOD.Chat.Started");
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
    this.onStateChange();
    return true;
  }

  clear() {
    if ( this.status === RECORDING ) return false;
    this._clearAnchorMarks();
    this._clear();
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Cleared"));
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
  /*  Anchors                                     */
  /* -------------------------------------------- */

  /** Creation seq of a message recorded by this buffer, or null if it was created before recording started. */
  creationSeq(messageId) {
    return this.messages.get(messageId)?.seq ?? null;
  }

  canStartAt(messageId) {
    return this.hasBuffer && (this.creationSeq(messageId) !== null);
  }

  canEndAt(messageId) {
    if ( !this.hasBuffer || !this.startAnchor ) return false;
    const s = this.creationSeq(this.startAnchor);
    const e = this.creationSeq(messageId);
    return (s !== null) && (e !== null) && (e >= s);
  }

  setStart(messageId) {
    if ( !this.canStartAt(messageId) ) return false;
    this._clearAnchorMarks();
    this.startAnchor = messageId;
    this._markAnchor(messageId);
    return true;
  }

  clearStart() {
    this._clearAnchorMarks();
    this.startAnchor = null;
  }

  _markAnchor(messageId) {
    for ( const el of document.querySelectorAll(`.chat-message[data-message-id="${messageId}"]`) ) {
      el.classList.add("fvtt-logmod-anchor");
    }
  }

  _clearAnchorMarks() {
    for ( const el of document.querySelectorAll(".chat-message.fvtt-logmod-anchor") ) {
      el.classList.remove("fvtt-logmod-anchor");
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
    // Which token shows which actor (needed to join tokens and actors offline)
    out.token_actor = {};
    for ( const t of out.tokens ) {
      const uuid = t.actorLink ? `Actor.${t.actorId}` : `${this._scene()?.uuid ?? `Scene.${this.sceneId}`}.Token.${t._id}.Actor.${t.actorId}`;
      out.token_actor[t._id] = uuid;
    }
    return out;
  }

  _messageAt(id, seq) {
    const rec = this.messages.get(id);
    const versions = (rec?.versions ?? []).filter(v => v.seq <= seq);
    const last = versions[versions.length - 1];
    let data = last ? JSON.parse(last.json) : (game.messages.get(id)?.toObject() ?? null);
    return {
      id,
      seq: rec?.seq ?? null,
      deleted: !!rec?.deleted_seq && (rec.deleted_seq <= seq),
      data,
      history: versions.length > 1 ? versions.map(v => ({ seq: v.seq, data: JSON.parse(v.json) })) : undefined
    };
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

  /**
   * Build the action record between two chat messages.
   * State boundaries are widened on purpose: state_start is the state right after the message before the start
   * message, state_end is the state right before the message after the end message (or now). Every change in
   * between is included, so the exact cut can be decided offline.
   */
  buildActionRecord(endMessageId, note = null) {
    if ( this.status === RECORDING ) this._flush();
    const startId = this.startAnchor;
    if ( !this.canEndAt(endMessageId) ) throw new Error("Invalid start/end messages");
    const order = this.messageOrder;
    const iStart = order.findIndex(m => m.id === startId);
    const iEnd = order.findIndex(m => m.id === endMessageId);
    const prev = iStart > 0 ? order[iStart - 1] : null;
    const next = (iEnd >= 0) && (iEnd < order.length - 1) ? order[iEnd + 1] : null;
    const stateStartSeq = prev ? prev.seq : 0;
    const stateEndSeq = next ? next.seq - 1 : this.seq;

    const stateStart = this.snapshotAt(stateStartSeq);
    const stateEnd = this.snapshotAt(stateEndSeq);

    const messages = order.slice(iStart, iEnd + 1).map(m => this._messageAt(m.id, stateEndSeq));

    const startSeq = this.creationSeq(startId);
    const n = getSetting("contextCount");
    const before = game.messages.contents.filter(m => {
      const s = this.creationSeq(m.id);
      return (s === null) || (s < startSeq);
    });
    const context = n > 0 ? before.slice(-n).map(m => ({
      id: m.id, seq: this.creationSeq(m.id), data: m.toObject()
    })) : [];

    const timeline = this.events.filter(e => (e.seq > stateStartSeq) && (e.seq <= stateEndSeq));
    const unitVersions = [];
    for ( const [key, versions] of this.units ) {
      for ( const v of versions ) {
        if ( (v.seq > stateStartSeq) && (v.seq <= stateEndSeq) ) {
          unitVersions.push({ seq: v.seq, unit: key, data: v.json === null ? null : JSON.parse(v.json) });
        }
      }
    }
    unitVersions.sort((a, b) => a.seq - b.seq);

    const gaps = this.gaps.filter(g => (g.from_seq <= stateEndSeq) && ((g.to_seq ?? Infinity) > stateStartSeq));

    this.exportCount += 1;
    return {
      format: FORMAT_ACTION,
      format_version: FORMAT_VERSION,
      record_id: `${this.sessionId}-${String(this.exportCount).padStart(3, "0")}`,
      exported_at: new Date().toISOString(),
      exporter: exporterInfo(),
      environment: environmentInfo(),
      recording: {
        session_id: this.sessionId,
        scene: { id: this.sceneId, name: this.sceneName },
        status: this.status,
        started_at: this.startedAt,
        stopped_at: this.stoppedAt,
        stop_reason: this.stopReason,
        last_seq: this.seq
      },
      anchors: {
        start_message_id: startId,
        end_message_id: endMessageId,
        start_message_seq: startSeq,
        end_message_seq: this.creationSeq(endMessageId),
        prev_message_id: prev?.id ?? null,
        next_message_id: next?.id ?? null,
        state_start_seq: stateStartSeq,
        state_end_seq: stateEndSeq
      },
      integrity: {
        connection_gaps: gaps,
        complete: gaps.length === 0
      },
      note,
      users: usersInfo(),
      context_messages: context,
      messages,
      next_message: next ? this._messageAt(next.id, this.seq) : null,
      state_start: stateStart,
      state_end: stateEnd,
      timeline,
      unit_versions: unitVersions,
      referenced: this._referencedDocs([stateStart, stateEnd]),
      status_effects: statusEffectsInfo()
    };
  }
}
