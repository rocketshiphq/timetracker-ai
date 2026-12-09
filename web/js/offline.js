// Persistent storage for the offline queue: IndexedDB with a localStorage fallback.
const DB = 'tt-offline', STORE = 'kv', KEY = 'queue';

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) return reject(new Error('no indexedDB'));
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const browserQueueStorage = {
  async load() {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const r = db.transaction(STORE).objectStore(STORE).get(KEY);
        r.onsuccess = () => resolve(r.result || []);
        r.onerror = () => reject(r.error);
      });
    } catch {
      try { return JSON.parse(localStorage.getItem('tt.queue') || '[]'); } catch { return []; }
    }
  },
  async save(items) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(JSON.parse(JSON.stringify(items)), KEY);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
    } catch {
      try { localStorage.setItem('tt.queue', JSON.stringify(items)); } catch { /* ignore */ }
    }
  },
};
