/**
 * Browser-side download. The data never touches the Foundry server: the file is built in memory,
 * optionally gzip-compressed with the browser's CompressionStream, and saved through a temporary object URL.
 */

const INLINE_MEDIA = /data:((?:image|audio|video)\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]+/gi;

/** JSON.stringify replacer that keeps inline base64 media as a short placeholder with its type and length. */
export function stripInlineMedia(key, value) {
  if ( (typeof value === "string") && (value.length > 256) && value.includes(";base64,") ) {
    return value.replace(INLINE_MEDIA, (match, type) => `data:${type};base64,[omitted ${match.length} chars]`);
  }
  return value;
}

/**
 * @param {object} data       Plain JSON data.
 * @param {string} baseName   File name without extension.
 * @param {object} [options]
 * @param {boolean} [options.compress=true]
 * @param {boolean} [options.stripMedia=false]   Replace inline base64 media (data: URIs) with placeholders.
 * @returns {Promise<{filename: string, bytes: number}>}
 */
export async function downloadJSON(data, baseName, { compress = true, stripMedia = false } = {}) {
  const text = JSON.stringify(data, stripMedia ? stripInlineMedia : undefined);
  let blob = new Blob([text], { type: "application/json" });
  let filename = `${baseName}.json`;
  if ( compress && (typeof CompressionStream === "function") ) {
    const stream = blob.stream().pipeThrough(new CompressionStream("gzip"));
    blob = await new Response(stream).blob();
    blob = new Blob([blob], { type: "application/gzip" });
    filename = `${baseName}.json.gz`;
  }
  saveBlob(blob, filename);
  return { filename, bytes: blob.size };
}

/** Same mechanism as Foundry's own saveDataToFile (a detached link and a synthetic click). */
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  // Give the browser time to start the download before releasing the memory.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function formatBytes(n) {
  if ( n < 1024 ) return `${n} B`;
  if ( n < 1024 * 1024 ) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
