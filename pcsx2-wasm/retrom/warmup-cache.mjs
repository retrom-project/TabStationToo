// SPDX-License-Identifier: GPL-3.0-or-later

// Bounded IndexedDB cache for per-game WebGPU TFX pipeline lists and EE JIT code lists.
// Matches the shared-memory layouts exposed by pcsx2web_tfx_log / pcsx2web_tfx_prewarm
// (WebGPUHost.h) and pcsx2web_ee_code_log / pcsx2web_ee_code_list (EEJit.h).

const DEFAULT_DB_NAME = 'retrom-pcsx2-warmup-v1';
const STORE_TFX = 'tfx';
const STORE_EE = 'ee';
const DEFAULT_MAX_GAMES = 32;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_SAVE_MS = 15000;

export const TFX_SPEC = Object.freeze({
  store: STORE_TFX,
  entryBytes: 36,
  capacity: 4096,
  headerBytes: 16,
  logFn: '_pcsx2web_tfx_log',
  slotFn: '_pcsx2web_tfx_prewarm',
});

export const EE_CODE_SPEC = Object.freeze({
  store: STORE_EE,
  entryBytes: 8,
  capacity: 32768,
  headerBytes: 16,
  logFn: '_pcsx2web_ee_code_log',
  slotFn: '_pcsx2web_ee_code_list',
});

const SLOT_FREE = 0;
const SLOT_WRITING = 1;
const SLOT_READY = 2;

function entryKey(bytes) {
  if (bytes.byteLength === 8) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
    return `${view.getUint32(0, true)}:${view.getUint32(4, true)}`;
  }
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s;
}

function isValidRecord(rec, entryBytes) {
  return Boolean(
    rec &&
    rec.entries instanceof ArrayBuffer &&
    rec.entries.byteLength > 0 &&
    rec.entries.byteLength % entryBytes === 0 &&
    Array.isArray(rec.version) &&
    rec.version.length === 2 &&
    Number.isInteger(rec.version[0]) &&
    Number.isInteger(rec.version[1]),
  );
}

export function createIdbBackend(indexedDB, dbName = DEFAULT_DB_NAME, maxGames = DEFAULT_MAX_GAMES) {
  if (!indexedDB || typeof indexedDB.open !== 'function') {
    return null;
  }

  const openDb = () => new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(dbName, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TFX)) {
        db.createObjectStore(STORE_TFX);
      }
      if (!db.objectStoreNames.contains(STORE_EE)) {
        db.createObjectStore(STORE_EE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || Error('IDB_OPEN_FAILED'));
    req.onblocked = () => reject(Error('IDB_OPEN_BLOCKED'));
  });

  const runTx = async (storeName, mode, fn) => {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;
        const done = (value) => { result = value; };
        fn(store, done);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error || Error('IDB_TX_FAILED'));
        tx.onabort = () => reject(tx.error || Error('IDB_TX_ABORTED'));
      });
    } finally {
      try { db.close(); } catch {}
    }
  };

  return {
    async get(storeName, key) {
      return runTx(storeName, 'readonly', (store, done) => {
        const req = store.get(key);
        req.onsuccess = () => done(req.result ?? null);
      });
    },
    async put(storeName, key, record) {
      await runTx(storeName, 'readwrite', (store) => {
        store.put(record, key);
        if (typeof store.getAllKeys !== 'function') {
          return;
        }
        const keysReq = store.getAllKeys();
        keysReq.onsuccess = () => {
          const keys = keysReq.result;
          if (!Array.isArray(keys) || keys.length <= maxGames) {
            return;
          }
          const entries = [];
          let pending = keys.length;
          for (const k of keys) {
            const r = store.get(k);
            r.onsuccess = () => {
              const savedAt = Number(r.result?.savedAt) || 0;
              entries.push({ key: k, savedAt });
              if (--pending === 0) {
                entries.sort((a, b) => a.savedAt - b.savedAt);
                const toDelete = entries.length - maxGames;
                for (let i = 0; i < toDelete; i++) {
                  if (entries[i].key !== key) {
                    store.delete(entries[i].key);
                  }
                }
              }
            };
          }
        };
      });
    },
  };
}

