/**
 * Helpers that turn live Foundry objects into plain JSON-safe data.
 * Nothing here interprets game rules: values are copied as they are.
 */

const SKIP_KEYS = new Set(["parent", "_source", "apps", "_sheet", "_object", "collection", "_initialized"]);

/**
 * Convert an arbitrary value (e.g. the result of Actor#getRollData) into plain JSON data.
 * Documents become {"@ref": uuid}; functions and canvas objects are dropped; cycles become "[Circular]".
 * @param {*} value
 * @param {object} [options]
 * @param {number} [options.maxDepth=12]
 * @param {number} [options.maxNodes=200000]
 * @returns {*}
 */
export function toPlain(value, { maxDepth = 12, maxNodes = 200000 } = {}) {
  const path = new WeakSet();
  let nodes = 0;
  const DocumentClass = foundry.abstract.Document;

  const walk = (v, depth) => {
    if ( v === null || v === undefined ) return null;
    const t = typeof v;
    if ( t === "string" || t === "boolean" ) return v;
    if ( t === "number" ) return Number.isFinite(v) ? v : null;
    if ( t === "bigint" ) return v.toString();
    if ( t === "function" || t === "symbol" ) return undefined;
    if ( ++nodes > maxNodes ) return "[Truncated]";
    if ( depth > maxDepth ) return "[MaxDepth]";
    if ( v instanceof DocumentClass ) return { "@ref": v.uuid ?? v.id ?? null };
    if ( globalThis.PIXI?.DisplayObject && (v instanceof PIXI.DisplayObject) ) return undefined;
    if ( (typeof Node !== "undefined") && (v instanceof Node) ) return undefined;
    if ( v instanceof Date ) return Number.isNaN(v.getTime()) ? null : v.toISOString();
    if ( path.has(v) ) return "[Circular]";
    path.add(v);
    try {
      if ( Array.isArray(v) || ArrayBuffer.isView(v) ) {
        return Array.from(v, x => {
          const r = walk(x, depth + 1);
          return r === undefined ? null : r;
        });
      }
      if ( v instanceof Map ) {
        const o = {};
        for ( const [k, x] of v ) {
          const r = walk(x, depth + 1);
          if ( r !== undefined ) o[String(k)] = r;
        }
        return o;
      }
      if ( v instanceof Set ) return Array.from(v, x => walk(x, depth + 1)).filter(x => x !== undefined);
      const o = {};
      for ( const k of Object.keys(v) ) {
        if ( SKIP_KEYS.has(k) ) continue;
        let x;
        try {
          x = v[k];
        } catch(err) {
          continue;
        }
        const r = walk(x, depth + 1);
        if ( r !== undefined ) o[k] = r;
      }
      return o;
    } finally {
      path.delete(v);
    }
  };
  return walk(value, 0);
}

/** Actor source without embedded collections (items and effects are stored as their own units). */
export function actorRoot(actor) {
  const o = actor.toObject();
  delete o.items;
  delete o.effects;
  return o;
}

/** Token source without the ActorDelta (the synthetic actor is stored as its own units). */
export function tokenSource(token) {
  const o = token.toObject();
  delete o.delta;
  delete o.actorData; // pre-v11 name, harmless if absent
  return o;
}

/** Scene source without its embedded collections. */
export function sceneRoot(scene, embedded) {
  const o = scene.toObject();
  for ( const k of embedded ) delete o[k];
  return o;
}

/**
 * Derived values computed by the game system at runtime (not stored in the database).
 * getRollData is the core API that formulas such as "1d20 + @abilities.str.mod" are resolved against.
 */
export function actorDerived(actor) {
  const out = { statuses: [], rollData: null };
  try {
    out.statuses = Array.from(actor.statuses ?? []);
  } catch(err) {
    out.statuses_error = String(err?.message ?? err);
  }
  try {
    out.rollData = toPlain(actor.getRollData());
  } catch(err) {
    out.rollData_error = String(err?.message ?? err);
  }
  return out;
}

/** Find the Actor that ultimately owns an embedded document (handles items and effects of unlinked tokens). */
export function owningActor(doc) {
  let p = doc?.parent;
  while ( p ) {
    if ( p.documentName === "Actor" ) return p;
    if ( p.documentName === "ActorDelta" ) return p.parent?.actor ?? null;
    p = p.parent;
  }
  return null;
}

/** The id of the Scene a Combat belongs to, or null for an unlinked combat. */
export function combatSceneId(combat) {
  return combat?.scene?.id ?? combat?._source?.scene ?? null;
}
