/**
 * Minimal pure-JS ZIP and NumPy (.npy / .npz) reader using only node:zlib.
 *
 * Reads only the requested entries via the ZIP Central Directory so large
 * unused arrays (such as MHR's 383 MB corrective_blendshapes.npy) are never
 * decompressed or loaded into memory.
 */

import { open } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

/**
 * Parse the ZIP Central Directory from a file on disk without loading the
 * entire archive into memory.
 */
export async function listZipEntries(filePath) {
  const fh = await open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 22) throw new Error(`Invalid ZIP file (too small): ${filePath}`);

    const tailLen = Math.min(size, 65557);
    const tail = Buffer.allocUnsafe(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error(`ZIP End of Central Directory not found: ${filePath}`);

    const entryCount = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);

    const cdBuf = Buffer.allocUnsafe(cdSize);
    await fh.read(cdBuf, 0, cdSize, cdOffset);

    const entries = new Map();
    let offset = 0;
    for (let i = 0; i < entryCount; i++) {
      if (offset + 46 > cdSize || cdBuf.readUInt32LE(offset) !== CD_SIG) {
        throw new Error(`Corrupt ZIP central directory in ${filePath}`);
      }
      const compression = cdBuf.readUInt16LE(offset + 10);
      const compressedSize = cdBuf.readUInt32LE(offset + 20);
      const uncompressedSize = cdBuf.readUInt32LE(offset + 24);
      const nameLen = cdBuf.readUInt16LE(offset + 28);
      const extraLen = cdBuf.readUInt16LE(offset + 30);
      const commentLen = cdBuf.readUInt16LE(offset + 32);
      const localHeaderOffset = cdBuf.readUInt32LE(offset + 42);
      const name = cdBuf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
      entries.set(name, {
        name,
        compression,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      offset += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/**
 * Read a single named entry from a ZIP file on disk as a Buffer.
 */
export async function readZipEntry(filePath, entryName, cachedEntries = null) {
  const entries = cachedEntries || (await listZipEntries(filePath));
  const entry = entries.get(entryName);
  if (!entry) throw new Error(`ZIP entry "${entryName}" not found in ${filePath}`);

  const fh = await open(filePath, 'r');
  try {
    const lfh = Buffer.allocUnsafe(30);
    await fh.read(lfh, 0, 30, entry.localHeaderOffset);
    if (lfh.readUInt32LE(0) !== LFH_SIG) {
      throw new Error(`Corrupt ZIP local header for "${entryName}" in ${filePath}`);
    }
    const nameLen = lfh.readUInt16LE(26);
    const extraLen = lfh.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;

    const raw = Buffer.allocUnsafe(entry.compressedSize);
    await fh.read(raw, 0, entry.compressedSize, dataOffset);

    if (entry.compression === 0) return raw;
    if (entry.compression === 8) return inflateRawSync(raw);
    throw new Error(`Unsupported ZIP compression method ${entry.compression} for "${entryName}"`);
  } finally {
    await fh.close();
  }
}

/**
 * Parse a NumPy .npy binary buffer into { dtype, shape, data }.
 * Supports little-endian float32, int32, int64 (converted to Int32Array),
 * uint8, bool, and fixed-width UTF-32 string arrays (<U*).
 */
export function parseNpy(buf) {
  if (
    buf.length < 10 ||
    buf[0] !== 0x93 ||
    buf[1] !== 0x4e ||
    buf[2] !== 0x55 ||
    buf[3] !== 0x4d ||
    buf[4] !== 0x50 ||
    buf[5] !== 0x59
  ) {
    throw new Error('Invalid NPY magic header');
  }
  const major = buf[6];
  let headerLen;
  let dataStart;
  if (major === 1) {
    headerLen = buf.readUInt16LE(8);
    dataStart = 10 + headerLen;
  } else if (major === 2 || major === 3) {
    headerLen = buf.readUInt32LE(8);
    dataStart = 12 + headerLen;
  } else {
    throw new Error(`Unsupported NPY format version ${major}`);
  }

  const headerText = buf.subarray(dataStart - headerLen, dataStart).toString('latin1');
  const descrMatch = headerText.match(/'descr'\s*:\s*'([^']+)'/);
  const shapeMatch = headerText.match(/'shape'\s*:\s*\(([^)]*)\)/);
  const fortranMatch = headerText.match(/'fortran_order'\s*:\s*(True|False)/);

  if (!descrMatch || !shapeMatch) {
    throw new Error(`Malformed NPY header: ${headerText}`);
  }
  if (fortranMatch && fortranMatch[1] === 'True') {
    throw new Error('Fortran-order NPY arrays are not supported');
  }

  const dtype = descrMatch[1];
  const shape = shapeMatch[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number.parseInt(s, 10));
  const count = shape.reduce((acc, n) => acc * n, 1);

  const slice = buf.subarray(dataStart);
  // Copy into aligned ArrayBuffer when byteOffset is not 8-byte aligned
  const aligned = (bytesPerElem) => {
    const byteLen = count * bytesPerElem;
    if (slice.byteOffset % bytesPerElem === 0) {
      return { buffer: slice.buffer, offset: slice.byteOffset };
    }
    const copy = new Uint8Array(byteLen);
    copy.set(slice.subarray(0, byteLen));
    return { buffer: copy.buffer, offset: 0 };
  };

  if (dtype === '<f4') {
    const { buffer, offset } = aligned(4);
    return { dtype, shape, data: new Float32Array(buffer, offset, count) };
  }
  if (dtype === '<i4') {
    const { buffer, offset } = aligned(4);
    return { dtype, shape, data: new Int32Array(buffer, offset, count) };
  }
  if (dtype === '<i2') {
    const { buffer, offset } = aligned(2);
    return { dtype, shape, data: new Int16Array(buffer, offset, count) };
  }
  if (dtype === '<u2') {
    const { buffer, offset } = aligned(2);
    return { dtype, shape, data: new Uint16Array(buffer, offset, count) };
  }
  if (dtype === '<u4') {
    const { buffer, offset } = aligned(4);
    return { dtype, shape, data: new Uint32Array(buffer, offset, count) };
  }
  if (dtype === '|u1' || dtype === '|b1') {
    return { dtype, shape, data: new Uint8Array(slice.buffer, slice.byteOffset, count) };
  }
  if (dtype === '<i8') {
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = slice.readInt32LE(i * 8);
    }
    return { dtype, shape, data: out };
  }
  if (dtype.startsWith('<U')) {
    const charsPerItem = Number.parseInt(dtype.slice(2), 10);
    const bytesPerItem = charsPerItem * 4;
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      const base = i * bytesPerItem;
      let str = '';
      for (let c = 0; c < charsPerItem; c++) {
        const code = slice.readUInt32LE(base + c * 4);
        if (code === 0) break;
        str += String.fromCodePoint(code);
      }
      out[i] = str;
    }
    return { dtype, shape, data: out };
  }

  throw new Error(`Unsupported NPY dtype: ${dtype}`);
}

/**
 * Load a specific subset of named arrays from a .npz file on disk.
 * Keys may omit the ".npy" suffix.
 */
export async function readNpzArrays(npzPath, arrayNames) {
  const entries = await listZipEntries(npzPath);
  const result = Object.create(null);
  for (const name of arrayNames) {
    const entryName = name.endsWith('.npy') ? name : `${name}.npy`;
    const key = name.endsWith('.npy') ? name.slice(0, -4) : name;
    const raw = await readZipEntry(npzPath, entryName, entries);
    result[key] = parseNpy(raw);
  }
  return result;
}
