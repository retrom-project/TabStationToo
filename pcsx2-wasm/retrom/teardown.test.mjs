// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCK_MAGIC,
  BLOCK_STOPPED,
  BLOCK_VERSION,
  E_CANCELLED,
  H_DOORBELL,
  H_GENERATION,
  H_MAGIC,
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
  SLOT_PENDING,
  contentAbi,
  contractSha256,
} from './disc-bridge.mjs';
import { createRetromPcsx2 } from './pcsx2-retrom.mjs';

function createClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const realPerfNow = performance.now.bind(performance);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const setTimer = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  };
  const clearTimer = (id) => {
    timers.delete(id);
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };
  const advance = async (ms) => {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      now = Math.max(now, entry.at);
      entry.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };
  const install = () => {
    performance.now = () => now;
    globalThis.setTimeout = setTimer;
    globalThis.clearTimeout = clearTimer;
  };
  const restore = () => {
    performance.now = realPerfNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  };
  return { now: () => now, setTimeout: setTimer, clearTimeout: clearTimer, advance, flushMicrotasks, install, restore };
}

function createPcsx2Fixture({ clock, readIntoImpl, initialVmState = 2, stopChangesState = false, autoPause = true, deliverFirstFrame = true } = {}) {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true });
  const blockPtr = 64;
  const i32 = new Int32Array(memory.buffer);
  const hdr = blockPtr >>> 2;
  Atomics.store(i32, hdr + H_MAGIC, BLOCK_MAGIC);
  Atomics.store(i32, hdr + H_VERSION, BLOCK_VERSION);
  Atomics.store(i32, hdr + H_SLOTS, 2);
  Atomics.store(i32, hdr + H_SLOT_BYTES, 32);
  Atomics.store(i32, hdr + H_STATE, 0);
  Atomics.store(i32, hdr + H_DOORBELL, 0);
  Atomics.store(i32, hdr + H_GENERATION, 0);
  const slotBase = (slot) => hdr + 16 + slot * 8;

  let vmState = initialVmState;
  let vmPaused = 0;
  let stopCalls = 0;
  let terminateCalls = 0;
  const pauseRequests = [];
  const failures = [];
  let framePort = null;
  let moduleRef = null;

  const canvas = {
    id: '',
    width: 0,
    height: 0,
    tabIndex: 0,
    style: { cssText: '', setProperty() {} },
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    remove() {},
    getContext() {
      return { drawImage() {}, putImageData() {} };
    },
  };

  const win = {
    crossOriginIsolated: true,
    innerWidth: 640,
    innerHeight: 480,
    devicePixelRatio: 1,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval() { return 0; },
    clearInterval() {},
    requestAnimationFrame() { return 0; },
    cancelAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
    navigator: { getGamepads() { return []; } },
  };
  const doc = {
    defaultView: win,
    visibilityState: 'visible',
    head: {
      append(script) {
        queueMicrotask(() => {
          const mod = win.Module;
          moduleRef = mod;
          mod.wasmMemory = memory;
          mod.HEAPU8 = new Uint8Array(memory.buffer);
          mod.FS = {
            mkdirTree() {},
            writeFile() {},
            unlink() {},
            readdir() { return []; },
            readFile() { return new Uint8Array(16); },
          };
          mod.PThread = {
            terminateAllThreads() { terminateCalls += 1; },
          };
          mod._pcsx2web_disc_block = () => blockPtr;
          mod._pcsx2web_frame = () => 0;
          mod._pcsx2web_memcard_status = () => 0;
          mod._pcsx2web_audio_start = () => {};
          mod._pcsx2web_surface_size = () => {};
          mod._pcsx2web_vsync_count = () => 1;
          mod._pcsx2web_pad = () => 0;
          mod._pcsx2web_state = () => vmState;
          mod._pcsx2web_stop = () => {
            stopCalls += 1;
            if (stopChangesState) {
              vmState = 3;
            }
          };
          mod._pcsx2web_is_paused = () => vmPaused;
          mod._pcsx2web_set_paused = (want) => {
            pauseRequests.push(want);
            if (autoPause) {
              vmPaused = want;
            }
            return 0;
          };
          mod._pcsx2web_state_result = () => 0;
          mod.ccall = (name) => {
            if (name === 'pcsx2web_boot_disc' && deliverFirstFrame) {
              framePort?.onmessage?.({
                data: { type: 'frame', bitmap: { width: 640, height: 480, close() {} } },
              });
            }
            return 0;
          };
          const port = { onmessage: null, close() {} };
          framePort = port;
          mod.tstFramePort(port);
          mod.onRuntimeInitialized();
        });
      },
    },
    createElement(tag) {
      if (tag === 'script') {
        return { addEventListener() {}, remove() {} };
      }
      return canvas;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  win.document = doc;
  const target = {
    ownerDocument: doc,
    append() {},
    getBoundingClientRect() { return { width: 640, height: 480 }; },
  };

  let headerRead = false;
  const reader = {
    abi: contentAbi,
    sizeBytes: 4096,
    async readInto(offset, out, signal) {
      if (!headerRead) {
        headerRead = true;
        out.fill(0);
        return out.byteLength;
      }
      if (readIntoImpl) {
        return readIntoImpl(offset, out, signal);
      }
      out.fill(0x22);
      return out.byteLength;
    },
  };

  const options = {
    disc: { sha256: 'd'.repeat(64), sizeBytes: 4096 },
    bios: { name: 'bios.bin', bytes: new Uint8Array(512 * 1024) },
    content: { abi: contentAbi, contractSha256, disc: reader },
    assets: {
      'pcsx2-wasm.js': 'blob:https://example.invalid/pcsx2.js',
      'pcsx2-wasm.wasm': 'blob:https://example.invalid/pcsx2.wasm',
      'pcsx2-wasm.data': 'blob:https://example.invalid/pcsx2.data',
    },
    target,
    onFailure: (err) => failures.push(err),
  };

  const triggerSlotRead = (slot = 0, offset = 0, length = 64) => {
    const view = new Int32Array(memory.buffer);
    const generation = Atomics.load(view, hdr + H_GENERATION) >>> 0;
    const base = slotBase(slot);
    Atomics.store(view, base + S_DST, 1024);
    Atomics.store(view, base + S_LENGTH, length);
    Atomics.store(view, base + S_OFFSET_LO, offset >>> 0);
    Atomics.store(view, base + S_OFFSET_HI, 0);
    Atomics.store(view, base + S_GENERATION, generation);
    Atomics.store(view, base + S_CANCEL, 0);
    Atomics.store(view, base + S_STATE, SLOT_PENDING);
    Atomics.add(view, hdr + H_DOORBELL, 1);
    Atomics.notify(view, hdr + H_DOORBELL);
    return base;
  };

  return {
    options,
    memory,
    hdr,
    failures,
    pauseRequests,
    triggerSlotRead,
    getStopCalls: () => stopCalls,
    getTerminateCalls: () => terminateCalls,
    getModule: () => moduleRef,
    setVmPaused: (v) => { vmPaused = v; },
    setVmState: (v) => { vmState = v; },
    deliverFrame: () => {
      framePort?.onmessage?.({
        data: { type: 'frame', bitmap: { width: 640, height: 480, close() {} } },
      });
    },
  };
}

test('stop during active disc IO wakes WebDisc slot immediately and bounds teardown at 500ms', async () => {
  const clock = createClock();
  clock.install();
  try {
    let activeSignal = null;
    const fx = createPcsx2Fixture({
      clock,
      stopChangesState: false,
      readIntoImpl: (_offset, _out, signal) => {
        activeSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
        });
      },
    });
    const handle = await createRetromPcsx2(fx.options);
    const slotBase = fx.triggerSlotRead(0, 0, 64);
    for (let i = 0; i < 20 && !activeSignal; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(activeSignal);

    let done1 = false;
    let done2 = false;
    const p1 = handle.stop().then(() => { done1 = true; });
    const p2 = handle.stop().then(() => { done2 = true; });
    await clock.flushMicrotasks();

    const view = new Int32Array(fx.memory.buffer);
    assert.equal(activeSignal.aborted, true, 'stop must abort active disc read immediately');
    assert.equal(Atomics.load(view, fx.hdr + H_STATE), BLOCK_STOPPED);
    assert.equal(Atomics.load(view, slotBase + S_STATE), SLOT_DONE);
    assert.equal(Atomics.load(view, slotBase + S_RESULT), E_CANCELLED);

    await clock.advance(499);
    assert.equal(done1, false);
    assert.equal(done2, false);
    assert.equal(fx.getTerminateCalls(), 0);

    await clock.advance(1);
    await Promise.all([p1, p2]);
    assert.equal(done1, true);
    assert.equal(done2, true);
    assert.equal(fx.getTerminateCalls(), 1);
  } finally {
    clock.restore();
  }
});

