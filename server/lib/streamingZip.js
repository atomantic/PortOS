/** Stream a STORE-mode ZIP64 archive with bounded memory and incremental CRCs. */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const U32_MAX = 0xffffffff;
const VERSION = 45;
const FLAGS = 0x0808; // UTF-8, followed by a data descriptor.
const DOS_DATE = 0x21; // 1980-01-01, independent of the host filesystem.

// A ZIP64 extra stores the fields that were set to 0xffffffff in the
// corresponding header, in size, compressed size, then offset order.
function zip64Extra(...values) {
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(1);
  extra.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, index) => extra.writeBigUInt64LE(value, 4 + index * 8));
  return extra;
}

function localHeader(name, size) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(FLAGS, 6);
  header.writeUInt16LE(DOS_DATE, 12);
  header.writeUInt32LE(U32_MAX, 18);
  header.writeUInt32LE(U32_MAX, 22);
  header.writeUInt16LE(name.length, 26);
  const extra = zip64Extra(size, size);
  header.writeUInt16LE(extra.length, 28);
  return Buffer.concat([header, name, extra]);
}

function dataDescriptor(crc, size) {
  const record = Buffer.alloc(24);
  record.writeUInt32LE(0x08074b50);
  record.writeUInt32LE(crc, 4);
  record.writeBigUInt64LE(size, 8);
  record.writeBigUInt64LE(size, 16);
  return record;
}

function centralHeader(name, size, crc, offset) {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(VERSION, 6);
  header.writeUInt16LE(FLAGS, 8);
  header.writeUInt16LE(DOS_DATE, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(U32_MAX, 20);
  header.writeUInt32LE(U32_MAX, 24);
  header.writeUInt16LE(name.length, 28);
  const extra = zip64Extra(size, size, offset);
  header.writeUInt16LE(extra.length, 30);
  header.writeUInt32LE(U32_MAX, 42);
  return Buffer.concat([header, name, extra]);
}

function endRecords(count, start, size) {
  const records = Buffer.alloc(56 + 20 + 22);
  records.writeUInt32LE(0x06064b50);
  records.writeBigUInt64LE(44n, 4);
  records.writeUInt16LE(VERSION, 12);
  records.writeUInt16LE(VERSION, 14);
  records.writeBigUInt64LE(count, 24);
  records.writeBigUInt64LE(count, 32);
  records.writeBigUInt64LE(size, 40);
  records.writeBigUInt64LE(start, 48);
  records.writeUInt32LE(0x07064b50, 56);
  records.writeBigUInt64LE(start + size, 64);
  records.writeUInt32LE(1, 72); // One disk.
  records.writeUInt32LE(0x06054b50, 76);
  records.fill(0xff, 84, 96); // Use ZIP64 counts, size and offset.
  return records;
}

/** Consume an iterable of { name, path } files or { name, data } small payloads. */
export async function* streamStoredZip(entries, { signal } = {}) {
  const central = [];
  const names = new Set();
  let offset = 0n;
  for await (const entry of entries) {
    signal?.throwIfAborted();
    const name = Buffer.from(entry.name, 'utf8');
    if (name.length > 0xffff || !entry.name.split('/').every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..') || names.has(entry.name)) {
      throw new Error('Invalid or duplicate ZIP member name');
    }
    names.add(entry.name);
    const data = entry.path ? null : Buffer.from(entry.data);
    const size = data ? BigInt(data.length) : (await stat(entry.path, { bigint: true })).size;
    const header = localHeader(name, size);
    yield header;
    const chunks = data ? [data] : createReadStream(entry.path, { signal });
    let crc = 0;
    let written = 0n;
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      written += BigInt(chunk.length);
      if (written > size) throw new Error('ZIP member grew while being read');
      crc = crc32(chunk, crc);
      yield chunk;
    }
    if (written !== size) throw new Error('ZIP member ended before its declared size');
    const descriptor = dataDescriptor(crc, size);
    yield descriptor;
    central.push(centralHeader(name, size, crc, offset));
    offset += BigInt(header.length + descriptor.length) + size;
  }
  let centralSize = 0n;
  for (const header of central) {
    signal?.throwIfAborted();
    yield header;
    centralSize += BigInt(header.length);
  }
  yield endRecords(BigInt(central.length), offset, centralSize);
}
