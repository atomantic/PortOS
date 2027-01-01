import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-bundle-' });
const space = vi.hoisted(() => ({ calls: 0, exhaustAfter: Infinity }));
// Admission (the first statfs of an upload) sees real space; later calls see a full disk once armed.
vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return { ...actual, statfs: async (...args) => (space.calls++ >= space.exhaustAfter ? { bavail: 0, bsize: 4096 } : actual.statfs(...args)) };
});
vi.mock('../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../lib/paths.js', async original => makeProxy(await original()));
// Clip fixtures are not real video: answer the probes an import and a cut make.
vi.mock('../lib/ffmpeg.js', async original => ({
  ...await original(),
  probeVideoGeometry: vi.fn(async () => ({ width: 640, height: 360, fps: 24, numFrames: 96, durationSec: 4 })),
  probeVideoDuration: vi.fn(async () => 4),
  generateThumbnail: vi.fn(async (_path, id) => `${id}.jpg`),
}));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
vi.mock('../services/catalogDB/facets.js', () => ({ exportSliceForRef: vi.fn(async (_kind, id) => ({ version: 1, ref: { kind: 'work', id }, ingredients: [
  { id: 'cat-chr-example', type: 'character', name: 'Fictional Ada', payload: { description: 'Pilot' }, tags: [], roleForExportedRef: 'cast',
    media: [{ kind: 'reference', mediaKey: 'reference.png', metadata: { prompt: 'fictional reference' } }] },
] })) }));
vi.mock('../services/writersRoom/filmBundleCatalogCommit.js', () => ({ linkFilmBundleCatalog: vi.fn(async (_workId, items) => items.map(item => ({
  sourceId: item.id, targetId: 'cat-chr-canonical', action: 'reuse', metadataMismatch: true, referenceMismatch: true,
}))) }));
vi.mock('../services/moodBoard/index.js', () => ({ getBoard: vi.fn(async id => (id === 'mb-present' ? { id } : null)) }));
vi.mock('../services/universeBuilder/crud.js', () => ({ getUniverse: vi.fn(async id => { if (id === 'uni-present') return { id }; throw new Error('Universe not found'); }) }));
const { PATHS } = await import('../lib/fileUtils.js');
const { sanitizeCharacter } = await import('../lib/story/storyBible.js');
const { createWork, updateWork, ensureWorkMediaCollection, saveDraftBody, snapshotDraft, saveDraftSoundtrack } = await import('../services/writersRoom/local.js');
const { createCharacter } = await import('../services/writersRoom/characters.js');
const { addItem, getCollection, removeItem, updateCollection } = await import('../services/mediaCollections.js');
const { readFilmBundleArchive, writeFilmBundleArchive } = await import('../services/writersRoom/filmBundleArchive.js');
const { planFilmBundleImport } = await import('../services/writersRoom/filmBundleImportPlan.js');
const { default: routes } = await import('./writersRoom.js');
const { filmScript } = await import('../lib/film/filmScript.js');
const { saveFilmCreditsShot } = await import('../services/writersRoom/filmCredits.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { publishFilmBundleVideoHistory } = await import('../services/writersRoom/filmBundleVideoHistory.js');
const { renameFilmFinishingPictures } = await import('../services/writersRoom/filmBundleReferences.js');
const { filmStartInputs, filmStartSignature } = await import('../lib/film/filmStartCheck.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', routes);
app.use('/data/images', express.static(PATHS.images));
app.use('/data/image-refs', express.static(PATHS.imageRefs));
app.use(errorMiddleware);
afterAll(cleanup);

it('copies an image collection with its cover and source metadata without changing the original', async () => {
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, 'collection.png'), 'fictional gallery image');
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference');
  const work = await createWork({ title: 'Fictional collection film', kind: 'screenplay' });
  const collection = await ensureWorkMediaCollection(work.id);
  await addItem(collection.id, { kind: 'image', ref: 'collection.png' });
  await updateCollection(collection.id, { coverKey: 'image:collection.png' });
  const before = await getCollection(collection.id);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    expect(exported.status).toBe(200);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'film.zip');
    const imported = await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
    const result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    expect(result.work.mediaCollectionId).not.toBe(collection.id);
    const restored = await getCollection(result.work.mediaCollectionId);
    expect(restored.items).toHaveLength(1);
    expect(restored.coverKey).toBe(`image:${restored.items[0].ref}`);
    expect(await readFile(join(PATHS.images, restored.items[0].ref), 'utf8')).toBe('fictional gallery image');
    expect(result.work.filmBundle.sourceCollection).toEqual(before);
    expect(await getCollection(collection.id)).toEqual(before);
    await writeFile(join(PATHS.images, 'same-image.png'), 'fictional gallery image');
    await addItem(collection.id, { kind: 'image', ref: 'same-image.png' });
    await updateCollection(collection.id, { coverKey: 'image:same-image.png' });
    const duplicateExport = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    expect(duplicateExport.status).toBe(200);
    const duplicateForm = new FormData();
    duplicateForm.append('file', new Blob([await duplicateExport.arrayBuffer()]), 'film.zip');
    const duplicateImport = await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: duplicateForm });
    const duplicateResult = await duplicateImport.json();
    expect(duplicateImport.status, JSON.stringify(duplicateResult)).toBe(201);
    const duplicateCollection = await getCollection(duplicateResult.work.mediaCollectionId);
    expect(duplicateCollection.items).toHaveLength(2);
    expect(new Set(duplicateCollection.items.map(item => item.ref)).size).toBe(2);
    expect(duplicateCollection.coverKey).toBe(`image:${duplicateCollection.items[1].ref}`);
    for (const item of duplicateCollection.items) expect(await readFile(join(PATHS.images, item.ref), 'utf8')).toBe('fictional gallery image');
    expect((await fetch(`${base}/api/writers-room/works/${duplicateResult.work.id}/film-bundle`)).status).toBe(200);
    await removeItem(collection.id, 'image:same-image.png');
    await addItem(collection.id, { kind: 'video', ref: 'fictional-video' });
    const deleted = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    expect(deleted.status).toBe(409);
    expect((await deleted.json()).error).toContain('deleted video fictional-video (media collection of the film)');
  } finally { await closeLoopbackServer(server); }
});

