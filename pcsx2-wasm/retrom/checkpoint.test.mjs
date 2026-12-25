// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_CARD_BYTES,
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
