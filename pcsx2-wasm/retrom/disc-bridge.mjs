// SPDX-License-Identifier: GPL-3.0-or-later

export const contentAbi = 'content-io-v1';
export const contractSha256 = 'e1f59c8e5e6c1175444a09c0e8c8c4095a3be6d6c3d836a1c594e4f67f026e21';

// WebDisc::RequestBlock layout (pcsx2/CDVD/Emscripten/WebDisc.h, version 1).
export const BLOCK_MAGIC = 0x4b534454; // 'TDSK'
export const BLOCK_VERSION = 1;
const HEADER_WORDS = 16;
const MIN_SLOT_WORDS = 8;
const MAX_SLOTS = 16;

export const H_MAGIC = 0;
export const H_VERSION = 1;
export const H_SLOTS = 2;
export const H_SLOT_BYTES = 3;
export const H_STATE = 4;
export const H_DOORBELL = 5;
export const H_GENERATION = 6;
export const H_SIZE_LO = 7;
export const H_SIZE_HI = 8;
export const H_MAX_REQUEST = 9;
export const H_ERROR = 10;

export const BLOCK_DETACHED = 0;
export const BLOCK_NO_DISC = 1;
export const BLOCK_READY = 2;
export const BLOCK_STOPPED = 3;

export const S_STATE = 0;
export const S_RESULT = 1;
export const S_DST = 2;
export const S_LENGTH = 3;
export const S_OFFSET_LO = 4;
export const S_OFFSET_HI = 5;
export const S_GENERATION = 6;
export const S_CANCEL = 7;

export const SLOT_FREE = 0;
export const SLOT_CLAIMED = 1;
export const SLOT_PENDING = 2;
export const SLOT_BUSY = 3;
export const SLOT_DONE = 4;

export const CANCEL_REQUESTED = 1;
export const CANCEL_DEADLINE = 2;

export const E_IO = -1;
export const E_INVALID = -2;
export const E_NO_DISC = -3;
export const E_STALE = -4;
export const E_CANCELLED = -5;
export const E_NETWORK = -6;
export const E_TIMEOUT = -7;

const MAX_REQUEST = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const FALLBACK_POLL_MS = 2;

/** Identify PCSX2's disc container format strictly from the first 8 header bytes. */
export function detectDiscExtension(header) {
  if (!(header instanceof Uint8Array)) {
    throw Error('PCSX2_DISC_HEADER_INVALID');
  }
  if (header.byteLength >= 8 &&
      header[0] === 0x4d && header[1] === 0x43 && header[2] === 0x6f && header[3] === 0x6d &&
      header[4] === 0x70 && header[5] === 0x72 && header[6] === 0x48 && header[7] === 0x44) {
    return 'chd';
  }
  if (header.byteLength >= 4 &&
      header[0] === 0x43 && header[1] === 0x49 && header[2] === 0x53 && header[3] === 0x4f) {
    return 'cso';
  }
  if (header.byteLength >= 4 &&
      header[0] === 0x5a && header[1] === 0x49 && header[2] === 0x53 && header[3] === 0x4f) {
    return 'zso';
  }
  if (header.byteLength >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
    return 'gz';
  }
  return 'iso';
}

/**
 * Bridge PCSX2's shared-memory WebDisc::RequestBlock directly to a Retrom ContentReaderV1.
 * No separate network layer, cache, or read timeout is introduced here: Content I/O owns
 * Range windowing, persistent caching, network outage waits, and abort semantics.
 */
