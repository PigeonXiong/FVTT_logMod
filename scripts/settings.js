import { MODULE_ID } from "./constants.js";

export const getSetting = key => game.settings.get(MODULE_ID, key);

/** Whether the current user has the recorder switched on. Every user (GM or player) may record. */
export function canUseRecorder() {
  return !!getSetting("enabled");
}

/**
 * Register module settings. All settings are per user (client scope), so GMs and players both see them.
 * @param {object} callbacks
 * @param {Function} callbacks.onAccessChange  Called when the master switch changes.
 */
export function registerSettings({ onAccessChange }) {
  const prefix = "FVTTLOGMOD.Settings";
  const register = (key, data) => game.settings.register(MODULE_ID, key, {
    name: `${prefix}.${key}.Name`,
    hint: `${prefix}.${key}.Hint`,
    scope: "client",
    config: true,
    ...data
  });

  register("enabled", { type: Boolean, default: true, onChange: onAccessChange });
  register("contextCount", { type: Number, default: 30, range: { min: 20, max: 200, step: 1 } });
  register("autoExportOnStop", { type: Boolean, default: true });
  register("singleExport", { type: Boolean, default: false });
  register("askNote", { type: Boolean, default: false });
  register("recordDerived", { type: Boolean, default: true });
  register("compress", { type: Boolean, default: true });
  register("stripInlineMedia", { type: Boolean, default: true });
  register("memoryWarnMB", { type: Number, default: 300, range: { min: 50, max: 2000, step: 50 } });
  register("snapshotAllPacks", { type: Boolean, default: false });
}
