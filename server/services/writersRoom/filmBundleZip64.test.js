import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, expect, it } from 'vitest';
import { streamStoredZip } from '../../lib/streamingZip.js';
import { withStagedFilmBundleZip64 } from './filmBundleZip64.js';

const root = await mkdtemp(join(tmpdir(), 'portos-film-zip64-'));
afterAll(() => rm(root, { recursive: true, force: true }));

it('validates Film references and stages a 65 MiB render before publication, cleaning up after failure', async () => {
  const source = join(root, 'render.mp4');
  const file = await open(source, 'wx');
  try { await file.truncate(65 * 1024 * 1024); } finally { await file.close(); }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(source)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  const workId = 'wr-work-11111111-1111-4111-8111-111111111111';
  const draftId = 'wr-draft-22222222-2222-4222-8222-222222222222';
  const body = 'INT. ROOM\n[[TAKE render.mp4]]';
  const manifest = { format: 'portos.film.bundle', version: 1,
    project: { work: { id: workId, title: 'Fictional film', kind: 'screenplay', status: 'drafting', activeDraftVersionId: draftId,
      drafts: [{ id: draftId, label: 'Draft', contentHash: createHash('sha256').update(body).digest('hex') }] },
    drafts: [{ id: draftId, body }], bibles: { characters: [], places: [], objects: [] } },
    catalog: { version: 1, ref: { kind: 'work', id: workId }, ingredients: [] },
    assets: [{ area: 'videos', filename: 'render.mp4', sha256, size: 65 * 1024 * 1024 }] };
  const zip = join(root, 'film.zip');
  await pipeline(Readable.from(streamStoredZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, { name: `assets/${sha256}`, path: source }])), createWriteStream(zip));
  let staged;
  await expect(withStagedFilmBundleZip64(zip, async plan => {
    staged = plan.bytesByHash.get(sha256);
    expect((await stat(staged)).size).toBe(65 * 1024 * 1024);
    expect(plan.project.drafts[0].body).toBe(body);
    throw new Error('fictional publication failure');
  })).rejects.toThrow('fictional publication failure');
  await expect(access(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  const invalid = { ...manifest, assets: [{ ...manifest.assets[0], filename: 'different.mp4' }] };
  const badZip = join(root, 'bad.zip');
  await pipeline(Readable.from(streamStoredZip([{ name: 'manifest.json', data: JSON.stringify(invalid) }, { name: `assets/${sha256}`, path: source }])), createWriteStream(badZip));
  await expect(withStagedFilmBundleZip64(badZip, () => { throw new Error('must not publish'); })).rejects.toMatchObject({ code: 'FILM_BUNDLE_INVALID' });
});
