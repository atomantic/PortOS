/** Bounded, seekable reader for the STORE-only ZIP64 archives emitted by streamingZip.js. */
import { PRODUCTION_FILM_MAX_ZIP_ENTRIES } from './productionFilmBundleLimits.js';
import { randomUUID, createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { unsafeZipEntryName } from '../zipArchive.js';

const CHUNK = 64 * 1024;
const UINT32_MAX = 0xffffffff;
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_STORED_ZIP64' });
const num = value => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('ZIP64 offset or size is too large');
  return Number(value);
};
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

async function readAt(file, offset, length) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) throw invalid('Invalid ZIP64 range');
  const buffer = Buffer.alloc(length);
  let count = 0;
  while (count < length) {
    const result = await file.read(buffer, count, length - count, offset + count);
    if (!result.bytesRead) throw invalid('Truncated ZIP64 archive');
    count += result.bytesRead;
  }
  return buffer;
}

function zip64Extra(extra, count) {
  if (extra.length !== 4 + count * 8 || extra.readUInt16LE(0) !== 1 || extra.readUInt16LE(2) !== count * 8) throw invalid('Unsupported ZIP64 extra fields');
  return Array.from({ length: count }, (_, i) => num(extra.readBigUInt64LE(4 + i * 8)));
}

async function indexArchive(file, fileSize, limits) {
  const tailSize = Math.min(fileSize, 22 + 0xffff);
  const tail = await readAt(file, fileSize - tailSize, tailSize);
  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index--) {
    if (tail.readUInt32LE(index) === 0x06054b50 && index + 22 + tail.readUInt16LE(index + 20) === tail.length) { eocd = fileSize - tailSize + index; break; }
  }
  if (eocd < 20) throw invalid('Missing ZIP64 end record');
  const end = await readAt(file, eocd, 22);
  if (end.readUInt16LE(4) || end.readUInt16LE(6) || end.readUInt16LE(8) !== 0xffff || end.readUInt16LE(10) !== 0xffff
    || end.readUInt32LE(12) !== UINT32_MAX || end.readUInt32LE(16) !== UINT32_MAX) throw invalid('Expected a single-disk ZIP64 archive');
  const locator = await readAt(file, eocd - 20, 20);
  if (locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) throw invalid('Invalid ZIP64 locator');
  const end64Offset = num(locator.readBigUInt64LE(8));
  if (end64Offset + 56 !== eocd - 20) throw invalid('Unsupported ZIP64 end layout');
  const end64 = await readAt(file, end64Offset, 56);
  if (end64.readUInt32LE(0) !== 0x06064b50 || end64.readBigUInt64LE(4) !== 44n || end64.readUInt32LE(16) || end64.readUInt32LE(20)) throw invalid('Invalid ZIP64 end record');
  const count = num(end64.readBigUInt64LE(32));
  const centralSize = num(end64.readBigUInt64LE(40));
  const centralOffset = num(end64.readBigUInt64LE(48));
  if (end64.readBigUInt64LE(24) !== BigInt(count) || count > limits.maxEntries || centralSize > limits.maxCentralBytes
    || centralOffset + centralSize !== end64Offset) throw invalid('ZIP64 directory exceeds limits or is malformed');
  const directory = await readAt(file, centralOffset, centralSize);
  const entries = new Map();
  let cursor = 0, total = 0, previousEnd = 0;
  for (let index = 0; index < count; index++) {
    limits.signal?.throwIfAborted();
    if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== 0x02014b50) throw invalid('Malformed ZIP64 directory');
    const flags = directory.readUInt16LE(cursor + 8), method = directory.readUInt16LE(cursor + 10);
    const crc = directory.readUInt32LE(cursor + 16), nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30), commentLength = directory.readUInt16LE(cursor + 32);
    const endAt = cursor + 46 + nameLength + extraLength + commentLength;
    if (endAt > directory.length || flags !== 0x0808 || method !== 0 || commentLength !== 0
      || directory.readUInt32LE(cursor + 20) !== UINT32_MAX || directory.readUInt32LE(cursor + 24) !== UINT32_MAX
      || directory.readUInt32LE(cursor + 42) !== UINT32_MAX || directory.readUInt32LE(cursor + 38) !== 0
      || directory.readUInt16LE(cursor + 34) !== 0 || directory.readUInt16LE(cursor + 36) !== 0) throw invalid('Unsupported ZIP64 member');
    const nameBytes = directory.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = nameBytes.toString('utf8');
    if (!Buffer.from(name, 'utf8').equals(nameBytes) || unsafeZipEntryName(name) || name.endsWith('/') || entries.has(name)) throw invalid('Invalid or duplicate ZIP64 member name');
    const [size, compressed, localOffset] = zip64Extra(directory.subarray(cursor + 46 + nameLength, endAt), 3);
    if (size !== compressed || size > limits.maxEntryBytes || (total += size) > limits.maxTotalBytes || localOffset !== previousEnd) throw invalid('ZIP64 member exceeds limits or overlaps');
    const local = await readAt(file, localOffset, 30);
    if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== flags || local.readUInt16LE(8) !== method
      || local.readUInt32LE(18) !== UINT32_MAX || local.readUInt32LE(22) !== UINT32_MAX || local.readUInt16LE(26) !== nameLength) throw invalid('Inconsistent ZIP64 local header');
    const localExtraLength = local.readUInt16LE(28);
    const variable = await readAt(file, localOffset + 30, nameLength + localExtraLength);
    if (!variable.subarray(0, nameLength).equals(nameBytes)) throw invalid('ZIP64 member name mismatch');
    const [localSize, localCompressed] = zip64Extra(variable.subarray(nameLength), 2);
    if (localSize !== size || localCompressed !== size) throw invalid('ZIP64 member size mismatch');
    const dataOffset = localOffset + 30 + nameLength + localExtraLength;
    const descriptorOffset = dataOffset + size;
    if (!Number.isSafeInteger(descriptorOffset) || descriptorOffset + 24 > centralOffset) throw invalid('ZIP64 member exceeds data region');
    const descriptor = await readAt(file, descriptorOffset, 24);
    if (descriptor.readUInt32LE(0) !== 0x08074b50 || descriptor.readUInt32LE(4) !== crc
      || descriptor.readBigUInt64LE(8) !== BigInt(size) || descriptor.readBigUInt64LE(16) !== BigInt(size)) throw invalid('Invalid ZIP64 data descriptor');
    previousEnd = descriptorOffset + 24;
    entries.set(name, { name, size, crc, dataOffset });
    cursor = endAt;
  }
  if (cursor !== directory.length || previousEnd !== centralOffset) throw invalid('Unexpected ZIP64 data');
  return entries;
}

