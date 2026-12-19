export const MODULE_ID = "fvtt-logmod";

/** Canvas layer name used by the left-side control group. */
export const LAYER_NAME = "logmod";

export const FORMAT_SESSION = "fvtt-logmod.session-record";
export const FORMAT_ACTION = "fvtt-logmod.action-record";
export const FORMAT_WORLD = "fvtt-logmod.world-snapshot";
/** Version of each file format. The action record lost its state_end snapshot in version 2. */
export const FORMAT_VERSIONS = { session: 1, action: 2, world: 1 };

/** Persisted buffer layout in IndexedDB. */
export const STORAGE_SCHEMA = 1;

/** Embedded collections removed from the Scene "root" unit; tokens and templates are kept as their own units. */
export const SCENE_EMBEDDED = ["tokens", "walls", "lights", "sounds", "notes", "tiles", "drawings", "templates", "regions"];

/** World setting keys whose values are replaced in the world snapshot because they may hold secrets. */
export const SECRET_SETTING_PATTERN = /(api[_.-]?key|apikey|secret|password|passwd|credential|access[_.-]?token|auth[_.-]?token|bearer)/i;

export const i18n = (key, data) => (data ? game.i18n.format(key, data) : game.i18n.localize(key));
