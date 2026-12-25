// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import test from 'node:test';

import { EE_CODE_SPEC, TFX_SPEC, createChannel, createIdbBackend, createWarmupCache } from './warmup-cache.mjs';

function makeMockMemory(tfxLogOff = 64, tfxSlotOff = 200000, eeLogOff = 400000, eeSlotOff = 700000) {
  const sab = new SharedArrayBuffer(1024 * 1024);
  const module = {
    _pcsx2web_tfx_log: () => tfxLogOff,
    _pcsx2web_tfx_prewarm: () => tfxSlotOff,
    _pcsx2web_ee_code_log: () => eeLogOff,
    _pcsx2web_ee_code_list: () => eeSlotOff,
  };
  return { sab, module, offsets: { tfxLogOff, tfxSlotOff, eeLogOff, eeSlotOff } };
}

function makeMemoryStorage(maxGames = 32) {
  const stores = new Map();
  return {
    stores,
    async get(storeName, key) {
      return stores.get(storeName)?.get(key) ?? null;
    },
    async put(storeName, key, record) {
      let s = stores.get(storeName);
      if (!s) {
        s = new Map();
        stores.set(storeName, s);
      }
      s.set(key, record);
      if (s.size > maxGames) {
        const ordered = [...s.entries()].sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0));
        for (let i = 0; i < ordered.length - maxGames; i++) {
          if (ordered[i][0] !== key) {
            s.delete(ordered[i][0]);
          }
        }
      }
    },
  };
}

function writeLogEntries(sab, ptr, spec, { session, version, entries }) {
  const hdr = new Uint32Array(sab, ptr, 4);
  const body = new Uint8Array(sab, ptr + spec.headerBytes, entries.length * spec.entryBytes);
  for (let i = 0; i < entries.length; i++) {
    body.set(entries[i], i * spec.entryBytes);
  }
  Atomics.store(hdr, 2, version[0] >>> 0);
  Atomics.store(hdr, 3, version[1] >>> 0);
  Atomics.store(hdr, 1, entries.length);
  Atomics.store(hdr, 0, session >>> 0);
}

test('warmup-cache: TFX log read, dedup, persist, and prewarm handover roundtrip', async () => {
  const { sab, module, offsets } = makeMockMemory();
  const storage = makeMemoryStorage();
  const gameKey = 'a'.repeat(64);
  const k1 = new Uint8Array(36).fill(0x11);
  const k2 = new Uint8Array(36).fill(0x22);
  writeLogEntries(sab, offsets.tfxLogOff, TFX_SPEC, {
    session: 1,
    version: [0x12345678, 0x9abcdef0],
    entries: [k1, k2, k1],
  });

  const ch1 = createChannel(TFX_SPEC, { gameKey, module, getMemoryBuffer: () => sab, storage });
  assert.equal(ch1.readLog(), 2);
  await ch1.save();

  const saved = await storage.get(TFX_SPEC.store, gameKey);
  assert.ok(saved);
  assert.deepEqual(saved.version, [0x12345678, 0x9abcdef0]);
  assert.equal(saved.entries.byteLength, 72);

  // Second boot hands over the persisted entries into the prewarm slot.
  const ch2 = createChannel(TFX_SPEC, { gameKey, module, getMemoryBuffer: () => sab, storage });
  assert.equal(await ch2.loadAndHandOver(), true);

  const slotHdr = new Int32Array(sab, offsets.tfxSlotOff, 4);
  assert.equal(Atomics.load(slotHdr, 0), 2); // SLOT_READY
  assert.equal(Atomics.load(slotHdr, 1), 2); // 2 entries
  assert.equal(slotHdr[2] >>> 0, 0x12345678);
  assert.equal(slotHdr[3] >>> 0, 0x9abcdef0);
  const slotBody = new Uint8Array(sab, offsets.tfxSlotOff + 16, 72);
  assert.deepEqual(slotBody.subarray(0, 36), k1);
  assert.deepEqual(slotBody.subarray(36, 72), k2);
});

test('warmup-cache: retries handover when slot is busy (state=3) and discards stale versions on merge', async () => {
  const { sab, module, offsets } = makeMockMemory();
  const storage = makeMemoryStorage();
  const gameKey = 'b'.repeat(64);

  const oldEntry = new Uint8Array(8);
  new DataView(oldEntry.buffer).setUint32(0, 0x00100000, true);
  new DataView(oldEntry.buffer).setUint32(4, 0xdeadbeef, true);
  await storage.put(EE_CODE_SPEC.store, gameKey, {
    version: [1, 1],
    entries: oldEntry.buffer,
    savedAt: 100,
  });

  // Mark slot as currently being consumed by EE thread (state = 3).
  const slotHdr = new Int32Array(sab, offsets.eeSlotOff, 4);
  Atomics.store(slotHdr, 0, 3);

  const ch = createChannel(EE_CODE_SPEC, { gameKey, module, getMemoryBuffer: () => sab, storage });
  assert.equal(await ch.loadAndHandOver(), false);
  assert.ok(ch.state.pendingHandOver);

  // Once EE frees the slot, next tick completes the handover.
  Atomics.store(slotHdr, 0, 0);
  ch.tick();
  assert.equal(ch.state.pendingHandOver, null);
  assert.equal(Atomics.load(slotHdr, 0), 2);
  assert.equal(Atomics.load(slotHdr, 1), 1);

  // Logging under a new version replaces old version entries rather than mixing versions.
  const newEntry = new Uint8Array(8);
  new DataView(newEntry.buffer).setUint32(0, 0x00200000, true);
  new DataView(newEntry.buffer).setUint32(4, 0xcafebabe, true);
  writeLogEntries(sab, offsets.eeLogOff, EE_CODE_SPEC, {
    session: 2,
    version: [2, 2],
    entries: [newEntry],
  });
  await ch.save();
  const rec = await storage.get(EE_CODE_SPEC.store, gameKey);
  assert.deepEqual(rec.version, [2, 2]);
  assert.equal(rec.entries.byteLength, 8);
});

test('warmup-cache: silent no-op without indexedDB and clean dispose prevents post-stop writes', async () => {
  assert.equal(createIdbBackend(undefined), null);
  const { sab, module, offsets } = makeMockMemory();
  const cache = createWarmupCache({
    win: {},
    discSha256: 'c'.repeat(64),
    module,
    getMemoryBuffer: () => sab,
    pollMs: 5000,
  });
  await cache.start();
  await cache.dispose(50);

  const entry = new Uint8Array(36).fill(0x55);
  writeLogEntries(sab, offsets.tfxLogOff, TFX_SPEC, { session: 1, version: [1, 0], entries: [entry] });
  assert.equal(cache.tfx.readLog(), 0);
});