/** Call `readSmall` for a bounded manifest and `extract` into a private staging directory. */
export async function withSeekableStoredZip64(path, callback, options = {}) {
  const { signal, ...bounds } = options;
  const limits = { maxEntries: 4096, maxCentralBytes: 16 * 1024 * 1024, maxEntryBytes: 50 * 1024 ** 3,
    maxTotalBytes: 100 * 1024 ** 3, maxArchiveBytes: 101 * 1024 ** 3, ...bounds };
  for (const value of Object.values(limits)) if (!Number.isSafeInteger(value) || value < 0) throw invalid('Invalid ZIP64 limit');
  if (Object.keys(bounds).some(key => !['maxEntries', 'maxCentralBytes', 'maxEntryBytes', 'maxTotalBytes', 'maxArchiveBytes'].includes(key))
    || limits.maxEntries > PRODUCTION_FILM_MAX_ZIP_ENTRIES || limits.maxCentralBytes > 16 * 1024 * 1024 || limits.maxEntryBytes > 50 * 1024 ** 3
    || limits.maxTotalBytes > 100 * 1024 ** 3 || limits.maxArchiveBytes > 101 * 1024 ** 3) throw invalid('ZIP64 limit exceeds the supported maximum');
  limits.signal = signal;
  signal?.throwIfAborted();
  const before = await lstat(path);
  if (!before.isFile() || before.size > limits.maxArchiveBytes) throw invalid('ZIP64 archive is not a regular file or exceeds limits');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const original = await file.stat();
    if (!sameFile(before, original)) throw invalid('ZIP64 archive changed');
    const entries = await indexArchive(file, original.size, limits);
    const check = async () => { if (!sameFile(original, await file.stat())) throw invalid('ZIP64 archive changed'); };
    const consume = async (entry, emit, onProgress) => {
      let count = 0, crc = 0;
      const digest = createHash('sha256');
      while (count < entry.size) {
        signal?.throwIfAborted();
        const chunk = await readAt(file, entry.dataOffset + count, Math.min(CHUNK, entry.size - count));
        count += chunk.length;
        crc = crc32(chunk, crc);
        digest.update(chunk);
        await emit(chunk);
        onProgress?.(count, entry.size);
      }
      signal?.throwIfAborted();
      await check();
      if (crc !== entry.crc) throw invalid('ZIP64 member checksum mismatch');
      return digest.digest('hex');
    };
    const requireEntry = name => { const entry = entries.get(name); if (!entry) throw invalid('ZIP64 member is missing'); return entry; };
    const result = await callback({
      entries: [...entries.values()].map(({ name, size }) => ({ name, size })),
      async sha256() {
        const digest = createHash('sha256');
        for (let offset = 0; offset < original.size;) {
          signal?.throwIfAborted();
          const chunk = await readAt(file, offset, Math.min(CHUNK, original.size - offset));
          digest.update(chunk);
          offset += chunk.length;
        }
        await check();
        return digest.digest('hex');
      },
      async readSmall(name, maxBytes) {
        const entry = requireEntry(name);
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || entry.size > maxBytes) throw invalid('ZIP64 member exceeds buffer limit');
        const chunks = [];
        await consume(entry, chunk => { chunks.push(chunk); });
        return Buffer.concat(chunks, entry.size);
      },
      async extract(name, directory, expectedSha256, { onProgress } = {}) {
        const entry = requireEntry(name);
        if (!/^[a-f0-9]{64}$/.test(expectedSha256 ?? '')) throw invalid('Expected media SHA-256 is required');
        const target = join(directory, `film-zip-${randomUUID()}`);
        const output = await open(target, 'wx', 0o600);
        try {
          const actual = await consume(entry, async chunk => {
            let at = 0;
            while (at < chunk.length) {
              const { bytesWritten } = await output.write(chunk, at, chunk.length - at);
              if (!bytesWritten) throw invalid('Could not stage ZIP64 media');
              at += bytesWritten;
            }
          }, onProgress);
          if (actual !== expectedSha256) throw invalid('ZIP64 media SHA-256 mismatch');
          await output.sync();
          await output.close();
          return target;
        } catch (error) {
          await output.close().catch(() => {});
          await rm(target, { force: true }).catch(() => {});
          throw error;
        }
      },
    });
    await check();
    return result;
  } finally { await file.close(); }
}

/** Keep extracted files in a private temporary directory for one operation. */
export async function withTemporaryStoredZip64(path, callback, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'portos-zip64-stage-'));
  try {
    return await withSeekableStoredZip64(path, archive => callback({
      entries: archive.entries,
      readSmall: archive.readSmall,
      sha256: archive.sha256,
      extract: (name, sha256, extractionOptions) => archive.extract(name, directory, sha256, extractionOptions),
    }), options);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
