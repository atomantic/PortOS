import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { streamStoredZip } from '../streamingZip.js';
import { withSeekableStoredZip64, withTemporaryStoredZip64 } from './seekableStoredZip64.js';

const root = await mkdtemp(join(tmpdir(), 'portos-zip64-test-'));
afterAll(() => rm(root, { recursive: true, force: true }));
async function archive(name, entries) {
  const path = join(root, name);
  await pipeline(Readable.from(streamStoredZip(entries)), createWriteStream(path));
  return path;
}
const sha = value => createHash('sha256').update(value).digest('hex');

describe('seekable STORE ZIP64', () => {
  it('verifies and stages a file larger than the current 64 MiB bundle limit', async () => {
    const size = 65 * 1024 * 1024;
    const source = join(root, 'large.bin');
    const sourceFile = await open(source, 'wx');
    await sourceFile.truncate(size);
    await sourceFile.close();
    const sourceHash = createHash('sha256');
    for await (const chunk of createReadStream(source)) sourceHash.update(chunk);
    const expected = sourceHash.digest('hex');
    const zip = await archive('large.zip', [{ name: 'manifest.json', data: '{}' }, { name: `assets/${expected}`, path: source }]);
    await expect(withSeekableStoredZip64(zip, async (reader) => {
      expect(reader.entries).toEqual([{ name: 'manifest.json', size: 2 }, { name: `assets/${expected}`, size }]);
      expect((await reader.readSmall('manifest.json', 20)).toString()).toBe('{}');
      const staged = await reader.extract(`assets/${expected}`, root, expected);
      expect((await stat(staged)).size).toBe(size);
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(staged)) digest.update(chunk);
      expect(digest.digest('hex')).toBe(expected);
      await rm(staged);
    })).resolves.toBeUndefined();
    await expect(withSeekableStoredZip64(zip, async () => {}, { maxTotalBytes: 64 * 1024 * 1024 })).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    const before = await readdir(root);
    const controller = new AbortController();
    await expect(withSeekableStoredZip64(zip, reader => reader.extract(`assets/${expected}`, root, expected, {
      onProgress: () => controller.abort(),
    }), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await readdir(root)).toEqual(before);
    let stagedPath;
    await expect(withTemporaryStoredZip64(zip, async reader => {
      stagedPath = await reader.extract(`assets/${expected}`, expected);
      throw new Error('fixture publication failed');
    })).rejects.toThrow('fixture publication failed');
    await expect(access(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects corrupt bytes, wrong hashes, unsafe names, symlinks and truncation', async () => {
    const data = Buffer.from('fictional media');
    const expected = sha(data);
    const zip = await archive('small.zip', [{ name: 'manifest.json', data: '{}' }, { name: `assets/${expected}`, data }]);
    const before = await readdir(root);
    await expect(withSeekableStoredZip64(zip, reader => reader.extract(`assets/${expected}`, root, 'a'.repeat(64)))).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    expect(await readdir(root)).toEqual(before);
    const original = await readFile(zip);
    const corrupt = Buffer.from(original);
    corrupt[30 + 'manifest.json'.length + 20] ^= 1;
    const corruptPath = join(root, 'corrupt.zip');
    await writeFile(corruptPath, corrupt);
    await expect(withSeekableStoredZip64(corruptPath, reader => reader.readSmall('manifest.json', 100))).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    const unsafe = Buffer.from(original);
    const badName = Buffer.from('../evil..json');
    expect(badName.length).toBe('manifest.json'.length);
    badName.copy(unsafe, 30);
    const central = unsafe.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    badName.copy(unsafe, central + 46);
    const unsafePath = join(root, 'unsafe.zip');
    await writeFile(unsafePath, unsafe);
    await expect(withSeekableStoredZip64(unsafePath, async () => {})).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    const linkZip = Buffer.from(original);
    linkZip.writeUInt32LE(0xa0000000, central + 38);
    const linkPath = join(root, 'link.zip');
    await writeFile(linkPath, linkZip);
    await expect(withSeekableStoredZip64(linkPath, async () => {})).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    const truncated = join(root, 'truncated.zip');
    await writeFile(truncated, original.subarray(0, -1));
    await expect(withSeekableStoredZip64(truncated, async () => {})).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    const changing = join(root, 'changing.zip');
    await writeFile(changing, original);
    await expect(withSeekableStoredZip64(changing, async reader => {
      const file = await open(changing, 'r+');
      try { await file.write(Buffer.from('!'), 0, 1, 30 + 'manifest.json'.length + 20); } finally { await file.close(); }
      await reader.readSmall('manifest.json', 100);
    })).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
    await expect(withSeekableStoredZip64(zip, async () => {}, { maxCentralBytes: 17 * 1024 * 1024 })).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
  });
});

it('refuses a requested ZIP entry limit above the bounded Production maximum', async () => {
  await expect(withSeekableStoredZip64('unused.zip', async () => {}, { maxEntries: 16386 })).rejects.toMatchObject({ code: 'INVALID_STORED_ZIP64' });
});
