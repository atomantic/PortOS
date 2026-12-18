import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-bundle-' });
vi.mock('../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../lib/paths.js', async original => makeProxy(await original()));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
vi.mock('../services/catalogDB/facets.js', () => ({ exportSliceForRef: vi.fn(async (_kind, id) => ({ version: 1, ref: { kind: 'work', id }, ingredients: [
  { id: 'cat-chr-example', type: 'character', name: 'Fictional Ada', payload: { description: 'Pilot' }, tags: [], roleForExportedRef: 'cast',
    media: [{ kind: 'reference', mediaKey: 'reference.png', metadata: { prompt: 'fictional reference' } }] },
] })) }));
vi.mock('../services/writersRoom/filmBundleCatalogCommit.js', () => ({ linkFilmBundleCatalog: vi.fn(async (_workId, items) => items.map(item => ({
  sourceId: item.id, targetId: 'cat-chr-canonical', action: 'reuse', metadataMismatch: true, referenceMismatch: true,
}))) }));
const { PATHS } = await import('../lib/fileUtils.js');
const { createWork, saveDraftBody, snapshotDraft, saveDraftSoundtrack } = await import('../services/writersRoom/local.js');
const { readFilmBundleArchive, writeFilmBundleArchive } = await import('../services/writersRoom/filmBundleArchive.js');
const { planFilmBundleImport } = await import('../services/writersRoom/filmBundleImportPlan.js');
const { default: routes } = await import('./writersRoom.js');
const app = express();
app.use('/api/writers-room', routes);
app.use('/data/images', express.static(PATHS.images));
app.use(errorMiddleware);
afterAll(cleanup);

it('exports draft versions, linked Catalog metadata, soundtrack and exact referenced image bytes at the HTTP boundary', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await Promise.all([PATHS.images, PATHS.music].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(PATHS.images, 'shot.png'), image);
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference image');
  await writeFile(join(PATHS.images, 'reference.metadata.json'), JSON.stringify({ prompt: 'fictional source prompt' }));
  await writeFile(join(PATHS.music, 'score.wav'), 'fictional score');
  const work = await createWork({ title: 'Fictional film', kind: 'screenplay' });
  await saveDraftBody(work.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nFirst draft.');
  const next = await snapshotDraft(work.id, { label: 'Revision' });
  await saveDraftBody(work.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nSecond draft.');
  await saveDraftSoundtrack(work.id, next.activeDraftVersionId, { baseRevision: null, tracks: [{ role: 'score', filename: 'score.wav', label: 'Score', offsetSec: 0, gain: 1, muted: false }] });
  const server = await startLoopbackServer(app);
  const url = `http://127.0.0.1:${server.address().port}/api/writers-room/works/${work.id}/film-bundle`;
  try {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const zip = Buffer.from(await response.arrayBuffer());
    const { manifest, bytesByHash } = readFilmBundleArchive(zip);
    const plan = planFilmBundleImport(zip);
    expect(plan.items).toMatchObject([{ id: 'cat-chr-example', roles: ['cast'], media: [{ kind: 'reference', sha256: expect.any(String) }] }]);
    expect(manifest.project.drafts.map(item => item.body)).toEqual([expect.stringContaining('First draft.'), expect.stringContaining('Second draft.')]);
    expect(manifest.project.work.drafts[1].soundtrack.tracks[0].filename).toBe('score.wav');
    expect(manifest.catalog.ingredients[0]).toMatchObject({ name: 'Fictional Ada', roleForExportedRef: 'cast' });
    const reference = manifest.assets.find(asset => asset.filename === 'reference.png');
    expect(reference.provenance).toEqual({ prompt: 'fictional source prompt' });
    expect(bytesByHash.get(reference.sha256).toString()).toBe('fictional reference image');
    expect(bytesByHash.get(manifest.assets.find(asset => asset.filename === 'shot.png').sha256)).toEqual(image);
    expect(bytesByHash.get(manifest.assets.find(asset => asset.filename === 'score.wav').sha256).toString()).toBe('fictional score');
    const corrupted = structuredClone(manifest);
    corrupted.project.drafts[0].body += 'altered';
    expect(() => planFilmBundleImport(writeFilmBundleArchive(corrupted, bytesByHash))).toThrow(/draft/i);
    const cycle = structuredClone(manifest);
    cycle.project.work.drafts[0].createdFromVersionId = cycle.project.work.drafts[1].id;
    expect(() => planFilmBundleImport(writeFilmBundleArchive(cycle, bytesByHash))).toThrow(/cyclic/i);
    const missingIdentity = structuredClone(manifest);
    missingIdentity.project.work.drafts[0].referencedIngredientIds = ['cat-chr-missing'];
    expect(() => planFilmBundleImport(writeFilmBundleArchive(missingIdentity, bytesByHash))).toThrow(/absent Catalog/i);
    const nested = structuredClone(manifest);
    let branch = nested.project.work;
    for (let i = 0; i < 70; i++) { branch.extra = {}; branch = branch.extra; }
    expect(() => planFilmBundleImport(writeFilmBundleArchive(nested, bytesByHash))).toThrow(/nesting/i);
    await unlink(join(PATHS.images, 'shot.png'));
    expect((await fetch(url)).status).toBe(409);
    await unlink(join(PATHS.images, 'reference.png'));
    await unlink(join(PATHS.music, 'score.wav'));
    const form = new FormData();
    form.append('file', new Blob([zip], { type: 'application/zip' }), 'film.zip');
    const imported = await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
    expect(imported.status).toBe(201);
    const result = await imported.json();
    expect(result.report.catalog).toMatchObject([{ targetId: 'cat-chr-canonical', referenceMismatch: true }]);
    expect(result.work.drafts).toHaveLength(2);
    const reopened = await (await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/${result.work.id}`)).json();
    expect(reopened.activeDraftBody).toContain('Second draft.');
    const rendered = reopened.filmBundle.media.find(asset => asset.filename === 'shot.png');
    expect(reopened.activeDraftBody).toContain(`[[TAKE ${rendered.localFilename}]]`);
    const displayed = await fetch(`http://127.0.0.1:${server.address().port}/data/images/${rendered.localFilename}`);
    expect(displayed.status).toBe(200);
    expect(Buffer.from(await displayed.arrayBuffer())).toEqual(image);
    const savedReference = reopened.filmBundle.media.find(asset => asset.filename === 'reference.png');
    expect(savedReference.provenance).toEqual({ prompt: 'fictional source prompt' });
    expect((await (await fetch(`http://127.0.0.1:${server.address().port}/data/images/${savedReference.localFilename}`)).text())).toBe('fictional reference image');
  } finally { await closeLoopbackServer(server); }
});
