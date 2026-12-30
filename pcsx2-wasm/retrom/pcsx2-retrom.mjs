// SPDX-License-Identifier: GPL-3.0-or-later

import { attachDiscBridge, contentAbi, contractSha256, detectDiscExtension } from './disc-bridge.mjs';
import {
  MAX_CHECKPOINT_BYTES,
  captureCheckpointFiles,
  createBlankMemoryCard,
  decodeCheckpoint,
  encodeCheckpoint,
  restoreCheckpointFiles,
} from './checkpoint.mjs';
import { bindInput } from './input.mjs';
import { createWarmupCache } from './warmup-cache.mjs';

export const RETROM_PCSX2_ABI = 'pcsx2-host-v1';
export { contentAbi, contractSha256 };
export const RETROM_PCSX2_CHECKPOINT_MAX_BYTES = MAX_CHECKPOINT_BYTES;

const WEB_STATE_RUNNING = 2;
const WEB_STATE_STOPPED = 3;
const WEB_STATE_FAILED = 4;

const FD_SEQ = 0;
const FD_WIDTH = 1;
const FD_HEIGHT = 2;
const FD_PIXELS = 3;
const FD_WORDS = 5;
const MAX_FRAME_DIM = 8192;
const MEMCARD_STATUS_BUSY = 1;
const MIN_SURFACE_WIDTH = 320;
const MIN_SURFACE_HEIGHT = 240;
const MAX_SURFACE_WIDTH = 1920;
const MAX_SURFACE_HEIGHT = 1440;
const BOOT_FIRST_FRAME_TIMEOUT_MS = 180000;
const STATE_OP_TIMEOUT_MS = 60000;
const PAUSE_TIMEOUT_MS = 15000;
const PAUSE_ACTIVE_IO_YIELD_MS = 250;
const STOP_TIMEOUT_ACTIVE_IO_MS = 500;
const STOP_TIMEOUT_IDLE_MS = 1500;
const AUDIO_CLOSE_TIMEOUT_MS = 250;
export const DEFAULT_DISPLAY_ASPECT_RATIO = 4 / 3;

const BIOS_COMPANION_SPECS = [
  { key: 'rom1', fileName: 'bios.rom1', maxBytes: 4 * 1024 * 1024 },
  { key: 'rom2', fileName: 'bios.rom2', maxBytes: 4 * 1024 * 1024 },
  { key: 'nvm', fileName: 'bios.nvm', maxBytes: 16 * 1024 },
  { key: 'mec', fileName: 'bios.mec', maxBytes: 1024 },
];

function isUint8Array(value) {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}

export function collectBiosCompanionFiles(bios) {
  const files = [];
  if (!bios) {
    return files;
  }
  for (const spec of BIOS_COMPANION_SPECS) {
    const value = bios[spec.key];
    if (value === undefined || value === null) {
      continue;
    }
    if (!isUint8Array(value) || value.byteLength < 1 || value.byteLength > spec.maxBytes) {
      throw Error('PCSX2_BIOS_INVALID');
    }
    files.push({ path: `/bios/${spec.fileName}`, bytes: value });
  }
  return files;
}

export function computeSurfaceSize(viewportWidth, viewportHeight, dpr = 1, aspectRatio = DEFAULT_DISPLAY_ASPECT_RATIO) {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.max(1, Math.min(2, dpr)) : 1;
  const safeAspect = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : DEFAULT_DISPLAY_ASPECT_RATIO;
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 640;
  const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 480;
  const fittedHeight = (vw / vh) >= safeAspect ? vh : vw / safeAspect;
  const maxHeight = Math.min(MAX_SURFACE_HEIGHT, MAX_SURFACE_WIDTH / safeAspect);
  const minHeight = Math.min(maxHeight, Math.max(MIN_SURFACE_HEIGHT, MIN_SURFACE_WIDTH / safeAspect));
  const clampedHeight = Math.max(minHeight, Math.min(maxHeight, fittedHeight * safeDpr));
  const height = Math.max(1, Math.min(MAX_SURFACE_HEIGHT, Math.round(clampedHeight)));
  const width = Math.max(1, Math.min(MAX_SURFACE_WIDTH, Math.round(clampedHeight * safeAspect)));
  return { width, height, dpr: safeDpr };
}