export function createChannel(spec, { gameKey, module, getMemoryBuffer, storage, now = () => performance.now() }) {
  const state = {
    disposed: false,
    session: -1,
    read: 0,
    version: null,
    used: [],
    usedSet: new Set(),
    stored: null,
    pendingHandOver: null,
    dirty: false,
    lastSave: 0,
    writes: Promise.resolve(),
  };

  const hasExports = () =>
    Boolean(module && typeof module[spec.logFn] === 'function' && typeof module[spec.slotFn] === 'function');

  const handOver = () => {
    if (state.disposed || !state.pendingHandOver || !hasExports()) {
      return false;
    }
    const buf = getMemoryBuffer();
    if (!buf) {
      return false;
    }
    const ptr = module[spec.slotFn]() >>> 0;
    const totalBytes = spec.headerBytes + spec.capacity * spec.entryBytes;
    if (!ptr || ptr + totalBytes > buf.byteLength) {
      return false;
    }
    const words = new Int32Array(buf, ptr, spec.headerBytes / 4);
    if (Atomics.compareExchange(words, 0, SLOT_FREE, SLOT_WRITING) !== SLOT_FREE &&
        Atomics.compareExchange(words, 0, SLOT_READY, SLOT_WRITING) !== SLOT_READY) {
      return false;
    }
    const rec = state.pendingHandOver;
    state.pendingHandOver = null;
    const count = Math.min(Math.floor(rec.entries.byteLength / spec.entryBytes), spec.capacity);
    new Uint8Array(buf, ptr + spec.headerBytes, count * spec.entryBytes)
      .set(new Uint8Array(rec.entries, 0, count * spec.entryBytes));
    words[2] = rec.version[0] | 0;
    words[3] = rec.version[1] | 0;
    Atomics.store(words, 1, count);
    Atomics.store(words, 0, SLOT_READY);
    return true;
  };

  const readLog = () => {
    if (state.disposed || !hasExports()) {
      return 0;
    }
    const buf = getMemoryBuffer();
    if (!buf) {
      return 0;
    }
    const ptr = module[spec.logFn]() >>> 0;
    const totalBytes = spec.headerBytes + spec.capacity * spec.entryBytes;
    if (!ptr || ptr + totalBytes > buf.byteLength) {
      return 0;
    }
    const words = new Uint32Array(buf, ptr, spec.headerBytes / 4);
    const session = Atomics.load(words, 0);
    if (session !== state.session) {
      state.session = session;
      state.read = 0;
    }
    const count = Math.min(Atomics.load(words, 1), spec.capacity);
    const version = [Atomics.load(words, 2) >>> 0, Atomics.load(words, 3) >>> 0];
    if (count <= state.read) {
      return 0;
    }
    const byteStart = ptr + spec.headerBytes + state.read * spec.entryBytes;
    const byteLen = (count - state.read) * spec.entryBytes;
    const slice = new Uint8Array(buf, byteStart, byteLen).slice();
    if (Atomics.load(words, 0) !== session) {
      return 0;
    }
    state.version = version;
    let added = 0;
    for (let o = 0; o < slice.length; o += spec.entryBytes) {
      const entry = slice.subarray(o, o + spec.entryBytes);
      const id = entryKey(entry);
      if (!state.usedSet.has(id)) {
        state.usedSet.add(id);
        state.used.push(entry);
        state.dirty = true;
        added++;
      }
    }
    state.read = count;
    return added;
  };

  const save = () => {
    readLog();
    if (!state.dirty || !state.version || !storage) {
      return state.writes;
    }
    const version = state.version;
    const merged = state.used.slice(0, spec.capacity);
    const prev = state.stored;
    if (prev && prev.version[0] === version[0] && prev.version[1] === version[1]) {
      const prevBytes = new Uint8Array(prev.entries);
      for (let o = 0; o + spec.entryBytes <= prevBytes.length && merged.length < spec.capacity; o += spec.entryBytes) {
        const entry = prevBytes.subarray(o, o + spec.entryBytes);
        if (!state.usedSet.has(entryKey(entry))) {
          merged.push(entry);
        }
      }
    }
    const out = new Uint8Array(merged.length * spec.entryBytes);
    for (let i = 0; i < merged.length; i++) {
      out.set(merged[i], i * spec.entryBytes);
    }
    const rec = { version, entries: out.buffer, savedAt: Date.now() };
    state.dirty = false;
    state.stored = rec;
    state.lastSave = now();
    state.writes = state.writes
      .then(() => storage.put(spec.store, gameKey, rec))
      .catch(() => {});
    return state.writes;
  };

  const loadAndHandOver = async () => {
    if (state.disposed || !storage || !hasExports()) {
      return false;
    }
    try {
      const rec = await storage.get(spec.store, gameKey);
      if (state.disposed || !isValidRecord(rec, spec.entryBytes)) {
        return false;
      }
      state.stored = rec;
      state.pendingHandOver = rec;
      return handOver();
    } catch {
      return false;
    }
  };

  const tick = (saveMs = DEFAULT_SAVE_MS) => {
    if (state.disposed) {
      return;
    }
    if (state.pendingHandOver) {
      handOver();
    }
    readLog();
    if (state.dirty && now() - state.lastSave >= saveMs) {
      save();
    }
  };

  const dispose = async (timeoutMs = 300) => {
    if (state.disposed) {
      return;
    }
    const pending = save();
    state.disposed = true;
    state.pendingHandOver = null;
    if (timeoutMs > 0) {
      await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]).catch(() => {});
    }
  };

  return { loadAndHandOver, handOver, readLog, save, tick, dispose, state };
}