export function attachDiscBridge(memory, blockPtr, reader, reportFailure, options = {}) {
  if (!memory || !(memory.buffer instanceof SharedArrayBuffer)) {
    throw Error('PCSX2_SHARED_MEMORY_REQUIRED');
  }
  if (!Number.isInteger(blockPtr) || blockPtr <= 0 || (blockPtr & 3) !== 0) {
    throw Error('PCSX2_DISC_BLOCK_INVALID');
  }
  if (!reader || typeof reader.readInto !== 'function' || !Number.isSafeInteger(reader.sizeBytes) || reader.sizeBytes < 1) {
    throw Error('CONTENT_IO_ABI_MISMATCH');
  }
  const onIo = typeof options === 'function' ? options : options?.onIo;

  let heap = null;
  let u8 = null;
  let i32 = null;
  const refreshViews = () => {
    const buffer = memory.buffer;
    if (buffer !== heap) {
      heap = buffer;
      u8 = new Uint8Array(buffer);
      i32 = new Int32Array(buffer);
    }
  };

  refreshViews();
  const hdr = blockPtr >>> 2;
  if (blockPtr + HEADER_WORDS * 4 > u8.byteLength) {
    throw Error('PCSX2_DISC_BLOCK_INVALID');
  }
  if (Atomics.load(i32, hdr + H_MAGIC) !== BLOCK_MAGIC || Atomics.load(i32, hdr + H_VERSION) !== BLOCK_VERSION) {
    throw Error('PCSX2_DISC_BLOCK_INVALID');
  }
  const slotCount = Atomics.load(i32, hdr + H_SLOTS);
  const slotBytes = Atomics.load(i32, hdr + H_SLOT_BYTES);
  const slotWords = slotBytes >>> 2;
  if (slotCount < 1 || slotCount > MAX_SLOTS || slotWords < MIN_SLOT_WORDS || (slotBytes & 3) !== 0 ||
      blockPtr + (HEADER_WORDS + slotCount * slotWords) * 4 > u8.byteLength) {
    throw Error('PCSX2_DISC_BLOCK_INVALID');
  }

  const slotBase = (slot) => hdr + HEADER_WORDS + slot * slotWords;
  const sizeBytes = reader.sizeBytes;
  const generation = ((Atomics.load(i32, hdr + H_GENERATION) >>> 0) + 1) >>> 0 || 1;

  // Publish disc metadata atomically using WebDisc::Query's generation bracketing protocol.
  Atomics.store(i32, hdr + H_STATE, BLOCK_NO_DISC);
  Atomics.store(i32, hdr + H_GENERATION, generation);
  Atomics.store(i32, hdr + H_SIZE_LO, sizeBytes >>> 0);
  Atomics.store(i32, hdr + H_SIZE_HI, Math.floor(sizeBytes / 0x100000000) >>> 0);
  Atomics.store(i32, hdr + H_MAX_REQUEST, MAX_REQUEST);
  Atomics.store(i32, hdr + H_ERROR, 0);
  Atomics.store(i32, hdr + H_GENERATION, generation);
  Atomics.store(i32, hdr + H_STATE, BLOCK_READY);

  let closed = false;
  let failed = false;
  let fallbackTimer = 0;
  let activeReads = 0;
  const inflight = new Array(slotCount).fill(null);

  const isAbortedError = (error) =>
    error?.code === 'ABORTED' || error?.message === 'CONTENT_IO_ABORTED';

  const reportFatal = (error) => {
    if (closed || failed) {
      return;
    }
    failed = true;
    reportFailure?.(error instanceof Error ? error : Error('PCSX2_DISC_READ_FAILED'));
  };

  const finishSlot = (request, result) => {
    if (request.done) {
      return;
    }
    request.done = true;
    if (inflight[request.slot] === request) {
      inflight[request.slot] = null;
    }
    refreshViews();
    if (result < 0 && result !== E_CANCELLED && result !== E_STALE && result !== E_NO_DISC) {
      Atomics.store(i32, hdr + H_ERROR, result);
    }
    const base = slotBase(request.slot);
    Atomics.store(i32, base + S_RESULT, result);
    Atomics.store(i32, base + S_STATE, SLOT_DONE);
    Atomics.notify(i32, base + S_STATE);
  };

  const checkCancels = () => {
    refreshViews();
    for (let slot = 0; slot < slotCount; slot++) {
      const request = inflight[slot];
      if (!request || request.done) {
        continue;
      }
      const reason = Atomics.load(i32, slotBase(slot) + S_CANCEL);
      if (reason === 0) {
        continue;
      }
      request.cancelled = true;
      request.controller.abort(Error('CONTENT_IO_ABORTED'));
      finishSlot(request, reason === CANCEL_DEADLINE ? E_TIMEOUT : E_CANCELLED);
    }
  };

  const serveSlot = (slot) => {
    refreshViews();
    const base = slotBase(slot);
    const dst = Atomics.load(i32, base + S_DST) >>> 0;
    const requestedLength = Atomics.load(i32, base + S_LENGTH) >>> 0;
    const offsetLo = Atomics.load(i32, base + S_OFFSET_LO) >>> 0;
    const offsetHi = Atomics.load(i32, base + S_OFFSET_HI) >>> 0;
    const offset = offsetLo + offsetHi * 0x100000000;
    const reqGeneration = Atomics.load(i32, base + S_GENERATION) >>> 0;
    const controller = new AbortController();
    const request = { slot, dst, offset, controller, done: false, cancelled: false };
    inflight[slot] = request;

    const cancelled = Atomics.load(i32, base + S_CANCEL);
    if (cancelled !== 0) {
      finishSlot(request, cancelled === CANCEL_DEADLINE ? E_TIMEOUT : E_CANCELLED);
      return;
    }
    if (closed) {
      finishSlot(request, E_CANCELLED);
      return;
    }
    if (reqGeneration !== generation) {
      finishSlot(request, E_STALE);
      return;
    }
    if (requestedLength > MAX_REQUEST || dst === 0 || dst + requestedLength > u8.byteLength ||
        !Number.isSafeInteger(offset) || offset < 0) {
      finishSlot(request, E_INVALID);
      return;
    }
    const clampedLength = Math.min(requestedLength, Math.max(0, sizeBytes - offset));
    if (clampedLength === 0) {
      finishSlot(request, 0);
      return;
    }

    void (async () => {
      activeReads += 1;
      if (activeReads === 1) {
        onIo?.('start');
      }
      try {
        let copied = 0;
        while (copied < clampedLength) {
          if (closed || request.done || request.cancelled || controller.signal.aborted) {
            if (closed && !request.cancelled) {
              onIo?.('error', Error('CONTENT_IO_ABORTED'));
            }
            finishSlot(request, E_CANCELLED);
            return;
          }
          const chunkLen = Math.min(READ_CHUNK_BYTES, clampedLength - copied);
          const scratch = new Uint8Array(chunkLen);
          const got = await cancellable(reader.readInto(offset + copied, scratch, controller.signal), controller.signal);
          if (closed || request.done || request.cancelled || controller.signal.aborted) {
            if (closed && !request.cancelled) {
              onIo?.('error', Error('CONTENT_IO_ABORTED'));
            }
            finishSlot(request, E_CANCELLED);
            return;
          }
          if (got !== chunkLen) {
            const err = Error('CONTENT_IO_LENGTH_MISMATCH');
            onIo?.('error', err);
            finishSlot(request, E_IO);
            reportFatal(err);
            return;
          }
          refreshViews();
          if (dst > u8.byteLength || clampedLength > u8.byteLength - dst) {
            finishSlot(request, E_INVALID);
            return;
          }
          u8.set(scratch, dst + copied);
          copied += chunkLen;
        }
        finishSlot(request, clampedLength);
      } catch (error) {
        if (closed || request.done || request.cancelled || controller.signal.aborted) {
          if (closed && !request.cancelled) {
            onIo?.('error', error);
          }
          finishSlot(request, E_CANCELLED);
          return;
        }
        onIo?.('error', error);
        finishSlot(request, isAbortedError(error) ? E_CANCELLED : E_IO);
        reportFatal(error);
      } finally {
        activeReads = Math.max(0, activeReads - 1);
        if (activeReads === 0) {
          onIo?.('end');
        }
      }
    })();
  };

  const scan = () => {
    if (closed) {
      return;
    }
    checkCancels();
    for (let slot = 0; slot < slotCount; slot++) {
      const base = slotBase(slot);
      if (Atomics.load(i32, base + S_STATE) !== SLOT_PENDING) {
        continue;
      }
      if (Atomics.compareExchange(i32, base + S_STATE, SLOT_PENDING, SLOT_BUSY) !== SLOT_PENDING) {
        continue;
      }
      serveSlot(slot);
    }
  };

  const pumpAsync = async () => {
    while (!closed) {
      refreshViews();
      const seen = Atomics.load(i32, hdr + H_DOORBELL);
      scan();
      if (closed) {
        break;
      }
      refreshViews();
      const wait = Atomics.waitAsync(i32, hdr + H_DOORBELL, seen);
      if (wait.async) {
        await wait.value;
      }
    }
  };

  if (typeof Atomics.waitAsync === 'function') {
    void pumpAsync();
  } else {
    fallbackTimer = setInterval(scan, FALLBACK_POLL_MS);
  }

  return {
    generation,
    sizeBytes,
    isIoActive() {
      return activeReads > 0;
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = 0;
      }
      refreshViews();
      Atomics.store(i32, hdr + H_STATE, BLOCK_STOPPED);
      Atomics.add(i32, hdr + H_DOORBELL, 1);
      Atomics.notify(i32, hdr + H_DOORBELL);
      for (let slot = 0; slot < slotCount; slot++) {
        const request = inflight[slot];
        if (request && !request.done) {
          request.cancelled = true;
          request.controller.abort(Error('CONTENT_IO_ABORTED'));
          finishSlot(request, E_CANCELLED);
          continue;
        }
        const base = slotBase(slot);
        if (Atomics.compareExchange(i32, base + S_STATE, SLOT_PENDING, SLOT_BUSY) === SLOT_PENDING) {
          Atomics.store(i32, base + S_RESULT, E_CANCELLED);
          Atomics.store(i32, base + S_STATE, SLOT_DONE);
          Atomics.notify(i32, base + S_STATE);
        }
      }
    },
  };
}

function cancellable(promise, signal) {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
