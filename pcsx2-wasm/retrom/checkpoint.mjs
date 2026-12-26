// SPDX-License-Identifier: GPL-3.0-or-later

export const MAX_CHECKPOINT_BYTES = 256 * 1024 * 1024;
export const MEMORY_CARD_BYTES = 8650752; // 8 MiB of 512-byte pages + 16-byte ECC per page

const MAGIC = new TextEncoder().encode('PCSX2ST1');
const ALLOWED_PATHS = new Set(['state.p2s', 'mc/slot1.ps2', 'mc/slot2.ps2']);

const MC_PAGE_DATA_BYTES = 512;
const MC_PAGE_RAW_BYTES = 528;
const MC_PAGES_PER_CLUSTER = 2;
const MC_PAGES_PER_BLOCK = 16;
const MC_CLUSTERS_PER_CARD = 8192;
const MC_IFC_CLUSTER = 8;
const MC_FAT_START_CLUSTER = 9;
const MC_FAT_CLUSTERS = 32;
const MC_ALLOC_OFFSET = MC_FAT_START_CLUSTER + MC_FAT_CLUSTERS; // 41
const MC_ALLOC_END = MC_CLUSTERS_PER_CARD - 16 - MC_ALLOC_OFFSET; // 8135
const MC_BACKUP_BLOCK1 = (MC_CLUSTERS_PER_CARD / 8) - 1; // 1023
const MC_BACKUP_BLOCK2 = (MC_CLUSTERS_PER_CARD / 8) - 2; // 1022
const MC_MAGIC = new TextEncoder().encode('Sony PS2 Memory Card Format ');
const MC_VERSION = new TextEncoder().encode('1.2.0.0');
const MC_ECC_COLUMN_BASIS = [0x07, 0x16, 0x25, 0x34, 0x43, 0x52, 0x61, 0x70];

const MC_PARITY_TABLE = new Uint8Array(256);
const MC_COLUMN_PARITY_TABLE = new Uint8Array(256);
for (let b = 0; b < 256; b++) {
  let parity = 0;
  let col = 0;
  for (let bit = 0; bit < 8; bit++) {
    if ((b & (1 << bit)) !== 0) {
      parity ^= 1;
      col ^= MC_ECC_COLUMN_BASIS[bit];
    }
  }
  MC_PARITY_TABLE[b] = parity;
  MC_COLUMN_PARITY_TABLE[b] = col;
}

export function calculateMemoryCardEcc(chunk) {
  let cp = 0x77;
  let lp0 = 0x7f;
  let lp1 = 0x7f;
  for (let i = 0; i < 128; i++) {
    const b = chunk[i];
    cp ^= MC_COLUMN_PARITY_TABLE[b];
    if (MC_PARITY_TABLE[b]) {
      lp0 ^= (~i) & 0x7f;
      lp1 ^= i;
    }
  }
  return [cp, lp0 & 0x7f, lp1 & 0x7f];
}

function writeFormattedPage(card, pageIndex, pageData) {
  const base = pageIndex * MC_PAGE_RAW_BYTES;
  card.set(pageData, base);
  for (let chunk = 0; chunk < 4; chunk++) {
    const [e0, e1, e2] = calculateMemoryCardEcc(pageData.subarray(chunk * 128, (chunk + 1) * 128));
    card[base + MC_PAGE_DATA_BYTES + chunk * 3] = e0;
    card[base + MC_PAGE_DATA_BYTES + chunk * 3 + 1] = e1;
    card[base + MC_PAGE_DATA_BYTES + chunk * 3 + 2] = e2;
  }
  // Unwritten spare bytes remain 0xFF (erased flash).
}

function writeMcTimestamp(view, offset) {
  view.setUint8(offset + 0, 0);    // unused
  view.setUint8(offset + 1, 0);    // second
  view.setUint8(offset + 2, 0);    // minute
  view.setUint8(offset + 3, 0);    // hour
  view.setUint8(offset + 4, 1);    // day
  view.setUint8(offset + 5, 1);    // month
  view.setUint16(offset + 6, 2000, true); // year
}