export function createWarmupCache({
  win,
  discSha256,
  module,
  getMemoryBuffer,
  storage,
  pollMs = DEFAULT_POLL_MS,
  saveMs = DEFAULT_SAVE_MS,
  maxGames = DEFAULT_MAX_GAMES,
  now = () => performance.now(),
}) {
  const backend = storage !== undefined ? storage : createIdbBackend(win?.indexedDB, DEFAULT_DB_NAME, maxGames);
  const tfx = createChannel(TFX_SPEC, { gameKey: discSha256, module, getMemoryBuffer, storage: backend, now });
  const ee = createChannel(EE_CODE_SPEC, { gameKey: discSha256, module, getMemoryBuffer, storage: backend, now });
  let timer = null;
  let disposed = false;

  const start = async (loadTimeoutMs = 500) => {
    if (disposed) {
      return;
    }
    const setInt = win?.setInterval ? win.setInterval.bind(win) : setInterval;
    timer = setInt(() => {
      if (disposed) {
        return;
      }
      tfx.tick(saveMs);
      ee.tick(saveMs);
    }, pollMs);
    const load = Promise.all([tfx.loadAndHandOver(), ee.loadAndHandOver()]).catch(() => {});
    if (loadTimeoutMs > 0) {
      await Promise.race([load, new Promise((resolve) => setTimeout(resolve, loadTimeoutMs))]);
    } else {
      await load;
    }
  };

  const dispose = async (timeoutMs = 300) => {
    if (disposed) {
      return;
    }
    disposed = true;
    if (timer !== null) {
      const clearInt = win?.clearInterval ? win.clearInterval.bind(win) : clearInterval;
      clearInt(timer);
      timer = null;
    }
    await Promise.all([tfx.dispose(timeoutMs), ee.dispose(timeoutMs)]);
  };

  return { start, dispose, tfx, ee };
}
