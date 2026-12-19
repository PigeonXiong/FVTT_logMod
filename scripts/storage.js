/**
 * Minimal IndexedDB key-value store. The recording buffer is saved here so that it survives a page reload.
 * IndexedDB is the browser's own local storage: nothing is written on the Foundry server.
 */

const DB_NAME = "fvtt-logmod";
const STORE = "buffers";
let dbPromise = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  dbPromise ??= openDB();
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const storageGet = key => withStore("readonly", s => s.get(key));
export const storagePut = (key, value) => withStore("readwrite", s => s.put(value, key));
export const storageDelete = key => withStore("readwrite", s => s.delete(key));
