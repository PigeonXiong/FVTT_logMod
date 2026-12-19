import { FORMAT_WORLD, FORMAT_VERSIONS, SECRET_SETTING_PATTERN, i18n } from "./constants.js";
import { environmentInfo, exporterInfo, usersInfo, statusEffectsInfo, fileStamp } from "./meta.js";
import { downloadJSON, formatBytes } from "./download.js";
import { getSetting } from "./settings.js";

let busy = false;

/**
 * Export every world document as raw source data, read through the document API in the browser.
 * Media files are not downloaded; documents keep their file paths. User passwords are never read,
 * and world settings whose key looks like a secret have their value replaced.
 */
export async function exportWorldSnapshot() {
  if ( !game.user.isGM ) return;
  if ( busy ) return;
  busy = true;
  ui.notifications.info(i18n("FVTTLOGMOD.Notify.WorldWorking"));
  try {
    const data = await buildWorldSnapshot();
    const opts = { compress: getSetting("compress"), stripMedia: getSetting("stripInlineMedia") };
    data.export_options = { compressed: opts.compress, strip_inline_media: opts.stripMedia };
    const { filename, bytes } = await downloadJSON(data, `logmod_world_${game.world.id}_${fileStamp()}`, opts);
    ui.notifications.info(i18n("FVTTLOGMOD.Notify.Downloaded", { file: filename, size: formatBytes(bytes) }));
  } catch(err) {
    console.error(err);
    ui.notifications.error(i18n("FVTTLOGMOD.Notify.Failed", { error: err?.message ?? err }));
  } finally {
    busy = false;
  }
}

export async function buildWorldSnapshot() {
  const collections = {};
  // Foundry's Collection iterates over values, so entries() is needed to get the document names.
  for ( const [documentName, collection] of game.collections.entries() ) {
    if ( ["User", "Setting"].includes(documentName) ) continue;
    collections[documentName] = collection.contents.map(d => d.toObject());
  }

  const settings = game.settings.storage.get("world")?.contents.map(s => {
    const o = s.toObject();
    if ( SECRET_SETTING_PATTERN.test(o.key ?? "") ) o.value = "[REDACTED]";
    return o;
  }) ?? [];

  const allPacks = getSetting("snapshotAllPacks");
  const packs = [];
  for ( const pack of game.packs ) {
    const meta = pack.metadata;
    const entry = {
      collection: pack.collection,
      label: meta.label,
      type: meta.type ?? meta.documentName ?? pack.documentName,
      package_type: meta.packageType ?? null,
      package_name: meta.packageName ?? meta.package ?? null,
      system: meta.system ?? null
    };
    const full = allPacks || (meta.packageType === "world");
    if ( full ) {
      try {
        const docs = await pack.getDocuments();
        entry.mode = "full";
        entry.documents = docs.map(d => d.toObject());
      } catch(err) {
        entry.mode = "error";
        entry.error = String(err?.message ?? err);
      }
    }
    else {
      entry.mode = "index";
      entry.index = Array.from(pack.index.values());
    }
    packs.push(entry);
  }

  let world = null;
  try {
    world = game.world.toObject();
  } catch(err) {
    world = { id: game.world.id, title: game.world.title };
  }

  return {
    format: FORMAT_WORLD,
    format_version: FORMAT_VERSIONS.world,
    exported_at: new Date().toISOString(),
    exporter: exporterInfo(),
    environment: environmentInfo(),
    world,
    users: usersInfo(),
    settings,
    collections,
    packs,
    status_effects: statusEffectsInfo()
  };
}