export async function createRetromPcsx2(options) {
  if (!options || options.content?.abi !== contentAbi || options.content.contractSha256 !== contractSha256 ||
      options.content.disc?.abi !== contentAbi || options.content.disc.sizeBytes !== options.disc?.sizeBytes ||
      Object.keys(options.disc ?? {}).sort().join(',') !== 'sha256,sizeBytes' ||
      !/^[a-f0-9]{64}$/u.test(options.disc.sha256)) {
    throw Error('CONTENT_IO_ABI_MISMATCH');
  }
  const biosBytes = options.bios?.bytes;
  if (!isUint8Array(biosBytes) || biosBytes.byteLength < 256 * 1024 || biosBytes.byteLength > 16 * 1024 * 1024) {
    throw Error('PCSX2_BIOS_INVALID');
  }
  const companionBiosFiles = collectBiosCompanionFiles(options.bios);

  const jsUrl = assetURL(options.assets, 'pcsx2-wasm.js');
  const wasmUrl = assetURL(options.assets, 'pcsx2-wasm.wasm');
  const dataUrl = assetURL(options.assets, 'pcsx2-wasm.data');

  const win = options.target.ownerDocument.defaultView;
  if (!win || !win.crossOriginIsolated || typeof SharedArrayBuffer !== 'function') {
    throw Error('PCSX2_THREADS_UNAVAILABLE');
  }

  const canvas = options.target.ownerDocument.createElement('canvas');
  canvas.id = 'pcsx2OutputCanvas';
  canvas.setAttribute('aria-label', 'PCSX2 PlayStation 2 game');
  canvas.width = 640;
  canvas.height = 480;
  canvas.tabIndex = 0;
  canvas.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;outline:none;background:#000;';
  const ctx2d = canvas.getContext('2d', { alpha: false });
  if (!ctx2d) {
    throw Error('PCSX2_CANVAS_UNAVAILABLE');
  }
  options.target.append(canvas);

  let stopped = false;
  let stopPromise = null;
  let failure = null;
  let module = null;
  let scriptEl = null;
  let discBridge = null;
  let warmupCache = null;
  let input = null;
  let framePort = null;
  let resizeObserver = null;
  let onWindowResize = null;
  let dprMediaQuery = null;
  let onDprChange = null;
  let rafId = 0;
  let frameDescPtr = 0;
  let last2dSeq = 0;
  let imageData = null;
  let presentedFrames = 0;
  let audioCtx = null;
  let gainNode = null;
  let audioNode = null;
  let volume = 1;
  let paused = false;
  let checkpointInFlight = false;
  let memcardStatusPtr = 0;
  let memcardReqSeq = 0;
  let ioActive = false;
  let ioEpoch = 0;
  let ioAborted = false;
  let crashed = false;
  let pauseQueuedUnconfirmed = false;
  const reader = options.content.disc;

  const onContentIo = (phase) => {
    if (phase === 'start') {
      ioActive = true;
      ioEpoch += 1;
    } else if (phase === 'error') {
      ioAborted = true;
      if (!stopped) {
        crashed = true;
      }
    } else {
      ioActive = false;
      ioEpoch += 1;
    }
  };

  const reportFailure = (error) => {
    if (stopped || failure) {
      return;
    }
    failure = error instanceof Error ? error : Error('PCSX2_RUNTIME_FAILED');
    options.onFailure?.(failure);
  };

  const getMemoryBuffer = () => module?.wasmMemory?.buffer ?? module?.HEAPU8?.buffer ?? null;

  const unlockAudio = () => {
    if (stopped || paused || !audioCtx || audioCtx.state === 'closed') {
      return;
    }
    if (audioCtx.state !== 'running') {
      void audioCtx.resume().catch(() => {});
    }
  };

  const onStartupAbort = () => {
    void stop();
  };

  const stopInternal = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    options.signal?.removeEventListener('abort', onStartupAbort);
    input?.stop();
    input = null;
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (onWindowResize) {
      win.removeEventListener('resize', onWindowResize);
      onWindowResize = null;
    }
    if (dprMediaQuery && onDprChange) {
      dprMediaQuery.removeEventListener?.('change', onDprChange);
      dprMediaQuery = null;
      onDprChange = null;
    }
    if (framePort) {
      framePort.onmessage = null;
      framePort.close();
      framePort = null;
    }
    const wasIoActive = ioActive || Boolean(discBridge?.isIoActive?.());
    const skipNativeStop = crashed;
    const stopTimeoutMs = (wasIoActive || ioAborted) ? STOP_TIMEOUT_ACTIVE_IO_MS : STOP_TIMEOUT_IDLE_MS;
    const stopDeadline = performance.now() + stopTimeoutMs;
    // Close discBridge first so any pthread blocked in WebDisc::Read wakes immediately with E_CANCELLED.
    discBridge?.close();
    discBridge = null;
    if (!skipNativeStop) {
      try {
        module?._pcsx2web_stop?.();
      } catch {
        crashed = true;
      }
    }
    if (warmupCache) {
      const cache = warmupCache;
      warmupCache = null;
      await cache.dispose(skipNativeStop ? 0 : (wasIoActive ? 100 : 300));
    }
    if (!skipNativeStop && !crashed && module?._pcsx2web_state) {
      while (performance.now() < stopDeadline) {
        let st;
        try {
          st = module._pcsx2web_state();
        } catch {
          break;
        }
        if (st === WEB_STATE_STOPPED || st === WEB_STATE_FAILED || st === 0) {
          break;
        }
        await sleep(10);
      }
    }
    try {
      module?.PThread?.terminateAllThreads?.();
    } catch { /* Workers may already be gone. */ }
    if (audioNode) {
      try { audioNode.disconnect(); } catch {}
      audioNode = null;
    }
    if (audioCtx) {
      await Promise.race([audioCtx.close().catch(() => {}), sleep(AUDIO_CLOSE_TIMEOUT_MS)]);
      audioCtx = null;
    }
    gainNode = null;
    if (win.Module === module) {
      try { delete win.Module; } catch { win.Module = undefined; }
    }
    scriptEl?.remove();
    scriptEl = null;
    canvas.remove();
  };

  const stop = () => {
    if (!stopPromise) {
      stopPromise = stopInternal();
    }
    return stopPromise;
  };

  const onFramePort = (port) => {
    if (stopped) {
      port.close();
      return;
    }
    framePort = port;
    port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'frame') {
        return;
      }
      const bitmap = msg.bitmap;
      if (!bitmap) {
        return;
      }
      if (stopped) {
        bitmap.close();
        return;
      }
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      ctx2d.drawImage(bitmap, 0, 0);
      bitmap.close();
      presentedFrames++;
    };
  };

  const draw2dLoop = () => {
    if (stopped) {
      return;
    }
    rafId = win.requestAnimationFrame(draw2dLoop);
    if (!frameDescPtr) {
      return;
    }
    const buf = getMemoryBuffer();
    if (!buf || frameDescPtr + FD_WORDS * 4 > buf.byteLength) {
      return;
    }
    const desc = new Uint32Array(buf, frameDescPtr, FD_WORDS);
    const seq = Atomics.load(desc, FD_SEQ);
    if (seq === 0 || seq === last2dSeq) {
      return;
    }
    const width = Atomics.load(desc, FD_WIDTH);
    const height = Atomics.load(desc, FD_HEIGHT);
    const pixelsPtr = Atomics.load(desc, FD_PIXELS);
    const byteCount = width * height * 4;
    if (!width || !height || width > MAX_FRAME_DIM || height > MAX_FRAME_DIM ||
        !pixelsPtr || pixelsPtr + byteCount > buf.byteLength) {
      last2dSeq = seq;
      return;
    }
    if (!imageData || imageData.width !== width || imageData.height !== height) {
      imageData = new win.ImageData(width, height);
    }
    imageData.data.set(new Uint8Array(buf, pixelsPtr, byteCount));
    const afterSeq = Atomics.load(desc, FD_SEQ);
    if (afterSeq - seq > 1) {
      return;
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx2d.putImageData(imageData, 0, 0);
    last2dSeq = seq;
    presentedFrames++;
  };

  const runStateOp = async (save, path) => {
    if (stopped || failure) {
      throw failure ?? Error('PCSX2_RUNTIME_EXITED');
    }
    const before = module._pcsx2web_state_result() >>> 0;
    const queued = module.ccall(save ? 'pcsx2web_save_state' : 'pcsx2web_load_state', 'number', ['string'], [path]);
    if (queued !== 0) {
      throw Error('PCSX2_STATE_OP_REJECTED');
    }
    let until = performance.now() + STATE_OP_TIMEOUT_MS;
    let seenIoEpoch = ioEpoch;
    while (performance.now() < until) {
      if (stopped || failure) {
        throw failure ?? Error('PCSX2_RUNTIME_EXITED');
      }
      const after = module._pcsx2web_state_result() >>> 0;
      if (after !== before) {
        if ((after & 1) !== 1) {
          throw Error(save ? 'PCSX2_SAVE_STATE_FAILED' : 'PCSX2_LOAD_STATE_FAILED');
        }
        return;
      }
      if (ioActive || ioEpoch !== seenIoEpoch) {
        seenIoEpoch = ioEpoch;
        until = performance.now() + STATE_OP_TIMEOUT_MS;
      }
      await sleep(15);
    }
    throw Error('PCSX2_STATE_OP_TIMEOUT');
  };

  const setMemcard = async (slot, filename) => {
    const id = ++memcardReqSeq;
    const until = performance.now() + 10000;
    while (performance.now() < until) {
      if (stopped || failure) {
        throw failure ?? Error('PCSX2_RUNTIME_EXITED');
      }
      const rc = module.ccall('pcsx2web_memcard', 'number', ['number', 'string', 'number'], [slot, filename, id]);
      if (rc === 0) {
        return;
      }
      if (rc !== 1) {
        throw Error('PCSX2_MEMCARD_REJECTED');
      }
      await sleep(10);
    }
    throw Error('PCSX2_MEMCARD_TIMEOUT');
  };

  const waitMemcardIdle = async () => {
    if (!memcardStatusPtr) {
      return;
    }
    const until = performance.now() + 5000;
    while (performance.now() < until) {
      const buf = getMemoryBuffer();
      if (!buf || memcardStatusPtr + 12 > buf.byteLength) {
        return;
      }
      const flags = Atomics.load(new Uint32Array(buf, memcardStatusPtr, 3), 0);
      if ((flags & MEMCARD_STATUS_BUSY) === 0) {
        return;
      }
      await sleep(20);
    }
  };

  const setVmPaused = async (targetPaused, { yieldOnActiveIo = false } = {}) => {
    if (stopped || failure) {
      throw failure ?? Error('PCSX2_RUNTIME_EXITED');
    }
    if (crashed || ioAborted) {
      if (targetPaused) {
        return;
      }
      throw failure ?? Error('PCSX2_CORE_ABORTED');
    }
    const want = targetPaused ? 1 : 0;
    if (module._pcsx2web_is_paused() === want && (!pauseQueuedUnconfirmed || targetPaused)) {
      pauseQueuedUnconfirmed = false;
      return;
    }
    if (module._pcsx2web_set_paused(want) !== 0) {
      throw Error('PCSX2_PAUSE_FAILED');
    }
    let until = performance.now() + PAUSE_TIMEOUT_MS;
    let seenIoEpoch = ioEpoch;
    let activeIoYieldAt = (targetPaused && yieldOnActiveIo && ioActive)
      ? performance.now() + PAUSE_ACTIVE_IO_YIELD_MS
      : null;
    while (performance.now() < until) {
      if (stopped || failure) {
        throw failure ?? Error('PCSX2_RUNTIME_EXITED');
      }
      if (crashed || ioAborted) {
        if (targetPaused) {
          return;
        }
        throw failure ?? Error('PCSX2_CORE_ABORTED');
      }
      if (module._pcsx2web_is_paused() === want) {
        pauseQueuedUnconfirmed = false;
        return;
      }
      if (targetPaused && yieldOnActiveIo) {
        if (ioActive) {
          if (activeIoYieldAt === null) {
            activeIoYieldAt = performance.now() + PAUSE_ACTIVE_IO_YIELD_MS;
          }
          if (performance.now() >= activeIoYieldAt) {
            pauseQueuedUnconfirmed = true;
            return;
          }
        } else {
          activeIoYieldAt = null;
          if (ioEpoch !== seenIoEpoch) {
            seenIoEpoch = ioEpoch;
            until = performance.now() + PAUSE_TIMEOUT_MS;
          }
        }
      } else if (ioActive || ioEpoch !== seenIoEpoch) {
        seenIoEpoch = ioEpoch;
        until = performance.now() + PAUSE_TIMEOUT_MS;
      }
      await sleep(10);
    }
    throw Error('PCSX2_PAUSE_TIMEOUT');
  };

  try {
    if (options.signal?.aborted) {
      throw Error('PCSX2_RUNTIME_EXITED');
    }
    options.signal?.addEventListener('abort', onStartupAbort, { once: true });

    const header = new Uint8Array(Math.min(8, options.disc.sizeBytes));
    await reader.readInto(0, header, options.signal);
    const extension = detectDiscExtension(header);

    const restored = options.restorePayload ? decodeCheckpoint(options.restorePayload, options.disc.sha256) : null;

    const targetOptions = options.options ?? {};
    const args = [
      '-disc-timeout', '0',
      '-set', 'EmuCore/SavestateCompressionType=0',
    ];
    if (targetOptions.renderer === 'software') {
      args.push('-gpu', '0', '-set', 'EmuCore/GS/Renderer=13');
    } else if (targetOptions.renderer === 'webgpu') {
      args.push('-set', 'EmuCore/GS/Renderer=32');
    }
    if (targetOptions.upscale === 1 || targetOptions.upscale === 2) {
      args.push('-set', `EmuCore/GS/upscale_multiplier=${targetOptions.upscale}`);
    }
    if (Number.isInteger(targetOptions.eeCycleRate) && targetOptions.eeCycleRate >= -3 && targetOptions.eeCycleRate <= 0) {
      args.push('-set', `EmuCore/Speedhacks/EECycleRate=${targetOptions.eeCycleRate}`);
    }

    module = await loadEmscriptenModule(win, {
      jsUrl,
      wasmUrl,
      dataUrl,
      args,
      onFramePort,
      onModule: (mod) => { module = mod; },
      onAbort: () => {
        crashed = true;
        reportFailure(Error('PCSX2_CORE_ABORTED'));
      },
      signal: options.signal,
      onScript: (el) => { scriptEl = el; },
    });

    if (stopped || options.signal?.aborted) {
      throw Error('PCSX2_RUNTIME_EXITED');
    }

    const discBlockPtr = module._pcsx2web_disc_block() >>> 0;
    discBridge = attachDiscBridge(module.wasmMemory, discBlockPtr, reader, reportFailure, onContentIo);
    frameDescPtr = module._pcsx2web_frame() >>> 0;
    memcardStatusPtr = module._pcsx2web_memcard_status() >>> 0;

    module.FS.mkdirTree('/bios');
    module.FS.mkdirTree('/disc');
    module.FS.mkdirTree('/memcards');
    module.FS.mkdirTree('/states');

    const biosFileName = 'bios.bin';
    module.FS.writeFile(`/bios/${biosFileName}`, biosBytes);
    for (const extra of companionBiosFiles) {
      module.FS.writeFile(extra.path, extra.bytes);
    }

    const discPath = `/disc/game.${extension}`;
    module.FS.writeFile(discPath, new Uint8Array(0));

    if (restored) {
      const cards = restoreCheckpointFiles(module.FS, restored, '/states/boot.p2s');
      if (!cards[0]) {
        module.FS.writeFile('/memcards/slot1.ps2', createBlankMemoryCard());
        cards[0] = 'slot1.ps2';
      }
      await setMemcard(0, cards[0]);
      if (cards[1]) {
        await setMemcard(1, cards[1]);
      }
      if (module.ccall('pcsx2web_set_boot_state', 'number', ['string'], ['/states/boot.p2s']) !== 0) {
        throw Error('PCSX2_RESTORE_STATE_REJECTED');
      }
    } else {
      module.FS.writeFile('/memcards/slot1.ps2', createBlankMemoryCard());
      await setMemcard(0, 'slot1.ps2');
    }

    // Start Web Audio worklet for SPU2 sound output.
    const AudioContextCtor = win.AudioContext || win.webkitAudioContext;
    if (AudioContextCtor) {
      try {
        audioCtx = new AudioContextCtor({ sampleRate: 48000, latencyHint: 'interactive' });
      } catch {
        try {
          audioCtx = new AudioContextCtor({ latencyHint: 'interactive' });
        } catch {
          audioCtx = null;
        }
      }
      if (audioCtx) {
        gainNode = audioCtx.createGain();
        gainNode.gain.value = volume;
        gainNode.connect(audioCtx.destination);
        module.pcsx2webAudioContext = audioCtx;
        module.pcsx2webAudioReady = (node) => {
          if (stopped || !node || !gainNode) {
            return;
          }
          audioNode = node;
          try {
            node.connect(gainNode);
          } catch { /* Audio graph may already be closing. */ }
        };
        module._pcsx2web_audio_start();
      }
    }

    // Feed 4:3 fitted backing size from the host container (not the canvas) to WebGPU so
    // frame-surface layout and WebGPU surface sizing never form a resize feedback loop.
    let lastSurfaceKey = '';
    const pushSurfaceSize = () => {
      if (stopped || !module?._pcsx2web_surface_size) {
        return;
      }
      const rect = options.target.getBoundingClientRect?.() ?? { width: 0, height: 0 };
      const vw = rect.width > 0 ? rect.width : (win.innerWidth || 640);
      const vh = rect.height > 0 ? rect.height : (win.innerHeight || 480);
      const { width, height, dpr } = computeSurfaceSize(vw, vh, win.devicePixelRatio || 1);
      const key = `${width}x${height}@${dpr}`;
      if (key === lastSurfaceKey) {
        return;
      }
      lastSurfaceKey = key;
      module._pcsx2web_surface_size(width, height, dpr);
    };
    pushSurfaceSize();
    if (typeof win.ResizeObserver === 'function') {
      resizeObserver = new win.ResizeObserver(() => pushSurfaceSize());
      resizeObserver.observe(options.target);
    }
    onWindowResize = () => pushSurfaceSize();
    win.addEventListener('resize', onWindowResize);
    const watchDpr = () => {
      if (stopped || typeof win.matchMedia !== 'function') {
        return;
      }
      if (dprMediaQuery && onDprChange) {
        dprMediaQuery.removeEventListener?.('change', onDprChange);
      }
      const currentDpr = win.devicePixelRatio || 1;
      const mq = win.matchMedia(`(resolution: ${currentDpr}dppx)`);
      const handler = () => {
        pushSurfaceSize();
        watchDpr();
      };
      dprMediaQuery = mq;
      onDprChange = handler;
      mq.addEventListener?.('change', handler, { once: true });
    };
    watchDpr();

    rafId = win.requestAnimationFrame(draw2dLoop);

    warmupCache = createWarmupCache({
      win,
      discSha256: options.disc.sha256,
      module,
      getMemoryBuffer,
    });
    await warmupCache.start();
    if (stopped || options.signal?.aborted) {
      throw Error('PCSX2_RUNTIME_EXITED');
    }

    const bootRc = module.ccall('pcsx2web_boot_disc', 'number', ['string', 'string', 'number'], [biosFileName, discPath, 0]);
    if (bootRc !== 0) {
      throw Error('PCSX2_BOOT_REJECTED');
    }

    let bootDeadline = performance.now() + BOOT_FIRST_FRAME_TIMEOUT_MS;
    let bootSeenIoEpoch = ioEpoch;
    while (performance.now() < bootDeadline) {
      if (stopped || options.signal?.aborted) {
        throw Error('PCSX2_RUNTIME_EXITED');
      }
      if (failure) {
        throw failure;
      }
      const st = module._pcsx2web_state();
      if (st === WEB_STATE_FAILED || st === WEB_STATE_STOPPED) {
        throw Error('PCSX2_BOOT_FAILED');
      }
      if (st === WEB_STATE_RUNNING && presentedFrames > 0) {
        break;
      }
      if (ioActive || ioEpoch !== bootSeenIoEpoch) {
        bootSeenIoEpoch = ioEpoch;
        bootDeadline = performance.now() + BOOT_FIRST_FRAME_TIMEOUT_MS;
      }
      await sleep(20);
    }
    if (presentedFrames === 0) {
      throw Error('PCSX2_BOOT_TIMEOUT');
    }

    if (restored) {
      try { module.FS.unlink('/states/boot.p2s'); } catch {}
      module.ccall('pcsx2web_set_boot_state', 'number', ['string'], ['']);
    }

    options.signal?.removeEventListener('abort', onStartupAbort);
    input = bindInput(module, canvas, win, unlockAudio);
    canvas.focus();
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    canvas,
    frameCount: () => Math.max(presentedFrames, module._pcsx2web_vsync_count() >>> 0),
    async pause() {
      const wasPaused = paused;
      input?.pause();
      paused = true;
      if (audioCtx && audioCtx.state === 'running') {
        await audioCtx.suspend().catch(() => {});
      }
      try {
        await setVmPaused(true, { yieldOnActiveIo: true });
      } catch (error) {
        paused = wasPaused;
        throw error;
      }
    },
    async resume() {
      await setVmPaused(false);
      paused = false;
      unlockAudio();
      input?.resume();
    },
    async checkpoint() {
      if (stopped || failure) {
        throw failure ?? Error('PCSX2_RUNTIME_EXITED');
      }
      if (checkpointInFlight) {
        throw Error('PCSX2_CHECKPOINT_BUSY');
      }
      checkpointInFlight = true;
      const wasPaused = paused;
      const statePath = '/states/checkpoint.p2s';
      let pausedInput = false;
      let pausedVm = false;
      let failed = false;
      try {
        input?.pause();
        pausedInput = true;
        if (!wasPaused || pauseQueuedUnconfirmed) {
          await setVmPaused(true);
          pausedVm = !wasPaused;
        }
        await waitMemcardIdle();
        await runStateOp(true, statePath);
        const files = captureCheckpointFiles(module.FS, statePath);
        return encodeCheckpoint(files, options.disc.sha256);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try { module.FS.unlink(statePath); } catch {}
        try {
          if (pausedVm && !paused && !stopped && !failure) {
            await setVmPaused(false);
          }
          if (pausedInput && !wasPaused && !paused && !stopped && !failure) {
            input?.resume();
          }
        } catch (resumeError) {
          if (!failed) {
            throw resumeError;
          }
        } finally {
          checkpointInFlight = false;
        }
      }
    },
    screenshot: () => new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob?.size ? resolve(blob) : reject(Error('PCSX2_SCREENSHOT_FAILED'))), 'image/png');
    }),
    setVolume(value) {
      if (stopped) {
        return;
      }
      volume = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1));
      if (gainNode) {
        gainNode.gain.value = volume;
      }
      if (volume > 0 && !paused) {
        unlockAudio();
      }
    },
    setVideoMode(mode) {
      if (stopped || !module?._pcsx2web_set_crisp) {
        return;
      }
      const crisp = mode === 'pixel';
      module._pcsx2web_set_crisp(crisp ? 1 : 0);
      canvas.style.setProperty('image-rendering', crisp ? 'pixelated' : 'auto', 'important');
    },
    stop,
  };
}

