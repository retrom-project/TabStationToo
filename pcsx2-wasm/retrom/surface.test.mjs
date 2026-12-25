// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_DISPLAY_ASPECT_RATIO,
  collectBiosCompanionFiles,
  computeSurfaceSize,
} from './pcsx2-retrom.mjs';

test('computeSurfaceSize fits 4:3 cleanly across aspect ratios and recovers after shrinking', () => {
  assert.equal(DEFAULT_DISPLAY_ASPECT_RATIO, 4 / 3);

  // 16:9 desktop -> portrait -> 4:3 -> restored 16:9
  assert.deepEqual(computeSurfaceSize(1280, 720, 1), { width: 960, height: 720, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(400, 720, 1), { width: 400, height: 300, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(640, 480, 1), { width: 640, height: 480, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(1280, 720, 1), { width: 960, height: 720, dpr: 1 });

  // HiDPI scaling capped at 1920x1440 while keeping 4:3
  assert.deepEqual(computeSurfaceSize(1280, 720, 2), { width: 1920, height: 1440, dpr: 2 });
  assert.deepEqual(computeSurfaceSize(2560, 1440, 2), { width: 1920, height: 1440, dpr: 2 });
  assert.deepEqual(computeSurfaceSize(400, 720, 2), { width: 800, height: 600, dpr: 2 });

  // Small viewports preserve 4:3 minimum floor (320x240) instead of distorting one axis
  assert.deepEqual(computeSurfaceSize(200, 500, 1), { width: 320, height: 240, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(500, 180, 1), { width: 320, height: 240, dpr: 1 });

  // Non-4:3 aspect ratios stay proportionally clamped within [320..1920] x [240..1440] without distortion
  assert.deepEqual(computeSurfaceSize(1280, 720, 2, 16 / 9), { width: 1920, height: 1080, dpr: 2 });
  assert.deepEqual(computeSurfaceSize(100, 100, 1, 16 / 9), { width: 427, height: 240, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(1280, 720, 2, 3 / 2), { width: 1920, height: 1280, dpr: 2 });
  assert.deepEqual(computeSurfaceSize(100, 100, 1, 1), { width: 320, height: 320, dpr: 1 });

  // Invalid or zero dimensions fall back safely to 640x480 @ dpr=1
  assert.deepEqual(computeSurfaceSize(0, 0, Number.NaN), { width: 640, height: 480, dpr: 1 });
  assert.deepEqual(computeSurfaceSize(-100, 480, 0), { width: 640, height: 480, dpr: 1 });
});

test('pcsx2-retrom observes host container and DPR changes without observing canvas', () => {
  const src = readFileSync(new URL('./pcsx2-retrom.mjs', import.meta.url), 'utf8');
  assert.match(src, /resizeObserver\.observe\(options\.target\)/);
  assert.doesNotMatch(src, /resizeObserver\.observe\(canvas\)/);
  assert.match(src, /win\.addEventListener\('resize',\s*onWindowResize\)/);
  assert.match(src, /win\.removeEventListener\('resize',\s*onWindowResize\)/);
  assert.match(src, /win\.matchMedia\(`\(resolution:/);
  assert.match(src, /dprMediaQuery\.removeEventListener\?\.\('change',\s*onDprChange\)/);
});

test('collectBiosCompanionFiles maps optional rom1/rom2/nvm/mec payloads to /bios/bios.<ext>', () => {
  assert.deepEqual(collectBiosCompanionFiles({ name: 'bios.bin', bytes: new Uint8Array(16) }), []);

  const rom1 = new Uint8Array([1, 2, 3]);
  const rom2 = new Uint8Array([4, 5, 6, 7]);
  const nvm = new Uint8Array(1024);
  const mec = new Uint8Array([0x03, 0x06, 0x02, 0x00]);
  const files = collectBiosCompanionFiles({ rom1, rom2, nvm, mec });
  assert.deepEqual(files.map((f) => f.path), [
    '/bios/bios.rom1',
    '/bios/bios.rom2',
    '/bios/bios.nvm',
    '/bios/bios.mec',
  ]);
  assert.equal(files[0].bytes, rom1);
  assert.equal(files[1].bytes, rom2);
  assert.equal(files[2].bytes, nvm);
  assert.equal(files[3].bytes, mec);

  assert.throws(() => collectBiosCompanionFiles({ rom2: new Uint8Array(0) }), /PCSX2_BIOS_INVALID/);
  assert.throws(() => collectBiosCompanionFiles({ rom2: new Uint8Array(4 * 1024 * 1024 + 1) }), /PCSX2_BIOS_INVALID/);
  assert.throws(() => collectBiosCompanionFiles({ rom1: [1, 2, 3] }), /PCSX2_BIOS_INVALID/);
});