it('round trips Bible reference images and keeps voice bindings visible for review', async () => {
  await Promise.all([PATHS.imageRefs, PATHS.images].map(path => mkdir(path, { recursive: true })));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await Promise.all(['portrait.png', 'sheet.png'].map(name => writeFile(join(PATHS.imageRefs, name), png)));
  await writeFile(join(PATHS.images, 'reference.png'), png);
  const work = await createWork({ title: 'Fictional Bible film', kind: 'screenplay' });
  const created = await createCharacter(work.id, { name: 'Fictional voice', voiceId: 'kokoro:af_heart' });
  const character = sanitizeCharacter({ ...created, imageRefs: ['portrait.png'], primaryImageRef: 'portrait.png',
    identityPack: { assets: [{ role: 'neutral', imageRef: 'portrait.png', approved: true }], avoid: [] },
    referenceSheetImageRef: 'sheet.png', referenceSheets: { blueprint: 'sheet.png' },
    referenceSheetRequests: { standard: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }, { idPrefix: 'wr-char-', preserveTimestamps: true });
  const characterPath = join(PATHS.data, 'writers-room', 'works', work.id, 'characters.json');
  await writeFile(characterPath, JSON.stringify({ characters: [character], updatedAt: character.updatedAt }));
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const { manifest } = readFilmBundleArchive(zip);
    expect(manifest).toMatchObject({ version: 5, portability: { status: 'limited', limitations: expect.arrayContaining([expect.objectContaining({ code: 'voice_assets' }), expect.objectContaining({ code: 'external_links' })]) } });
    const form = new FormData();
    form.append('file', new Blob([zip]), 'film.zip');
    space.calls = 0; space.exhaustAfter = 1;
    const full = await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
    space.exhaustAfter = Infinity;
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ code: 'BUNDLE_NO_SPACE', error: expect.stringContaining('stage Film') });
    const imported = await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
    const result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    expect(result.work.filmBundle.voiceBindings).toEqual([{ characterId: character.id, voiceId: 'kokoro:af_heart' }]);
    expect(result.work.filmBundle.sourcePortability).toEqual(manifest.portability);
    expect(result.work.filmBundle.sourceBibles.characters[0].referenceSheetRequests).toEqual(character.referenceSheetRequests);
    const entries = await (await fetch(`${base}/api/writers-room/works/${result.work.id}/characters`)).json();
    expect(entries[0]).toMatchObject({ voiceId: 'kokoro:af_heart', referenceSheetRequests: {} });
    const restored = entries[0];
    expect(restored.primaryImageRef).toBe(restored.imageRefs[0]);
    expect(restored.identityPack.assets[0].imageRef).toBe(restored.imageRefs[0]);
    expect(restored.referenceSheetImageRef).toBe(restored.referenceSheets.blueprint);
    expect(await readFile(join(PATHS.imageRefs, restored.imageRefs[0]))).toEqual(png);
    expect(await readFile(join(PATHS.imageRefs, restored.referenceSheetImageRef))).toEqual(png);
    expect((await fetch(`${base}/data/image-refs/${restored.imageRefs[0]}`)).status).toBe(200);
  } finally { await closeLoopbackServer(server); }
});

