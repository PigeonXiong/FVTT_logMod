import { MODULE_ID } from "./constants.js";
import { toPlain } from "./serialize.js";

/** Core, system, world and module versions, needed to interpret the raw data later. */
export function environmentInfo() {
  return {
    core: {
      version: game.version,
      generation: game.release?.generation ?? null,
      build: game.release?.build ?? null
    },
    system: {
      id: game.system.id,
      title: game.system.title,
      version: game.system.version
    },
    world: {
      id: game.world.id,
      title: game.world.title
    },
    logger: {
      id: MODULE_ID,
      version: game.modules.get(MODULE_ID)?.version ?? null
    },
    modules: Array.from(game.modules)
      .filter(m => m.active)
      .map(m => ({ id: m.id, title: m.title, version: m.version }))
  };
}

/** Who produced the file. */
export function exporterInfo() {
  const u = game.user;
  return { id: u.id, name: u.name, role: u.role, is_gm: u.isGM };
}

/** Users with identifying fields only (never passwords or permissions). */
export function usersInfo() {
  return game.users.map(u => ({
    id: u.id,
    name: u.name,
    role: u.role,
    is_gm: u.isGM,
    color: u.color?.toString?.() ?? u.color ?? null,
    character: u.character?.id ?? null,
    active: u.active
  }));
}

/** Status effect / condition definitions, which live in system code rather than in the world database. */
export function statusEffectsInfo() {
  try {
    return toPlain(CONFIG.statusEffects, { maxDepth: 8 });
  } catch(err) {
    return { error: String(err?.message ?? err) };
  }
}

/** Compact local timestamp for file names: YYYYMMDD-HHMMSS. */
export function fileStamp(date = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-`
    + `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}
