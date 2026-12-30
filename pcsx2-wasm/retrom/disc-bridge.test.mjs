// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCK_MAGIC,
  BLOCK_READY,
  BLOCK_STOPPED,
  BLOCK_VERSION,
  CANCEL_REQUESTED,
  E_CANCELLED,
  E_IO,
  E_STALE,
  H_DOORBELL,
  H_GENERATION,
  H_MAGIC,
  H_SIZE_HI,
  H_SIZE_LO,
  H_SLOT_BYTES,
  H_SLOTS,
  H_STATE,
  H_VERSION,
  S_CANCEL,
  S_DST,
  S_GENERATION,
  S_LENGTH,
  S_OFFSET_HI,
  S_OFFSET_LO,
  S_RESULT,
  S_STATE,
  SLOT_DONE,
  SLOT_FREE,
  SLOT_PENDING,
  attachDiscBridge,
  detectDiscExtension,
} from './disc-bridge.mjs';

function makeRequestBlock(memory, blockPtr, slots = 4) {
  const i32 = new Int32Array(memory.buffer);
  const hdr = blockPtr >>> 2;
  Atomics.store(i32, hdr + H_MAGIC, BLOCK_MAGIC);
  Atomics.store(i32, hdr + H_VERSION, BLOCK_VERSION);
  Atomics.store(i32, hdr + H_SLOTS, slots);
  Atomics.store(i32, hdr + H_SLOT_BYTES, 32);
  Atomics.store(i32, hdr + H_STATE, 0);
  Atomics.store(i32, hdr + H_DOORBELL, 0);
  Atomics.store(i32, hdr + H_GENERATION, 0);
  return { hdr, i32, slotBase: (slot) => hdr + 16 + slot * 8 };
}

async function waitSlotDone(memory, slotBase) {
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    const i32 = new Int32Array(memory.buffer);
    if (Atomics.load(i32, slotBase + S_STATE) === SLOT_DONE) {
      return Atomics.load(i32, slotBase + S_RESULT);
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('slot did not finish');
}

test('detectDiscExtension classifies container formats strictly from binary magic', () => {
  assert.equal(detectDiscExtension(new TextEncoder().encode('MComprHD')), 'chd');
  assert.equal(detectDiscExtension(new TextEncoder().encode('CISO\x00\x00\x00\x00')), 'cso');
  assert.equal(detectDiscExtension(new TextEncoder().encode('ZISO\x00\x00\x00\x00')), 'zso');
  assert.equal(detectDiscExtension(new Uint8Array([0x1f, 0x8b, 0x08, 0x00])), 'gz');
  assert.equal(detectDiscExtension(new Uint8Array([0x00, 0x00, 0x00, 0x00])), 'iso');
});

test('attachDiscBridge serves concurrent slots, >4 GiB offsets, EOF clamping, and clean close', async () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true });
  const blockPtr = 64;
  const { hdr, slotBase } = makeRequestBlock(memory, blockPtr, 4);
  const discSize = 0x1_0000_0400; // > 4 GiB
  const calls = [];
  const reader = {
    sizeBytes: discSize,
    async readInto(offset, target) {
      calls.push({ offset, length: target.byteLength });
      for (let i = 0; i < target.byteLength; i++) {
        target[i] = (offset + i) & 0xff;
      }
      return target.byteLength;
    },
  };
  let failure = null;
  const bridge = attachDiscBridge(memory, blockPtr, reader, (err) => { failure = err; });
  try {
    const i32 = new Int32Array(memory.buffer);
    assert.equal(Atomics.load(i32, hdr + H_STATE), BLOCK_READY);
    assert.equal(Atomics.load(i32, hdr + H_SIZE_LO) >>> 0, 0x0400);
    assert.equal(Atomics.load(i32, hdr + H_SIZE_HI) >>> 0, 1);

    // Slot 0: read past 4 GiB boundary clamped at EOF.
    const s0 = slotBase(0);
    const dst0 = 1024;
    Atomics.store(i32, s0 + S_DST, dst0);
    Atomics.store(i32, s0 + S_LENGTH, 128);
    Atomics.store(i32, s0 + S_OFFSET_LO, 0x03e0);
    Atomics.store(i32, s0 + S_OFFSET_HI, 1);
    Atomics.store(i32, s0 + S_GENERATION, bridge.generation);
    Atomics.store(i32, s0 + S_CANCEL, 0);
    Atomics.store(i32, s0 + S_STATE, SLOT_PENDING);

    // Slot 1: stale generation must fail cleanly without touching reader.
    const s1 = slotBase(1);
    Atomics.store(i32, s1 + S_DST, 2048);
    Atomics.store(i32, s1 + S_LENGTH, 16);
    Atomics.store(i32, s1 + S_OFFSET_LO, 0);
    Atomics.store(i32, s1 + S_OFFSET_HI, 0);
    Atomics.store(i32, s1 + S_GENERATION, bridge.generation + 99);
    Atomics.store(i32, s1 + S_CANCEL, 0);
    Atomics.store(i32, s1 + S_STATE, SLOT_PENDING);

    Atomics.add(i32, hdr + H_DOORBELL, 1);
    Atomics.notify(i32, hdr + H_DOORBELL);

    assert.equal(await waitSlotDone(memory, s0), 32);
    assert.equal(await waitSlotDone(memory, s1), E_STALE);
    const u8 = new Uint8Array(memory.buffer);
    assert.equal(u8[dst0], 0xe0);
    assert.equal(u8[dst0 + 31], 0xff);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].offset, 0x1_0000_03e0);
    assert.equal(failure, null);

    // Reset slot 0 and test cancellation of an in-flight read.
    Atomics.store(i32, s0 + S_STATE, SLOT_FREE);
  } finally {
    bridge.close();
  }
  const i32After = new Int32Array(memory.buffer);
  assert.equal(Atomics.load(i32After, hdr + H_STATE), BLOCK_STOPPED);
});