it('exports draft versions, linked Catalog metadata, soundtrack and exact referenced image bytes at the HTTP boundary', async () => {
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await Promise.all([PATHS.images, PATHS.music].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(PATHS.images, 'shot.png'), image);
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference image');
  await writeFile(join(PATHS.images, 'reference.metadata.json'), JSON.stringify({ prompt: 'fictional source prompt' }));
  await writeFile(join(PATHS.music, 'score.wav'), 'fictional score');
  await writeFile(join(PATHS.music, 'dialogue.wav'), 'fictional dialogue');
  await writeFile(join(PATHS.music, 'other-score.wav'), 'fictional other score');
  const work = await createWork({ title: 'Fictional film', kind: 'screenplay' });
  await saveDraftBody(work.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nFirst draft.');
  const lines = [{ shotId: 's1', speaker: 'ADA', text: 'Hello.', startSec: 0.5, durationSec: 1.25 }];
  const next = await snapshotDraft(work.id, { label: 'Revision' });
  await saveDraftBody(work.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE shot.png]]\nSecond draft.');
  await saveDraftSoundtrack(work.id, next.activeDraftVersionId, { baseRevision: null, tracks: [{ role: 'score', filename: 'score.wav', label: 'Score', offsetSec: 0, gain: 1, muted: false,
    followShots: { pieces: [{ shotId: 's1', inSec: 4, durationSec: 3, clipStartSec: 0, take: 'shot.png' }] }, takes: [{ filename: 'other-score.wav', label: 'Other score', origin: 'file' }] },
    { role: 'dialogue', filename: 'dialogue.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: true, source: 'abc123', lines }], voices: { ADA: 'piper:example' } });
  const server = await startLoopbackServer(app);
  const url = `http://127.0.0.1:${server.address().port}/api/writers-room/works/${work.id}/film-bundle`;
  try {
    const glitches = [{ style: 'signal-tune', atSec: 0, wholeShot: true, tuning: { axis: 'vertical', amount: 21, zone: 'frame', color: '#007845' } }];
    const finishingResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/${work.id}/versions/${next.activeDraftVersionId}/finishing`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: null, filmLook: null, frame: { aspect: '2.39:1', height: 720 }, shots: { s1: { transitionIn: 'camera-flash', clipVolume: 3, glitches } } }),
    });
    expect(finishingResponse.status).toBe(200);
    const finishing = await finishingResponse.json();
    expect(finishing.shots.s1.glitches).toEqual(glitches);
    expect(finishing.frame).toEqual({ aspect: '2.39:1', height: 720 });
    const contentHash = (await (await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/${work.id}`)).json())
      .drafts.find(draft => draft.id === next.activeDraftVersionId).contentHash;
    const previzResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/${work.id}/versions/${next.activeDraftVersionId}/previz`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: null, baseContentHash: contentHash, previz: {
        cast: [{ id: 'i-ada', name: 'Fictional Ada', ingredientId: 'cat-chr-example' }, { id: 'i-extra', name: 'Extra', ingredientId: 'cat-chr-unlinked', scale: 0.6 }],
        shots: { s1: { set: { kind: 'catalog', ingredientId: 'cat-chr-example' }, blocking: [{ instanceId: 'i-ada', keys: [{ at: 0, position: [0, 0, 0], facingDegrees: 0, head: { yaw: 45, pitch: 0, roll: 0 } }] }] } },
      } }),
    });
    expect(previzResponse.status).toBe(200);
    const previz = await previzResponse.json();
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const zip = Buffer.from(await response.arrayBuffer());
    const { manifest, bytesByHash } = readFilmBundleArchive(zip);
    const plan = planFilmBundleImport(zip);
    expect(plan.items).toMatchObject([{ id: 'cat-chr-example', roles: ['cast'], media: [{ kind: 'reference', sha256: expect.any(String) }] }]);
    expect(manifest.project.drafts.map(item => item.body)).toEqual([expect.stringContaining('First draft.'), expect.stringContaining('Second draft.')]);
    expect(manifest.project.work.drafts[1].soundtrack.tracks[0].filename).toBe('score.wav');
    expect(manifest.project.work.drafts[1].soundtrack.voices).toEqual({ ADA: 'piper:example' });
    const invalidVoices = structuredClone(manifest); invalidVoices.project.work.drafts[1].soundtrack.voices = { ADA: '../escape' };
    expect(() => planFilmBundleImport(writeFilmBundleArchive(invalidVoices, bytesByHash))).toThrow();
    expect(manifest.project.work.drafts[1].finishing).toEqual(finishing);
    expect(manifest.project.work.drafts[1].previz).toEqual(previz);
    const invalidPreviz = structuredClone(manifest); invalidPreviz.project.work.drafts[1].previz.shots.s1.holderId = 'i-nobody';
    expect(() => planFilmBundleImport(writeFilmBundleArchive(invalidPreviz, bytesByHash))).toThrow();
    const invalidFinishing = structuredClone(manifest); invalidFinishing.project.work.drafts[1].finishing.shots.s1.transitionIn = 'invalid';
    expect(() => planFilmBundleImport(writeFilmBundleArchive(invalidFinishing, bytesByHash))).toThrow();
    expect(manifest.catalog.ingredients[0]).toMatchObject({ name: 'Fictional Ada', roleForExportedRef: 'cast' });
    const reference = manifest.assets.find(asset => asset.filename === 'reference.png');
    expect(reference.provenance).toEqual({ prompt: 'fictional source prompt' });
    expect(bytesByHash.get(reference.sha256).toString()).toBe('fictional reference image');
    expect(bytesByHash.get(manifest.assets.find(asset => asset.filename === 'shot.png').sha256)).toEqual(image);
    expect(bytesByHash.get(manifest.assets.find(asset => asset.filename === 'score.wav').sha256).toString()).toBe('fictional score');
    const missingReport = structuredClone(manifest); delete missingReport.portability;
    expect(() => writeFilmBundleArchive(missingReport, bytesByHash)).toThrow(/portability report/);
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
    await unlink(join(PATHS.images, 'reference.png'));
    await unlink(join(PATHS.music, 'score.wav'));
    // One refusal names every missing file and where the film uses it. The page shows a 500 of a download link, not a 409.
    for (const [address, status] of [[url, 409], [`${url}-stream`, 500]]) {
      const refused = await fetch(address);
      expect(refused.status).toBe(status);
      const { error } = await refused.json();
      expect(error).toContain('3 media files of this project are missing: shot.png (take of shot s1 in ');
      expect(error).toMatch(/; score\.wav \(soundtrack of [^)]+\); reference\.png \(Catalog entry Fictional Ada\)\./);
      expect(error).not.toContain(PATHS.data);
    }
    const form = new FormData();
    form.append('file', new Blob([zip], { type: 'application/zip' }), 'film.zip');
    const imported = await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form });
    expect(imported.status).toBe(201);
    const result = await imported.json();
    expect(result.report.catalog).toMatchObject([{ targetId: 'cat-chr-canonical', referenceMismatch: true }]);
    expect(result.work.drafts).toHaveLength(2);
    const reopened = await (await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/${result.work.id}`)).json();
    expect(reopened.activeDraftBody).toContain('Second draft.');
    expect(reopened.drafts.find(draft => draft.id === reopened.activeDraftVersionId).finishing).toEqual(finishing);
    expect(reopened.drafts.find(draft => draft.id === reopened.activeDraftVersionId).soundtrack.voices).toEqual({ ADA: 'piper:example' });
    expect(reopened.drafts.find(draft => draft.id === reopened.activeDraftVersionId).soundtrack.tracks.find(track => track.role === 'dialogue'))
      .toMatchObject({ muted: true, source: 'abc123', lines: [{ shotId: 's1', speaker: 'ADA', text: 'Hello.', startSec: 0.5, durationSec: 1.25 }] });
    // A take that does not play travels with its cue.
    const [otherScore] = reopened.drafts.find(draft => draft.id === reopened.activeDraftVersionId).soundtrack.tracks.find(track => track.role === 'score').takes;
    expect(otherScore).toMatchObject({ label: 'Other score', origin: 'file' });
    expect(await readFile(join(PATHS.music, otherScore.filename), 'utf8')).toBe('fictional other score');
    // Blocking comes back with Catalog ids remapped to the linked identity; an id the import did not link stays for repair.
    const restoredPreviz = reopened.drafts.find(draft => draft.id === reopened.activeDraftVersionId).previz;
    expect(restoredPreviz.cast.map(instance => instance.ingredientId)).toEqual(['cat-chr-canonical', 'cat-chr-unlinked']);
    expect(restoredPreviz.shots.s1).toEqual({ ...previz.shots.s1, set: { kind: 'catalog', ingredientId: 'cat-chr-canonical' } });
    const rendered = reopened.filmBundle.media.find(asset => asset.filename === 'shot.png');
    expect(reopened.activeDraftBody).toContain(`[[TAKE ${rendered.localFilename}]]`);
    // The followed piece names its take by the file it became, so its clip start still belongs to that take.
    expect(reopened.drafts.find(draft => draft.id === reopened.activeDraftVersionId).soundtrack.tracks.find(track => track.role === 'score').followShots)
      .toEqual({ pieces: [{ shotId: 's1', inSec: 4, durationSec: 3, clipStartSec: 0, take: rendered.localFilename }] });
    const displayed = await fetch(`http://127.0.0.1:${server.address().port}/data/images/${rendered.localFilename}`);
    expect(displayed.status).toBe(200);
    expect(Buffer.from(await displayed.arrayBuffer())).toEqual(image);
    const savedReference = reopened.filmBundle.media.find(asset => asset.filename === 'reference.png');
    expect(savedReference.provenance).toEqual({ prompt: 'fictional source prompt' });
    expect((await (await fetch(`http://127.0.0.1:${server.address().port}/data/images/${savedReference.localFilename}`)).text())).toBe('fictional reference image');
    const { portability: _portability, ...oldManifest } = manifest;
    const legacy = writeFilmBundleArchive({ ...oldManifest, version: 1 }, bytesByHash);
    const legacyForm = new FormData();
    legacyForm.append('file', new Blob([legacy]), 'film-v1.zip');
    expect((await fetch(`http://127.0.0.1:${server.address().port}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: legacyForm })).status).toBe(201);
  } finally { await closeLoopbackServer(server); }
});

it('refuses a javascript: release link and carries a valid one through export and import', async () => {
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference');
  const work = await createWork({ title: 'Fictional released film', kind: 'screenplay' });
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = body => fetch(`${base}/api/writers-room/works/${work.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    expect((await patch({ releaseUrl: 'javascript:alert(1)' })).status).toBe(400);
    await expect(updateWork(work.id, { releaseUrl: 'javascript:alert(1)' })).rejects.toThrow('http(s)');
    const saved = await patch({ releaseUrl: 'https://example.com/watch' });
    expect(saved.status).toBe(200);
    expect((await saved.json()).releaseUrl).toBe('https://example.com/watch');
    const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'film.zip');
    const imported = await (await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form })).json();
    expect(imported.work.releaseUrl).toBe('https://example.com/watch');
    const cleared = await patch({ releaseUrl: '' });
    expect('releaseUrl' in await cleared.json()).toBe(false);
  } finally { await closeLoopbackServer(server); }
});

