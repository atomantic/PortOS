import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-bundle-assets-' });
vi.mock('../../lib/fileUtils.js', async original => makeProxy(await original()));
const { PATHS } = await import('../../lib/fileUtils.js');
const { publishFilmBundleAssets } = await import('./filmBundleAssets.js');
afterAll(cleanup);

it('publishes exact media without overwriting a collision and retains its source provenance mapping', async () => {
  const bytes = Buffer.from('fictional reference');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const asset = { area: 'images', filename: 'reference.png', sha256, size: bytes.length, provenance: { prompt: 'fictional' } };
  const values = new Map([[sha256, bytes]]);
  const first = await publishFilmBundleAssets([asset], values);
  const entry = first.get('images\u0000reference.png');
  expect(entry).toMatchObject({ area: 'images', sha256, provenance: { prompt: 'fictional' } });
  expect(await readFile(join(PATHS.images, entry.filename))).toEqual(bytes);
  expect(await publishFilmBundleAssets([asset], values)).toEqual(first);
  const secondName = { ...asset, filename: 'alternate.png' };
  const shared = await publishFilmBundleAssets([asset, secondName], values);
  expect(shared.get('images\u0000alternate.png').filename).toBe(entry.filename);
  expect(await readFile(join(PATHS.images, entry.filename))).toEqual(bytes);
  await expect(publishFilmBundleAssets([{ ...asset, area: '__proto__' }], values)).rejects.toMatchObject({ code: 'FILM_BUNDLE_MEDIA_CONFLICT' });
  const otherBytes = Buffer.from('other fictional asset');
  const otherHash = createHash('sha256').update(otherBytes).digest('hex');
  const other = { area: 'images', filename: 'other.png', sha256: otherHash, size: otherBytes.length };
  await mkdir(PATHS.images, { recursive: true });
  const conflicting = join(PATHS.images, `film-${otherHash}.png`);
  await writeFile(conflicting, 'unrelated');
  await expect(publishFilmBundleAssets([other], new Map([[otherHash, otherBytes]]))).rejects.toMatchObject({ code: 'FILM_BUNDLE_MEDIA_CONFLICT' });
  expect((await readFile(conflicting)).toString()).toBe('unrelated');
});

it('copies a staged file larger than 64 MiB with bounded reads and safely reuses it', async () => {
  await mkdir(PATHS.data, { recursive: true });
  const source = join(PATHS.data, 'staged-fictional-media');
  const file = await open(source, 'wx');
  try { await file.truncate(65 * 1024 * 1024); } finally { await file.close(); }
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(source)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  const asset = { area: 'videos', filename: 'fictional.mp4', sha256, size: 65 * 1024 * 1024 };
  const sources = new Map([[sha256, source]]);
  const first = await publishFilmBundleAssets([asset], sources);
  const destination = join(PATHS.videos, first.get('videos\u0000fictional.mp4').filename);
  expect((await stat(destination)).size).toBe(asset.size);
  const actual = createHash('sha256');
  for await (const chunk of createReadStream(destination)) actual.update(chunk);
  expect(actual.digest('hex')).toBe(sha256);
  expect(await publishFilmBundleAssets([asset], sources)).toEqual(first);
  await writeFile(source, 'changed');
  await expect(publishFilmBundleAssets([asset], sources)).rejects.toMatchObject({ code: 'FILM_BUNDLE_MEDIA_CONFLICT' });
  expect((await stat(destination)).size).toBe(asset.size);
});