test('stop on idle wedged VM bounds teardown at 1500ms, while crashed VM skips _pcsx2web_stop immediately', async () => {
  const clock = createClock();
  clock.install();
  try {
    // Idle wedged VM waits up to 1500ms before terminateAllThreads.
    const idleFx = createPcsx2Fixture({ clock, stopChangesState: false });
    const idleHandle = await createRetromPcsx2(idleFx.options);
    let idleDone = false;
    const idleStopping = idleHandle.stop().then(() => { idleDone = true; });
    await clock.flushMicrotasks();
    await clock.advance(500);
    assert.equal(idleDone, false, 'idle stop allows 1500ms clean teardown window');
    assert.equal(idleFx.getTerminateCalls(), 0);
    await clock.advance(1000);
    await idleStopping;
    assert.equal(idleDone, true);
    assert.equal(idleFx.getStopCalls(), 1);
    assert.equal(idleFx.getTerminateCalls(), 1);

    // Crashed VM (after disc IO error or onAbort) skips _pcsx2web_stop and terminates immediately.
    const crashFx = createPcsx2Fixture({
      clock,
      stopChangesState: false,
      readIntoImpl: () => Promise.reject(Error('CONTENT_IO_ABORTED')),
    });
    const crashHandle = await createRetromPcsx2(crashFx.options);
    crashFx.triggerSlotRead(0, 0, 64);
    for (let i = 0; i < 20 && crashFx.failures.length === 0; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(crashFx.failures.length, 1);
    let crashDone = false;
    const crashStopping = crashHandle.stop().then(() => { crashDone = true; });
    await clock.flushMicrotasks();
    await crashStopping;
    assert.equal(crashDone, true, 'crashed VM stop must not wait for _pcsx2web_state');
    assert.equal(crashFx.getStopCalls(), 0, 'crashed VM stop must skip unsafe _pcsx2web_stop');
    assert.equal(crashFx.getTerminateCalls(), 1);
  } finally {
    clock.restore();
  }
});

test('pause during active disc IO yields cleanly and resume still queues unpause behind queued pause', async () => {
  const clock = createClock();
  clock.install();
  try {
    let finishRead = null;
    const fx = createPcsx2Fixture({
      clock,
      autoPause: false,
      readIntoImpl: (_offset, out) => new Promise((resolve) => {
        finishRead = () => {
          out.fill(0x33);
          resolve(out.byteLength);
        };
      }),
    });
    const handle = await createRetromPcsx2(fx.options);
    fx.triggerSlotRead(0, 0, 64);
    for (let i = 0; i < 20 && !finishRead; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(finishRead);

    let pauseDone = false;
    const pausing = handle.pause().then(() => { pauseDone = true; });
    await clock.advance(250);
    await pausing;
    assert.equal(pauseDone, true, 'pause must yield within 250ms while disc IO blocks CPU thread');
    assert.deepEqual(fx.pauseRequests, [1]);

    // Resume before CPU thread processes pause must still queue _pcsx2web_set_paused(0) instead of early-returning.
    finishRead();
    for (let i = 0; i < 10; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    await handle.resume();
    assert.deepEqual(fx.pauseRequests, [1, 0]);

    fx.setVmState(3);
    await handle.stop();
  } finally {
    clock.restore();
  }
});

test('boot deadline slides during Slow 3G disc IO and startup signal abort tears down promptly', async () => {
  const clock = createClock();
  clock.install();
  try {
    let finishRead = null;
    const fx = createPcsx2Fixture({
      clock,
      deliverFirstFrame: false,
      readIntoImpl: (_offset, out) => new Promise((resolve) => {
        finishRead = () => {
          out.fill(0x44);
          resolve(out.byteLength);
        };
      }),
    });
    const booting = createRetromPcsx2(fx.options);
    for (let i = 0; i < 20 && !fx.getModule(); i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    await clock.advance(100);
    fx.triggerSlotRead(0, 0, 64);
    for (let i = 0; i < 20 && !finishRead; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    // Advance well past the 180s boot deadline while disc IO is active: must not time out.
    await clock.advance(200000);
    finishRead();
    for (let i = 0; i < 10; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    fx.deliverFrame();
    await clock.advance(40);
    const handle = await booting;
    fx.setVmState(3);
    await handle.stop();

    // Startup abort during active disc IO rejects immediately and terminates pthreads.
    let abortReadSignal = null;
    const abortFx = createPcsx2Fixture({
      clock,
      deliverFirstFrame: false,
      stopChangesState: false,
      readIntoImpl: (_offset, _out, signal) => {
        abortReadSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? Error('CONTENT_IO_ABORTED')), { once: true });
        });
      },
    });
    const controller = new AbortController();
    const abortBoot = createRetromPcsx2({ ...abortFx.options, signal: controller.signal });
    for (let i = 0; i < 20 && !abortFx.getModule(); i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    await clock.advance(100);
    abortFx.triggerSlotRead(0, 0, 64);
    for (let i = 0; i < 20 && !abortReadSignal; i += 1) {
      await clock.flushMicrotasks();
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(abortReadSignal);
    controller.abort();
    await clock.flushMicrotasks();
    await clock.advance(500);
    await assert.rejects(abortBoot, /PCSX2_RUNTIME_EXITED/);
    assert.equal(abortReadSignal.aborted, true);
    assert.equal(abortFx.getTerminateCalls(), 1);
  } finally {
    clock.restore();
  }
});