it('carries Mood Board and universe links through export and import, dropping and naming an absent one', async () => {
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference');
  const work = await createWork({ title: 'Fictional linked film', kind: 'screenplay' });
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = body => fetch(`${base}/api/writers-room/works/${work.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const roundTrip = async () => {
    const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'film.zip');
    return (await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form })).json();
  };
  try {
    const linked = await patch({ moodBoardId: 'mb-present', universeId: 'uni-present' });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({ moodBoardId: 'mb-present', universeId: 'uni-present' });
    const kept = await roundTrip();
    expect(kept.work).toMatchObject({ moodBoardId: 'mb-present', universeId: 'uni-present' });

    await patch({ moodBoardId: 'mb-gone' });
    const dropped = await roundTrip();
    expect(dropped.work.universeId).toBe('uni-present');
    expect('moodBoardId' in dropped.work).toBe(false);
    expect(dropped.report.metadataRetained.join(' ')).toContain('Mood Board (mb-gone)');

    const cleared = await (await patch({ moodBoardId: null, universeId: null })).json();
    expect('moodBoardId' in cleared || 'universeId' in cleared).toBe(false);
  } finally { await closeLoopbackServer(server); }
});

it('remaps Film votes independently when two different takes have identical bytes', async () => {
  await mkdir(PATHS.images, { recursive: true });
  for (const name of ['reference.png', 'fog.png', 'mist.png', 'cut.png']) await writeFile(join(PATHS.images, name), 'fictional still');
  const work = await createWork({ title: 'Fictional reel', kind: 'screenplay' });
  const body = 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE fog.png]]\n[[TAKE mist.png]]\n';
  await saveDraftBody(work.id, body + '[[TAKE cut.png]]\n');
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/writers-room/works`;
  try {
    for (const [filename, rating] of [['fog.png', 'good'], ['mist.png', 'bad'], ['cut.png', 'bad']]) {
      const response = await fetch(`${base}/${work.id}/film/ingredients`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'image', filename, rating }) });
      expect(response.status).toBe(200);
    }
    await saveDraftBody(work.id, body);
    const bundle = await fetch(`${base}/${work.id}/film-bundle`);
    expect(bundle.status).toBe(200);
    const zip = Buffer.from(await bundle.arrayBuffer());
    expect(readFilmBundleArchive(zip).manifest.project.work.filmIngredientRatings).toEqual({ 'fog.png': 'good', 'mist.png': 'bad' });
    const form = new FormData();
    form.append('file', new Blob([zip]), 'film.zip');
    const response = await fetch(`${base}/import-film-bundle`, { method: 'POST', body: form });
    const { work: restored } = await response.json();
    expect(response.status).toBe(201);
    const opened = await (await fetch(`${base}/${restored.id}`)).json();
    const [fog, mist] = filmScript(opened.activeDraftBody).scenes[0].takes;
    expect(fog.filename).not.toBe(mist.filename);
    expect(opened.filmIngredientRatings).toEqual({ [fog.filename]: 'good', [mist.filename]: 'bad' });
  } finally { await closeLoopbackServer(server); }
});

