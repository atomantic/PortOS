import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamStoredZip } from '../streamingZip.js';

const probe = vi.hoisted(() => ({ hashes: 0, free: null }));
vi.mock('./seekableStoredZip64.js', async original => {
  const actual = await original();
  return { ...actual, withTemporaryStoredZip64: (path, callback, options) => actual.withTemporaryStoredZip64(path,
    archive => callback({ ...archive, sha256: () => { probe.hashes += 1; return archive.sha256(); } }), options) };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return { ...actual, statfs: async (...args) => (probe.free === null ? actual.statfs(...args) : { bavail: probe.free, bsize: 1 }) };
});
const { stageStoredBundle } = await import('./stageStoredBundle.js');

const root = await mkdtemp(join(tmpdir(), 'portos-stage-bundle-'));
afterAll(() => rm(root, { recursive: true, force: true }));
beforeEach(() => { probe.hashes = 0; probe.free = null; });

const media = Buffer.from('fictional media bytes');
const sha = createHash('sha256').update(media).digest('hex');
const mediaPath = join(root, 'media.bin');
await writeFile(mediaPath, media);
const goodManifest = { assets: [{ sha256: sha, size: media.length }] };

async function archive(name, entries) {
  const path = join(root, name);
  await pipeline(Readable.from(streamStoredZip(entries)), createWriteStream(path));
  return path;
}
const manifestEntry = value => ({ name: 'manifest.json', data: typeof value === 'string' ? value : JSON.stringify(value) });
const options = extra => ({ label: 'Fictional', parseManifest: raw => raw, ...extra });

describe('stageStoredBundle', () => {
  it('extracts verified assets and hands the plan, archive hash and source paths to the callback', async () => {
    const zip = await archive('good.zip', [manifestEntry(goodManifest), { name: `assets/${sha}`, path: mediaPath }]);
    const result = await stageStoredBundle(zip, options(), async (plan, { archiveHash, sources }) => {
      expect(plan).toEqual(goodManifest);
      expect(archiveHash).toMatch(/^[a-f0-9]{64}$/);
      expect(await readFile(sources.get(sha))).toEqual(media);
      return sources.get(sha);
    });
    await expect(readFile(result)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a missing, extra or wrongly sized member before hashing the archive', async () => {
    const extra = await archive('extra.zip', [manifestEntry(goodManifest), { name: `assets/${sha}`, path: mediaPath }, { name: 'assets/unexpected', data: 'x' }]);
    const missing = await archive('missing.zip', [manifestEntry(goodManifest)]);
    const resized = await archive('resized.zip', [manifestEntry({ assets: [{ sha256: sha, size: media.length + 1 }] }), { name: `assets/${sha}`, path: mediaPath }]);
    for (const zip of [extra, missing, resized]) {
      await expect(stageStoredBundle(zip, options(), () => { throw new Error('must not publish'); })).rejects.toMatchObject({ code: 'BUNDLE_INVALID', status: 400 });
    }
    expect(probe.hashes).toBe(0);
  });

  it('rejects conflicting sizes for one digest, bad manifests and malformed archives with BUNDLE_INVALID', async () => {
    const conflicting = await archive('conflict.zip', [manifestEntry({ assets: [{ sha256: sha, size: 1 }, { sha256: sha, size: 2 }] }), { name: `assets/${sha}`, path: mediaPath }]);
    const notJson = await archive('not-json.zip', [manifestEntry('{ nope')]);
    const notUtf8 = await archive('not-utf8.zip', [{ name: 'manifest.json', data: Buffer.from([0xff, 0xfe, 0x7b]) }]);
    const oversized = await archive('oversized.zip', [manifestEntry(goodManifest)]);
    const malformed = join(root, 'malformed.zip');
    await writeFile(malformed, 'not a zip archive at all');
    for (const [zip, extra, message] of [[conflicting, {}, /Conflicting Fictional media sizes/], [notJson, {}, /Invalid Fictional manifest/],
      [notUtf8, {}, /Invalid Fictional manifest/], [oversized, { manifestMaxBytes: 4 }, /Malformed or unsupported Fictional ZIP64/],
      [malformed, {}, /Malformed or unsupported Fictional ZIP64/]]) {
      await expect(stageStoredBundle(zip, options(extra), () => {})).rejects.toMatchObject({ code: 'BUNDLE_INVALID', message: expect.stringMatching(message) });
    }
  });

  it('runs the domain validator after the member check and before space, hashing and extraction', async () => {
    const zip = await archive('domain.zip', [manifestEntry(goodManifest), { name: `assets/${sha}`, path: mediaPath }]);
    const domain = Object.assign(new Error('domain rejected'), { code: 'DOMAIN_INVALID' });
    await expect(stageStoredBundle(zip, options({ validateBeforeExtract: () => { throw domain; } }), () => {})).rejects.toBe(domain);
    expect(probe.hashes).toBe(0);
    const replaced = await stageStoredBundle(zip, options({ validateBeforeExtract: (plan, sources) => { expect(sources.size).toBe(0); return { ...plan, extra: true }; } }), plan => plan);
    expect(replaced).toEqual({ ...goodManifest, extra: true });
  });

  it('reports BUNDLE_NO_SPACE before hashing or extracting when the reserve leaves no room', async () => {
    const zip = await archive('space.zip', [manifestEntry(goodManifest), { name: `assets/${sha}`, path: mediaPath }]);
    probe.free = media.length;
    await expect(stageStoredBundle(zip, options(), () => { throw new Error('must not publish'); }))
      .rejects.toMatchObject({ code: 'BUNDLE_NO_SPACE', status: 507, message: 'Insufficient space to stage Fictional' });
    expect(probe.hashes).toBe(0);
  });
});
