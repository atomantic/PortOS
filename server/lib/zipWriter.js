/**
 * Minimal ZIP writer — the counterpart to the parser in `zipStream.js`.
 *
 * Minimal ZIP writer — `createZip(entries)` builds a stored (uncompressed) archive Buffer that
 * round-trips through `parseZip`; `crc32(buf)` is the dependency-free checksum it uses.
 *
 * Writes **stored (method 0)** entries by default, with an opt-in **deflate
 * (method 8)** path (`createZip(entries, { compress: true })` / `createZipAsync`).
 * Local file headers, a central directory, and the EOCD record. Uses Node's
 * built-in `node:zlib` (`crc32` + deterministic raw-deflate) so round-trip
 * tests and manifest hashes are stable.
 *
 * Usage:
 *   const buf = createZip([
 *     { name: 'README.md', data: '# Hello' },
 *     { name: 'data/manifest.json', data: Buffer.from('{}') },
 *   ]);                                   // stored entries
 *   const small = createZip(entries, { compress: true });  // deflate where it helps
 *   // both round-trip through parseZip() in zipStream.js (it reads methods 0 and 8)
 *
 * Compression is **per-entry and only kept when it actually shrinks the entry**:
 * deflate is computed, and the stored form is used instead whenever the deflated
 * payload isn't smaller (tiny or already-compressed files like PDFs/PNGs). So a
 * compressed archive is never larger than the stored one, entry for entry.
 * Stored remains the default because it is the simplest correct format every
 * tool reads; deflate is for when bundle size matters (issue #901 open Q5).
 */

import { promisify } from 'node:util';
import { crc32 as nativeCrc32, deflateRaw, deflateRawSync } from 'node:zlib';

const deflateRawAsync = promisify(deflateRaw);
const DEFLATE_LEVEL = 6;
// Already-compressed formats never shrink under deflate; skip spending CPU on them.
const INCOMPRESSIBLE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|mp4|mov|webm|mkv|mp3|m4a|aac|ogg|opus|zip|gz|br|zst|7z|woff2)$/i;

/** CRC-32 of a Buffer, returned as an unsigned 32-bit integer. */
export function crc32(buf) {
  return nativeCrc32(buf) >>> 0;
}

// Fixed DOS date/time (1980-01-01 00:00:00) for deterministic output.
const DOS_TIME = 0;
const DOS_DATE = 0x21; // (1980-1980)<<9 | 1<<5 | 1 = 0b0000000_0001_00001

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const VERSION = 20; // 2.0 — minimum that supports the fields we write
const UTF8_FLAG = 0x0800; // language-encoding (EFS) bit: names are UTF-8

function toBuffer(data) {
  return Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf-8');
}

function prepareEntries(entries) {
  if (!Array.isArray(entries)) throw new Error('createZip: entries must be an array');
  const seen = new Set();
  const prepared = [];
  for (const entry of entries) {
    const name = entry?.name;
    if (!name || typeof name !== 'string') throw new Error('createZip: every entry needs a non-empty string name');
    const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (seen.has(normalized)) throw new Error(`createZip: duplicate entry name "${normalized}"`);
    seen.add(normalized);
    const dataBuf = toBuffer(entry.data ?? '');
    prepared.push({
      normalized,
      nameBuf: Buffer.from(normalized, 'utf-8'),
      dataBuf,
      crc: crc32(dataBuf),
      size: dataBuf.length,
    });
  }
  return prepared;
}

function assembleZip(preparedEntries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const { nameBuf, crc, size, method, payload } of preparedEntries) {
    const compSize = payload.length;

    // Local file header (30 bytes fixed + name).
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8); // 0 stored / 8 deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compSize, 18); // compressed size
    local.writeUInt32LE(size, 22); // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length

    chunks.push(local, nameBuf, payload);

    // Central directory header (46 bytes fixed + name).
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CENTRAL_SIG, 0);
    cd.writeUInt16LE(VERSION, 4); // version made by
    cd.writeUInt16LE(VERSION, 6); // version needed
    cd.writeUInt16LE(UTF8_FLAG, 8);
    cd.writeUInt16LE(method, 10); // method
    cd.writeUInt16LE(DOS_TIME, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compSize, 20);
    cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // extra length
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(offset, 42); // local header offset
    central.push(Buffer.concat([cd, nameBuf]));

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(central);
  const centralOffset = offset;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(preparedEntries.length, 8); // entries on this disk
  eocd.writeUInt16LE(preparedEntries.length, 10); // total entries
  eocd.writeUInt32LE(centralBuf.length, 12); // central dir size
  eocd.writeUInt32LE(centralOffset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...chunks, centralBuf, eocd]);
}

const shouldTryDeflate = (compress, normalized, size) => (
  compress && size > 0 && !INCOMPRESSIBLE_EXT_RE.test(normalized)
);

/**
 * Build a ZIP archive (as a single Buffer) from a list of `{ name, data }`
 * entries. `name` is the in-archive path (forward slashes); `data` is a Buffer
 * or string. Duplicate or empty names throw — a malformed bundle is worse than
 * a loud failure.
 *
 * `opts.compress` (default false) deflates each entry, keeping the deflated form
 * only when it is strictly smaller than the stored bytes; otherwise the entry is
 * stored. The CRC-32 and the uncompressed size are always of the ORIGINAL data,
 * per the ZIP spec, so a deflated entry round-trips identically through a reader.
 */
export function createZip(entries, { compress = false } = {}) {
  const prepared = prepareEntries(entries).map((entry) => {
    let method = 0;
    let payload = entry.dataBuf;
    if (shouldTryDeflate(compress, entry.normalized, entry.size)) {
      const deflated = deflateRawSync(entry.dataBuf, { level: DEFLATE_LEVEL });
      if (deflated.length < entry.size) {
        method = 8;
        payload = deflated;
      }
    }
    return { ...entry, method, payload };
  });
  return assembleZip(prepared);
}

/**
 * Async variant of `createZip` that runs deflate in libuv worker threads so
 * compressed bundle exports never block the server event loop.
 */
export async function createZipAsync(entries, { compress = false } = {}) {
  const prepared = await Promise.all(prepareEntries(entries).map(async (entry) => {
    let method = 0;
    let payload = entry.dataBuf;
    if (shouldTryDeflate(compress, entry.normalized, entry.size)) {
      const deflated = await deflateRawAsync(entry.dataBuf, { level: DEFLATE_LEVEL });
      if (deflated.length < entry.size) {
        method = 8;
        payload = deflated;
      }
    }
    return { ...entry, method, payload };
  }));
  return assembleZip(prepared);
}