it('chooses a poster for the library cover, falls back when its file is gone, clears, and carries it through a bundle', async () => {
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, 'slate.png'), 'fictional title slate');
  await writeFile(join(PATHS.images, 'poster.png'), 'fictional hero frame');
  await writeFile(join(PATHS.images, 'hero.png'), 'fictional take');
  const work = await createWork({ title: 'Fictional poster film', kind: 'screenplay' });
  await saveDraftBody(work.id, 'INT. ROOM\n[[SHOT s1 3s]]\n[[TAKE slate.png]]\n[[SHOT s2 3s]]\n[[TAKE hero.png]]\nSecond.');
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = body => fetch(`${base}/api/writers-room/works/${work.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const cover = async () => (await (await fetch(`${base}/api/writers-room/works`)).json()).find(item => item.id === work.id).film.poster;
  try {
    expect(await cover()).toBe('slate.png');
    expect((await patch({ posterFile: '../secret.png' })).status).toBe(400);
    expect((await patch({ posterFile: 'notes.txt' })).status).toBe(400);
    expect((await patch({ posterFile: 'poster.png' })).status).toBe(200);
    expect(await cover()).toBe('poster.png');
    const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'film.zip');
    const imported = (await (await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form })).json()).work;
    expect(imported.posterFile).toBeTruthy();
    expect(await (await fetch(`${base}/data/images/${imported.posterFile}`)).text()).toBe('fictional hero frame');
    await unlink(join(PATHS.images, 'poster.png'));
    expect(await cover()).toBe('slate.png');
    const withoutFile = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    expect(withoutFile.status).toBe(200);
    await writeFile(join(PATHS.images, 'poster.png'), 'fictional hero frame');
    expect(await cover()).toBe('poster.png');
    const cleared = await patch({ posterFile: '' });
    expect('posterFile' in await cleared.json()).toBe(false);
    expect(await cover()).toBe('slate.png');
  } finally { await closeLoopbackServer(server); }
});

it('carries a credits card\'s background picture through a bundle so the imported card can be edited', async () => {
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.images, 'credits-backdrop.png'), 'fictional credits backdrop');
  await writeFile(join(PATHS.images, 'credits-art.png'), 'fictional finished artwork');
  const work = await createWork({ title: 'Fictional credits film', kind: 'screenplay' });
  const credits = { enabled: true, title: 'The End', durationSec: 4, backgroundImageId: 'credits-backdrop.png' };
  const card = backgroundImageId => `[[CREDITS ${encodeURIComponent(JSON.stringify({ credits: { ...credits, backgroundImageId }, artworkImageId: null }))}]]`;
  // The earlier version names a picture that is already gone; that must not block the export.
  await saveDraftBody(work.id, `[[SHOT credits 4s]]\n${card('gone.png')}\n`);
  await snapshotDraft(work.id, { label: 'Revision' });
  const artCard = `[[CREDITS ${encodeURIComponent(JSON.stringify({ credits, artworkImageId: 'credits-art.png' }))}]]`;
  await saveDraftBody(work.id, `[[SHOT credits 4s]]\n${artCard}\n[[TAKE credits-art.png]]\n`);
  // Stand in for the card encoder; only loaded when the imported card is saved again.
  vi.doMock('../services/musicVideo/statsOutro.js', () => ({ renderStatsOutroClip: vi.fn(async () => {}) }));
  vi.doMock('../services/videoUpload.js', () => ({ saveUploadedGalleryVideoFile: vi.fn(async () => ({ filename: 'rerendered-card.mp4' })) }));
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const exported = await fetch(`${base}/api/writers-room/works/${work.id}/film-bundle`);
    expect(exported.status).toBe(200);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'film.zip');
    const imported = (await (await fetch(`${base}/api/writers-room/works/import-film-bundle`, { method: 'POST', body: form })).json()).work;
    const opened = await (await fetch(`${base}/api/writers-room/works/${imported.id}`)).json();
    const saved = filmScript(opened.activeDraftBody).scenes[0].creditsCard;
    const backdrop = saved.credits.backgroundImageId;
    expect(backdrop).not.toBe('credits-backdrop.png');
    expect(await readFile(join(PATHS.images, backdrop), 'utf8')).toBe('fictional credits backdrop');
    expect(await readFile(join(PATHS.images, saved.artworkImageId), 'utf8')).toBe('fictional finished artwork');
    expect(opened.activeDraftBody).toContain(`[[TAKE ${saved.artworkImageId}]]`);
    const draft = opened.drafts.find(item => item.id === opened.activeDraftVersionId);
    const edited = await saveFilmCreditsShot(imported.id, {
      baseDraft: { id: draft.id, contentHash: draft.contentHash }, shotId: 'credits',
      credits: { ...saved.credits, title: 'Fin' },
    });
    expect(filmScript(edited.work.activeDraftBody).scenes[0].creditsCard.credits).toMatchObject({ title: 'Fin', backgroundImageId: backdrop });
  } finally {
    vi.doUnmock('../services/musicVideo/statsOutro.js');
    vi.doUnmock('../services/videoUpload.js');
    await closeLoopbackServer(server);
  }
});

it('restores the reference pictures and end frame that shot settings name on another install', async () => {
  await Promise.all([PATHS.images, PATHS.imageRefs].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference');
  await writeFile(join(PATHS.images, 'pick-start.png'), 'fictional start');
  await writeFile(join(PATHS.images, 'pick-end.png'), 'fictional end');
  await writeFile(join(PATHS.images, 'pick-hero.png'), 'fictional hero');
  await writeFile(join(PATHS.imageRefs, 'pick-set.png'), 'fictional set');
  await writeFile(join(PATHS.images, 'unpicked.png'), 'fictional unpicked');
  const work = await createWork({ title: 'Fictional picks film', kind: 'screenplay' });
  await saveDraftBody(work.id, '[[SHOT s1 3s]]\n[[TAKE pick-start.png]]\n[[TAKE pick-end.png]]');
  const hero = { filename: 'pick-hero.png', name: 'Hero', role: 'character' };
  const set = { filename: 'pick-set.png', name: 'Station', role: 'set' };
  const gone = { filename: 'pick-gone.png', name: 'Lost case' };
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/writers-room/works`;
  try {
    const finished = await fetch(`${base}/${work.id}/versions/${work.activeDraftVersionId}/finishing`, { method: 'PUT',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: null,
        shots: { s1: { frameReferences: [set, hero, gone], clipReferences: [hero], endFrame: 'pick-end.png' } } }) });
    expect(finished.status).toBe(200);
    const exported = await fetch(`${base}/${work.id}/film-bundle`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const { manifest, bytesByHash } = readFilmBundleArchive(zip);
    expect(manifest.assets.map(asset => `${asset.area}/${asset.filename}`).filter(name => name.includes('pick')).sort())
      .toEqual(['imageRefs/pick-set.png', 'images/pick-end.png', 'images/pick-hero.png', 'images/pick-start.png']);
    expect(manifest.assets.some(asset => asset.filename === 'unpicked.png')).toBe(false);
    // Older importers only accept media they can account for: takes, or the retained list.
    expect(manifest.project.work.filmBundle.media.map(item => item.localFilename).sort()).toEqual(['pick-hero.png', 'pick-set.png']);
    // Bundles from before the retained list named these pictures still validate.
    const earlier = structuredClone(manifest);
    delete earlier.project.work.filmBundle;
    expect(() => planFilmBundleImport(writeFilmBundleArchive(earlier, bytesByHash))).not.toThrow();
    // Another install has none of the source files.
    await Promise.all(['pick-start.png', 'pick-end.png', 'pick-hero.png'].map(name => unlink(join(PATHS.images, name))));
    await unlink(join(PATHS.imageRefs, 'pick-set.png'));
    const form = new FormData();
    form.append('file', new Blob([zip]), 'film.zip');
    const imported = await fetch(`${base}/import-film-bundle`, { method: 'POST', body: form });
    const result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    const shot = result.work.drafts[0].finishing.shots.s1;
    expect(shot.frameReferences).toEqual([expect.objectContaining({ name: 'Station', role: 'set' }), expect.objectContaining({ name: 'Hero' }), gone]);
    expect(await readFile(join(PATHS.imageRefs, shot.frameReferences[0].filename), 'utf8')).toBe('fictional set');
    expect(await readFile(join(PATHS.images, shot.frameReferences[1].filename), 'utf8')).toBe('fictional hero');
    expect(shot.clipReferences).toEqual([shot.frameReferences[1]]);
    expect(await readFile(join(PATHS.images, shot.endFrame), 'utf8')).toBe('fictional end');
    const body = (await (await fetch(`${base}/${result.work.id}`)).json()).activeDraftBody;
    expect(body).toContain(`[[TAKE ${shot.endFrame}]]`);
    expect((await fetch(`${base}/${result.work.id}/film-bundle`)).status).toBe(200);
  } finally { await closeLoopbackServer(server); }
});