test('attachDiscBridge aborts in-flight read on slot cancel and reports IO errors', async () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true });
  const blockPtr = 64;
  const { hdr, slotBase } = makeRequestBlock(memory, blockPtr, 2);
  let aborted = false;
  const reader = {
    sizeBytes: 4096,
    readInto(offset, target, signal) {
      if (offset === 0) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        });
      }
      return Promise.reject(new Error('DISK_IO_BROKEN'));
    },
  };
  let reported = null;
  const ioEvents = [];
  const bridge = attachDiscBridge(memory, blockPtr, reader, (err) => { reported = err; }, (phase) => ioEvents.push(phase));
  try {
    const i32 = new Int32Array(memory.buffer);
    const s0 = slotBase(0);
    Atomics.store(i32, s0 + S_DST, 1024);
    Atomics.store(i32, s0 + S_LENGTH, 64);
    Atomics.store(i32, s0 + S_OFFSET_LO, 0);
    Atomics.store(i32, s0 + S_OFFSET_HI, 0);
    Atomics.store(i32, s0 + S_GENERATION, bridge.generation);
    Atomics.store(i32, s0 + S_CANCEL, 0);
    Atomics.store(i32, s0 + S_STATE, SLOT_PENDING);
    Atomics.add(i32, hdr + H_DOORBELL, 1);
    Atomics.notify(i32, hdr + H_DOORBELL);
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(i32, s0 + S_CANCEL, CANCEL_REQUESTED);
    Atomics.add(i32, hdr + H_DOORBELL, 1);
    Atomics.notify(i32, hdr + H_DOORBELL);
    assert.equal(await waitSlotDone(memory, s0), E_CANCELLED);
    assert.equal(aborted, true);
    assert.deepEqual(ioEvents, ['start', 'end'], 'C++-initiated slot cancel must not emit fatal IO error');

    const s1 = slotBase(1);
    Atomics.store(i32, s1 + S_DST, 2048);
    Atomics.store(i32, s1 + S_LENGTH, 64);
    Atomics.store(i32, s1 + S_OFFSET_LO, 64);
    Atomics.store(i32, s1 + S_OFFSET_HI, 0);
    Atomics.store(i32, s1 + S_GENERATION, bridge.generation);
    Atomics.store(i32, s1 + S_CANCEL, 0);
    Atomics.store(i32, s1 + S_STATE, SLOT_PENDING);
    Atomics.add(i32, hdr + H_DOORBELL, 1);
    Atomics.notify(i32, hdr + H_DOORBELL);
    assert.equal(await waitSlotDone(memory, s1), E_IO);
    assert.equal(reported?.message, 'DISK_IO_BROKEN');
  } finally {
    bridge.close();
  }
});

test('attachDiscBridge reports IO activity lifecycle and completes aborted reads with E_CANCELLED', async () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true });
  const blockPtr = 64;
  const { hdr, slotBase } = makeRequestBlock(memory, blockPtr, 2);
  const events = [];
  let releaseRead = null;
  const reader = {
    sizeBytes: 4096,
    readInto(offset, target, signal) {
      if (offset === 0) {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
          releaseRead = () => { target.fill(0x12); resolve(target.byteLength); };
        });
      }
      return Promise.reject(Object.assign(Error('CONTENT_IO_ABORTED'), { code: 'ABORTED' }));
    },
  };
  let reported = null;
  const bridge = attachDiscBridge(memory, blockPtr, reader, (err) => { reported = err; }, (phase) => events.push(phase));
  try {
    const i32 = new Int32Array(memory.buffer);
    const s0 = slotBase(0);
    Atomics.store(i32, s0 + S_DST, 1024);
    Atomics.store(i32, s0 + S_LENGTH, 64);
    Atomics.store(i32, s0 + S_OFFSET_LO, 0);
    Atomics.store(i32, s0 + S_OFFSET_HI, 0);
    Atomics.store(i32, s0 + S_GENERATION, bridge.generation);
    Atomics.store(i32, s0 + S_CANCEL, 0);
    Atomics.store(i32, s0 + S_STATE, SLOT_PENDING);
    Atomics.add(i32, hdr + H_DOORBELL, 1);
    Atomics.notify(i32, hdr + H_DOORBELL);
    for (let i = 0; i < 50 && !releaseRead; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.equal(bridge.isIoActive(), true);
    releaseRead();
    assert.equal(await waitSlotDone(memory, s0), 64);
    assert.equal(bridge.isIoActive(), false);
    assert.deepEqual(events, ['start', 'end']);

    const s1 = slotBase(1);
    Atomics.store(i32, s1 + S_DST, 2048);
    Atomics.store(i32, s1 + S_LENGTH, 64);
    Atomics.store(i32, s1 + S_OFFSET_LO, 64);
    Atomics.store(i32, s1 + S_OFFSET_HI, 0);
    Atomics.store(i32, s1 + S_GENERATION, bridge.generation);
    Atomics.store(i32, s1 + S_CANCEL, 0);
    Atomics.store(i32, s1 + S_STATE, SLOT_PENDING);
    Atomics.add(i32, hdr + H_DOORBELL, 1);
    Atomics.notify(i32, hdr + H_DOORBELL);
    assert.equal(await waitSlotDone(memory, s1), E_CANCELLED);
    assert.equal(reported?.message, 'CONTENT_IO_ABORTED');
    assert.deepEqual(events, ['start', 'end', 'start', 'error', 'end']);
  } finally {
    bridge.close();
  }
});