// Create a pre-formatted 8 MiB PS2 MCFS memory card image with valid superblock,
// indirect FAT, FAT, root directory ("." and ".."), and Hamming ECC bytes so games
// recognize a ready card on first boot without requiring an in-game format pass.
export function createBlankMemoryCard() {
  const card = new Uint8Array(MEMORY_CARD_BYTES).fill(0xff);

  // Page 0: Superblock
  const sb = new Uint8Array(MC_PAGE_DATA_BYTES).fill(0xff);
  const sbView = new DataView(sb.buffer);
  sb.set(MC_MAGIC, 0x00);
  sb.fill(0x00, 0x1c, 0x28);
  sb.set(MC_VERSION, 0x1c);
  sbView.setUint16(0x28, MC_PAGE_DATA_BYTES, true);
  sbView.setUint16(0x2a, MC_PAGES_PER_CLUSTER, true);
  sbView.setUint16(0x2c, MC_PAGES_PER_BLOCK, true);
  sbView.setUint16(0x2e, 0xff00, true);
  sbView.setUint32(0x30, MC_CLUSTERS_PER_CARD, true);
  sbView.setUint32(0x34, MC_ALLOC_OFFSET, true);
  sbView.setUint32(0x38, MC_ALLOC_END, true);
  sbView.setUint32(0x3c, 0, true); // rootdir_cluster
  sbView.setUint32(0x40, MC_BACKUP_BLOCK1, true);
  sbView.setUint32(0x44, MC_BACKUP_BLOCK2, true);
  sbView.setUint32(0x48, 0, true);
  sbView.setUint32(0x4c, 0, true);
  sbView.setUint32(0x50, MC_IFC_CLUSTER, true); // ifc_list[0]; [1..31] and bad_block_list remain 0xFFFFFFFF
  sbView.setUint8(0x150, 2);    // PS2 memory card
  sbView.setUint8(0x151, 0x2b); // CF_USE_ECC | 0x02 | CF_BAD_BLOCK | 0x20 (erased = 0xFF)
  writeFormattedPage(card, 0, sb);

  // Cluster 8 (pages 16..17): Indirect FAT pointing to FAT clusters 9..40
  const ifcPage0 = new Uint8Array(MC_PAGE_DATA_BYTES).fill(0xff);
  const ifcView0 = new DataView(ifcPage0.buffer);
  for (let i = 0; i < MC_FAT_CLUSTERS; i++) {
    ifcView0.setUint32(i * 4, MC_FAT_START_CLUSTER + i, true);
  }
  writeFormattedPage(card, MC_IFC_CLUSTER * MC_PAGES_PER_CLUSTER, ifcPage0);
  writeFormattedPage(card, MC_IFC_CLUSTER * MC_PAGES_PER_CLUSTER + 1, new Uint8Array(MC_PAGE_DATA_BYTES).fill(0xff));

  // Clusters 9..40 (pages 18..81): FAT table (8192 entries; 0 = rootdir EOF, 1..8134 = free, 8135..8191 = reserved)
  const fatPage = new Uint8Array(MC_PAGE_DATA_BYTES);
  const fatView = new DataView(fatPage.buffer);
  const entriesPerPage = MC_PAGE_DATA_BYTES / 4;
  for (let p = 0; p < MC_FAT_CLUSTERS * MC_PAGES_PER_CLUSTER; p++) {
    const firstEntry = p * entriesPerPage;
    for (let i = 0; i < entriesPerPage; i++) {
      const idx = firstEntry + i;
      const val = idx === 0 ? 0xffffffff : (idx < MC_ALLOC_END ? 0x7fffffff : 0xffffffff);
      fatView.setUint32(i * 4, val, true);
    }
    writeFormattedPage(card, MC_FAT_START_CLUSTER * MC_PAGES_PER_CLUSTER + p, fatPage);
  }

  // Cluster 41 (pages 82..83): Root directory ("." and "..")
  const dot = new Uint8Array(MC_PAGE_DATA_BYTES);
  const dotView = new DataView(dot.buffer);
  dotView.setUint32(0x00, 0x8427, true); // Read|Write|Execute|Directory|0x0400|Used
  dotView.setUint32(0x04, 2, true);      // 2 entries (".", "..")
  writeMcTimestamp(dotView, 0x08);
  dotView.setUint32(0x10, 0, true);      // cluster 0
  dotView.setUint32(0x14, 0, true);      // dirEntry 0
  writeMcTimestamp(dotView, 0x18);
  dot[0x40] = 0x2e;                      // "."
  writeFormattedPage(card, MC_ALLOC_OFFSET * MC_PAGES_PER_CLUSTER, dot);

  const dotdot = new Uint8Array(MC_PAGE_DATA_BYTES);
  const dotdotView = new DataView(dotdot.buffer);
  dotdotView.setUint32(0x00, 0xa426, true); // Write|Execute|Directory|0x0400|Hidden|Used
  dotdotView.setUint32(0x04, 0, true);
  writeMcTimestamp(dotdotView, 0x08);
  dotdotView.setUint32(0x10, 0, true);
  dotdotView.setUint32(0x14, 0, true);
  writeMcTimestamp(dotdotView, 0x18);
  dotdot[0x40] = 0x2e;                      // ".."
  dotdot[0x41] = 0x2e;
  writeFormattedPage(card, MC_ALLOC_OFFSET * MC_PAGES_PER_CLUSTER + 1, dotdot);

  return card;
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