it('gives an imported clip take one Media History row, so the imported film can be cut', async () => {
  await Promise.all([PATHS.images, PATHS.videos].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(PATHS.images, 'reference.png'), 'fictional reference');
  await writeFile(join(PATHS.videos, 'clip-take.mp4'), 'fictional clip take');
  const work = await createWork({ title: 'Fictional clip film', kind: 'screenplay' });
  await saveDraftBody(work.id, '[[SHOT s1 3s]]\n[[TAKE clip-take.mp4]]\n');
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/writers-room/works`;
  try {
    const zip = await (await fetch(`${base}/${work.id}/film-bundle`)).arrayBuffer();
    const importBundle = async () => {
      const form = new FormData();
      form.append('file', new Blob([zip]), 'film.zip');
      const response = await fetch(`${base}/import-film-bundle`, { method: 'POST', body: form });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(201);
      return (await fetch(`${base}/${result.work.id}`)).json();
    };
    const imported = await importBundle();
    await importBundle();
    const [take] = filmScript(imported.activeDraftBody).scenes[0].takes;
    const rows = (await readHistorySnapshot()).filter(row => row.filename === take.filename);
    expect(rows).toEqual([expect.objectContaining({ id: take.filename.replace(/\.mp4$/, ''), durationSec: 4, fps: 24, width: 640, modelId: 'film-bundle', prompt: '' })]);
    const draft = imported.drafts.find(item => item.id === imported.activeDraftVersionId);
    const cut = await fetch(`${base}/${imported.id}/film-chapter-cut`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'film', draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: null }) });
    expect(cut.status, await cut.clone().text()).toBe(201);
  } finally { await closeLoopbackServer(server); }
});

it('keeps one row, under the filename id, for a take that is also a collection video', async () => {
  const published = new Map([['videos\u0000source.mp4', { filename: 'film-shared.mp4' }]]);
  const publish = () => publishFilmBundleVideoHistory([{ id: 'source-row', filename: 'source.mp4', prompt: 'fictional prompt' }],
    published, () => 'minted-id', '2000-01-01T00:00:00.000Z', ['film-shared.mp4']);
  expect(await publish()).toEqual(new Map([['source-row', 'film-shared']]));
  expect(await publish()).toEqual(new Map([['source-row', 'film-shared']]));
  expect((await readHistorySnapshot()).filter(row => row.filename === 'film-shared.mp4'))
    .toEqual([expect.objectContaining({ id: 'film-shared', prompt: 'fictional prompt', numFrames: 96 })]);
});

it('refuses to reuse a collection video row that was changed after import', async () => {
  const published = new Map([['videos\u0000source.mp4', { filename: 'film-collected.mp4' }]]);
  const publish = () => publishFilmBundleVideoHistory([{ id: 'source-row', filename: 'source.mp4', prompt: 'fictional prompt' }],
    published, () => 'collected-id', '2000-01-01T00:00:00.000Z');
  await publish();
  await mutateVideoHistory(rows => rows.map(row => row.id === 'collected-id' ? { ...row, prompt: 'changed prompt' } : row), { stampOrigin: false });
  const before = await readHistorySnapshot();
  await expect(publish()).rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CONFLICT' });
  expect(await readHistorySnapshot()).toEqual(before);
});

it('keeps a kept start kept after its clip and still are renamed', () => {
  const shot = { sceneId: 's1', startSec: 0, endSec: 3, takes: [{ filename: 'clip.mp4', video: true }, { filename: 'still.png', video: false }] };
  const kept = filmStartSignature(filmStartInputs(shot, { shots: {} }));
  const rename = filename => `film-${filename}`;
  const renamed = renameFilmFinishingPictures({ shots: { s1: { keptStart: kept }, s2: { keptStart: 'not a signature' } } }, rename);
  const inputs = filmStartInputs({ ...shot, takes: shot.takes.map(take => ({ ...take, filename: rename(take.filename) })) }, renamed);
  expect([inputs.clip, inputs.still]).toEqual(['film-clip.mp4', 'film-still.png']);
  expect(inputs.keptStart).toBe(filmStartSignature(inputs));
  expect(renamed.shots.s2.keptStart).toBe('not a signature');
});
