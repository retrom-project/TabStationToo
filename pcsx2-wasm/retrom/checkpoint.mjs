// SPDX-License-Identifier: GPL-3.0-or-later

export const MAX_CHECKPOINT_BYTES = 256 * 1024 * 1024;
export const MEMORY_CARD_BYTES = 8650752; // 8 MiB of 512-byte pages + 16-byte ECC per page

const MAGIC = new TextEncoder().encode('PCSX2ST1');
const ALLOWED_PATHS = new Set(['state.p2s', 'mc/slot1.ps2', 'mc/slot2.ps2']);

export function createBlankMemoryCard() {
  return new Uint8Array(MEMORY_CARD_BYTES).fill(0xff);
}

export function encodeCheckpoint(files, digest) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  const entries = [...files].sort(([a], [b]) => a.localeCompare(b));
  for (const [path, bytes] of entries) {
    if (!isAllowedPath(path) || !isUint8Array(bytes)) {
      throw Error('PCSX2_CHECKPOINT_INVALID');
    }
  }
  const header = new TextEncoder().encode(JSON.stringify({
    digest,
    files: entries.map(([path, bytes]) => ({ path, size: bytes.byteLength })),
  }));
  const payloadBytes = entries.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0);
  const total = 12 + header.byteLength + payloadBytes;
  if (header.byteLength > 1024 * 1024 || total > MAX_CHECKPOINT_BYTES) {
    throw Error('PCSX2_CHECKPOINT_TOO_LARGE');
  }
  const output = new Uint8Array(total);
  output.set(MAGIC, 0);
  new DataView(output.buffer).setUint32(8, header.byteLength, true);
  output.set(header, 12);
  let offset = 12 + header.byteLength;
  for (const [, bytes] of entries) {
    output.set(bytes, offset);
    offset += bytes.byteLength;
  }
  decodeCheckpoint(output, digest);
  return output;
}

export function decodeCheckpoint(bytes, digest) {
  if (!isUint8Array(bytes) || bytes.byteLength < 13 || bytes.byteLength > MAX_CHECKPOINT_BYTES ||
      MAGIC.some((value, i) => bytes[i] !== value)) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  const headerSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  if (headerSize < 1 || headerSize > 1024 * 1024 || 12 + headerSize > bytes.byteLength) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  let header;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(12, 12 + headerSize)));
  } catch {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  if (!header || typeof header !== 'object' || header.digest !== digest ||
      !Array.isArray(header.files) || header.files.length > 16) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  const files = new Map();
  let offset = 12 + headerSize;
  for (const entry of header.files) {
    if (!entry || typeof entry !== 'object' || !isAllowedPath(entry.path) || files.has(entry.path) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || offset + entry.size > bytes.byteLength) {
      throw Error('PCSX2_CHECKPOINT_INVALID');
    }
    if (entry.path.startsWith('mc/') && entry.size !== MEMORY_CARD_BYTES) {
      throw Error('PCSX2_CHECKPOINT_INVALID');
    }
    files.set(entry.path, bytes.slice(offset, offset + entry.size));
    offset += entry.size;
  }
  if (offset !== bytes.byteLength || !files.get('state.p2s')?.byteLength) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  return files;
}

export function captureCheckpointFiles(fs, statePath) {
  const files = new Map();
  const stateBytes = fs.readFile(statePath);
  if (!stateBytes?.byteLength) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  files.set('state.p2s', stateBytes);
  for (const slot of ['slot1.ps2', 'slot2.ps2']) {
    const path = `/memcards/${slot}`;
    if (fs.analyzePath(path).exists) {
      const card = fs.readFile(path);
      if (card.byteLength === MEMORY_CARD_BYTES) {
        files.set(`mc/${slot}`, card);
      }
    }
  }
  return files;
}

export function restoreCheckpointFiles(fs, files, statePath) {
  fs.mkdirTree('/states');
  fs.mkdirTree('/memcards');
  const stateBytes = files.get('state.p2s');
  if (!stateBytes?.byteLength) {
    throw Error('PCSX2_CHECKPOINT_INVALID');
  }
  fs.writeFile(statePath, stateBytes);
  const restoredCards = [];
  for (const [slotIndex, slotName] of ['slot1.ps2', 'slot2.ps2'].entries()) {
    const card = files.get(`mc/${slotName}`);
    if (card) {
      fs.writeFile(`/memcards/${slotName}`, card);
      restoredCards[slotIndex] = slotName;
    }
  }
  return restoredCards;
}

function isAllowedPath(path) {
  return typeof path === 'string' && ALLOWED_PATHS.has(path);
}

function isUint8Array(value) {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}
