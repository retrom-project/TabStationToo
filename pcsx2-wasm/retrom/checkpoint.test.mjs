// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_CARD_BYTES,
  calculateMemoryCardEcc,
  createBlankMemoryCard,
  decodeCheckpoint,
  encodeCheckpoint,
} from './checkpoint.mjs';

const digest = 'a'.repeat(64);
const otherDigest = 'b'.repeat(64);

test('encodeCheckpoint / decodeCheckpoint round-trip state and memory cards', () => {
  const state = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const mc1 = createBlankMemoryCard();
  mc1[0] = 0x53;
  mc1[1] = 0x6f;
  const encoded = encodeCheckpoint(new Map([
    ['state.p2s', state],
    ['mc/slot1.ps2', mc1],
  ]), digest);

  const decoded = decodeCheckpoint(encoded, digest);
  assert.deepEqual(decoded.get('state.p2s'), state);
  assert.equal(decoded.get('mc/slot1.ps2')?.byteLength, MEMORY_CARD_BYTES);
  assert.equal(decoded.get('mc/slot1.ps2')?.[0], 0x53);
});

test('decodeCheckpoint rejects wrong digest, path traversal, corrupt magic, and missing state', () => {
  const state = new Uint8Array([9, 8, 7]);
  const encoded = encodeCheckpoint(new Map([['state.p2s', state]]), digest);

  assert.throws(() => decodeCheckpoint(encoded, otherDigest), /PCSX2_CHECKPOINT_INVALID/);
  const badMagic = encoded.slice();
  badMagic[0] ^= 0xff;
  assert.throws(() => decodeCheckpoint(badMagic, digest), /PCSX2_CHECKPOINT_INVALID/);
  assert.throws(() => decodeCheckpoint(encoded.subarray(0, encoded.length - 1), digest), /PCSX2_CHECKPOINT_INVALID/);
  assert.throws(() => encodeCheckpoint(new Map([['../evil', state]]), digest), /PCSX2_CHECKPOINT_INVALID/);
  assert.throws(() => encodeCheckpoint(new Map([['mc/slot1.ps2', new Uint8Array(10)]]), digest), /PCSX2_CHECKPOINT_INVALID/);
  assert.throws(() => encodeCheckpoint(new Map([['mc/slot1.ps2', createBlankMemoryCard()]]), digest), /PCSX2_CHECKPOINT_INVALID/);
});

test('createBlankMemoryCard builds a formatted 8 MiB PS2 MCFS image with valid ECC', () => {
  const mc = createBlankMemoryCard();
  assert.equal(mc.byteLength, MEMORY_CARD_BYTES);

  // Superblock magic, version, geometry, and flags (page 0)
  const magic = new TextDecoder('ascii').decode(mc.subarray(0, 28));
  assert.equal(magic, 'Sony PS2 Memory Card Format ');
  const version = new TextDecoder('ascii').decode(mc.subarray(0x1c, 0x23));
  assert.equal(version, '1.2.0.0');
  const sbView = new DataView(mc.buffer, 0, 512);
  assert.equal(sbView.getUint16(0x28, true), 512);
  assert.equal(sbView.getUint16(0x2a, true), 2);
  assert.equal(sbView.getUint16(0x2c, true), 16);
  assert.equal(sbView.getUint32(0x30, true), 8192);
  assert.equal(sbView.getUint32(0x34, true), 41);
  assert.equal(sbView.getUint32(0x38, true), 8135);
  assert.equal(sbView.getUint32(0x3c, true), 0);
  assert.equal(sbView.getUint32(0x40, true), 1023);
  assert.equal(sbView.getUint32(0x44, true), 1022);
  assert.equal(sbView.getUint32(0x50, true), 8);
  assert.equal(sbView.getUint32(0x54, true), 0xffffffff);
  assert.equal(sbView.getUint8(0x150), 2);
  assert.equal(sbView.getUint8(0x151), 0x2b);

  // Verify Hamming ECC on all-0x00 / all-0xFF chunks and populated MCFS pages
  assert.deepEqual(calculateMemoryCardEcc(new Uint8Array(128).fill(0x00)), [0x77, 0x7f, 0x7f]);
  assert.deepEqual(calculateMemoryCardEcc(new Uint8Array(128).fill(0xff)), [0x77, 0x7f, 0x7f]);
  const singleBit = new Uint8Array(128);
  singleBit[0] = 0x01;
  assert.deepEqual(calculateMemoryCardEcc(singleBit), [0x70, 0x00, 0x7f]);

  for (const page of [0, 16, 17, 18, 81, 82, 83]) {
    const base = page * 528;
    for (let c = 0; c < 4; c++) {
      const ecc = calculateMemoryCardEcc(mc.subarray(base + c * 128, base + (c + 1) * 128));
      assert.deepEqual([...mc.subarray(base + 512 + c * 3, base + 512 + (c + 1) * 3)], ecc);
    }
    assert.deepEqual([...mc.subarray(base + 524, base + 528)], [0xff, 0xff, 0xff, 0xff]);
  }

  // Indirect FAT (cluster 8 = page 16) points to FAT clusters 9..40
  const ifcView = new DataView(mc.buffer, 16 * 528, 512);
  assert.equal(ifcView.getUint32(0, true), 9);
  assert.equal(ifcView.getUint32(31 * 4, true), 40);
  assert.equal(ifcView.getUint32(32 * 4, true), 0xffffffff);

  // FAT (cluster 9 = page 18): root dir EOF, free data clusters, reserved tail
  const fat0View = new DataView(mc.buffer, 18 * 528, 512);
  assert.equal(fat0View.getUint32(0, true), 0xffffffff);
  assert.equal(fat0View.getUint32(4, true), 0x7fffffff);
  const fatLastView = new DataView(mc.buffer, 81 * 528, 512);
  assert.equal(fatLastView.getUint32((8134 % 128) * 4, true), 0x7fffffff);
  assert.equal(fatLastView.getUint32((8135 % 128) * 4, true), 0xffffffff);

  // Root directory (cluster 41 = pages 82..83): "." and ".."
  const dotView = new DataView(mc.buffer, 82 * 528, 512);
  assert.equal(dotView.getUint32(0x00, true), 0x8427);
  assert.equal(dotView.getUint32(0x04, true), 2);
  assert.equal(mc[82 * 528 + 0x40], 0x2e);
  const dotdotView = new DataView(mc.buffer, 83 * 528, 512);
  assert.equal(dotdotView.getUint32(0x00, true), 0xa426);
  assert.equal(mc[83 * 528 + 0x40], 0x2e);
  assert.equal(mc[83 * 528 + 0x41], 0x2e);

  // Unwritten pages (e.g. backup blocks) remain erased 0xFF
  assert.equal(mc[84 * 528], 0xff);
  assert.equal(mc[16383 * 528 + 527], 0xff);
});