function loadEmscriptenModule(win, config) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, mod) => {
      if (settled) {
        return;
      }
      settled = true;
      win.clearTimeout(timer);
      config.signal?.removeEventListener('abort', onAbort);
      if (err) {
        reject(err);
      } else {
        resolve(mod);
      }
    };
    const onAbort = () => finish(Error('PCSX2_RUNTIME_EXITED'));
    const timer = win.setTimeout(() => finish(Error('PCSX2_INIT_TIMEOUT')), 60000);
    config.signal?.addEventListener('abort', onAbort, { once: true });

    const Module = {
      arguments: config.args,
      tstFramePort: config.onFramePort,
      tstGpuFallback: () => {},
      tstGpuMode: () => {},
      print: () => {},
      printErr: () => {},
      locateFile: (path) => {
        if (path.endsWith('.wasm')) return config.wasmUrl;
        if (path.endsWith('.data')) return config.dataUrl;
        if (path.endsWith('.js')) return config.jsUrl;
        return path;
      },
      onRuntimeInitialized() {
        finish(null, Module);
      },
      onAbort(what) {
        config.onAbort?.(what);
        finish(Error('PCSX2_CORE_ABORTED'));
      },
    };
    win.Module = Module;
    config.onModule?.(Module);

    const script = win.document.createElement('script');
    script.src = config.jsUrl;
    script.async = true;
    script.addEventListener('error', () => finish(Error('PCSX2_SCRIPT_LOAD_FAILED')), { once: true });
    config.onScript?.(script);
    win.document.head.append(script);
  });
}

function assetURL(assets, name) {
  const url = assets?.[name];
  if (typeof url !== 'string' || !url.startsWith('blob:')) {
    throw Error('PCSX2_ASSET_INVALID');
  }
  return url;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (typeof window !== 'undefined') {
  window.__RETROM_PCSX2_CORE_MODULE_V1__ = {
    RETROM_PCSX2_ABI,
    RETROM_PCSX2_CHECKPOINT_MAX_BYTES,
    contentAbi,
    contractSha256,
    createRetromPcsx2,
  };
}
