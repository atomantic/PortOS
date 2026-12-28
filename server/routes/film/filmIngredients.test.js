import { afterAll, it, expect, vi } from 'vitest';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-film-ingredients-' });
vi.mock('../../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../../lib/paths.js', async original => makeProxy(await original()));
vi.mock('../../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
const sources = vi.hoisted(() => ({ links: new Map(), media: new Map(), jobs: [] }));
vi.mock('../../services/catalogDB/refs.js', async original => ({
  ...await original(), listIngredientsForRef: async (kind, id) => kind === 'work' ? sources.links.get(id) ?? [] : [],
}));
vi.mock('../../services/catalogDB/media.js', async original => ({
  ...await original(), listMediaForIngredients: async ids => new Map(ids.map(id => [id, sources.media.get(id)])),
}));
vi.mock('../../services/mediaJobQueue/index.js', () => ({ listJobs: () => sources.jobs }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { createWork, getWorkForEditor, ensureWorkMediaCollection, saveDraftBody, snapshotDraft } = await import('../../services/writersRoom/local.js');
const { writersRoomEvents } = await import('../../services/writersRoomEvents.js');
const { wrDraftPath } = await import('../../services/writersRoom/_shared.js');
const { addItem } = await import('../../services/mediaCollections/collectionEdits.js');
const { recordRenderSpend } = await import('../../services/musicVideo/render/renderSpendStore.js');
const { default: filmRoutes } = await import('./filmWork.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', filmRoutes);
app.use(errorMiddleware);
afterAll(cleanup);

const film = body => createWork({ title: 'Example film', kind: 'screenplay', body });
const url = work => `/api/writers-room/works/${work.id}/film/ingredients`;
const list = async work => {
  const result = await request(app).get(url(work));
  expect(result.status, result.body.error).toBe(200);
  return result.body;
};
const vote = (work, filename, rating, kind = 'video') => request(app).patch(url(work)).send({ kind, filename, rating });

it('deduplicates versions, linked clips, frame sources, a work collection and completed renders, without leaking private history', async () => {
  const work = await film('INT. HALL\n[[SHOT a 3s]]\n[[TAKE old.mov]]\n[[TAKE frame.png]]');
  await snapshotDraft(work.id, { label: 'Revision' });
  await saveDraftBody(work.id, 'INT. HALL\n[[SHOT a 3s]]\n[[TAKE hall.mp4]]\n[[TAKE frame.png | day | rejected]]');
  const group = (id, role = 'film-ingredients') => ({ ingredient: { id }, role });
  sources.links.set(work.id, [group('reel'), group('other'), group('cast', 'reference')]);
  sources.media.set('reel', [
    { kind: 'reference', mediaKey: 'frame.png', role: 'Still', library: { tags: ['Day'] } },
    { kind: 'video', mediaKey: 'alternate.webm', role: 'Raw', caption: 'Earlier angle' },
    { kind: 'video', mediaKey: 'clip-id', role: 'Imported' },
    { kind: 'video', mediaKey: 'absent' },
    { kind: 'video', mediaKey: '../unsafe.mp4' },
    { kind: 'audio', mediaKey: 'wrong.png' },
  ]);
  sources.media.set('other', [{ kind: 'portrait', mediaKey: 'frame.png', library: { tags: ['Day', 'Light'] } }]);
  sources.media.set('cast', [{ kind: 'portrait', mediaKey: 'unrelated.png' }]);
  const collection = await ensureWorkMediaCollection(work.id);
  await addItem(collection.id, { kind: 'video', ref: 'collection-id' });
  await addItem(collection.id, { kind: 'image', ref: 'extra.jpeg' });
  await writeFile(join(PATHS.data, 'video-history.json'), JSON.stringify([
    { id: 'clip-id', filename: 'hall.mp4', thumbnail: 'alternate.jpg', prompt: 'private' },
    { id: 'collection-id', filename: 'from-collection.mp4', thumbnail: '../invalid.jpg' },
    { id: 'unrelated', filename: 'outsider.mp4' },
    { id: 'render-id', filename: 'job.mp4' },
  ]));
  sources.jobs = [
    { id: 'recent', kind: 'image', status: 'completed', result: { filename: 'recent.png' }, params: { filmShot: { workId: work.id } } },
    { id: 'other', kind: 'image', status: 'completed', result: { filename: 'unrelated.png' }, params: { filmShot: { workId: 'wr-work-9' } } },
  ];
  await recordRenderSpend({ id: 'job-1', projectId: `film:${work.id}`, entryKind: 'render', mediaKind: 'video', assetId: 'render-id' });

  const data = await list(work);
  expect(data).toMatchObject({ ingredientIds: ['reel', 'other'], mediaCollectionId: collection.id, pendingDrafts: false, missingVideos: 1 });
  expect(data.items.map(x => x.filename).sort()).toEqual(['alternate.webm', 'extra.jpeg', 'frame.png', 'from-collection.mp4', 'hall.mp4', 'job.mp4', 'old.mov', 'recent.png']);
  expect(data.items.find(item => item.filename === 'hall.mp4')).toEqual({ kind: 'video', filename: 'hall.mp4', rating: null, assetId: 'clip-id', thumbnail: 'alternate.jpg', tags: ['Imported'] });
  expect(data.items.find(item => item.filename === 'from-collection.mp4')).not.toHaveProperty('thumbnail');
  expect(data.items.find(item => item.filename === 'frame.png')).toMatchObject({ tags: ['Still', 'Day', 'Light'], kind: 'image' });
  expect(data.items.find(item => item.filename === 'alternate.webm')).toMatchObject({ caption: 'Earlier angle', tags: ['Raw'] });
  expect((await vote(work, 'alternate.webm', 'bad')).status).toBe(200);
  expect((await vote(work, 'old.mov', 'good')).status).toBe(200);
  expect((await vote(work, 'outsider.mp4', 'good')).status).toBe(404);
  expect((await vote(work, 'unrelated.png', 'good', 'image')).status).toBe(404);
});

it('serializes ratings per film, survives reload and restores without changing the cut or voting on shared source media', async () => {
  const body = 'INT. HALL\n[[SHOT a 3s]]\n[[TAKE same.mp4 | same | approved]]\n[[TAKE frame.png]]';
  const work = await film(body);
  const copy = await film(body);
  const changed = vi.fn();
  writersRoomEvents.on('work-changed', changed);
  try {
    const [a, b] = await Promise.all([vote(work, 'same.mp4', 'bad'), vote(work, 'frame.png', 'good', 'image')]);
    expect(a.body).toEqual({ kind: 'video', filename: 'same.mp4', rating: 'bad' });
    expect(b.body).toEqual({ kind: 'image', filename: 'frame.png', rating: 'good' });
    expect((await getWorkForEditor(work.id)).activeDraftBody).toBe(body);
    expect((await list(work)).items.map(item => item.rating)).toEqual(['bad', 'good']);
    expect((await list(copy)).items.every(item => item.rating === null)).toBe(true);
    expect((await vote(work, 'same.mp4', null)).status).toBe(200);
    expect((await list(work)).items.map(item => item.rating)).toEqual([null, 'good']);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledWith({ workId: work.id, draftId: null, part: 'ingredients' });
    expect((await vote(work, 'frame.png', null, 'image')).status).toBe(200);
    expect((await getWorkForEditor(work.id)).filmIngredientRatings).toBeUndefined();
  } finally { writersRoomEvents.off('work-changed', changed); }
});

it('discloses pending drafts without blocking review of known files and refuses malformed or unrelated votes', async () => {
  const work = await film('INT. STAIR\n[[SHOT a 3s]]\n[[TAKE prior.mp4]]');
  await snapshotDraft(work.id, { label: 'Revision' });
  await saveDraftBody(work.id, 'INT. STAIR\n[[SHOT a 3s]]\n[[TAKE known.mp4]]');
  await unlink(wrDraftPath(work.id, work.activeDraftVersionId));
  expect(await list(work)).toMatchObject({ items: [{ filename: 'known.mp4' }], pendingDrafts: true, mediaCollectionId: null });
  expect((await vote(work, 'known.mp4', 'bad')).status).toBe(200);
  expect((await vote(work, 'prior.mp4', 'good')).status).toBe(409);
  for (const [name, rating, kind] of [['../prior.mp4', 'bad'], ['known.mp4', 'bad', 'image'], ['known.mp4', 'reject']]) {
    expect((await vote(work, name, rating, kind)).status).toBe(400);
  }
  expect((await request(app).get(`${url(work)}?other=true`)).status).toBe(400);
  expect((await request(app).get(url({ id: 'wr-work-000' }))).status).toBe(404);
});

it('also reviews a short story opened in Film', async () => {
  const story = await createWork({ title: 'Short story', body: 'INT. ROOM\n[[SHOT a 3s]]\n[[TAKE scene.mp4]]' });
  expect((await vote(story, 'scene.mp4', 'good')).status).toBe(200);
  expect((await list(story)).items).toEqual([{ filename: 'scene.mp4', kind: 'video', rating: 'good' }]);
});

it('retains rated renders after their jobs expire, without listing deleted images or permitting votes on unrelated files', async () => {
  const work = await film('');
  await mkdir(PATHS.images, { recursive: true });
  const names = ['keep.png', 'gone.png'];
  for (const name of [...names, 'unrelated.png']) await writeFile(join(PATHS.images, name), 'fictional frame');
  sources.jobs = names.map(filename => ({ kind: 'image', status: 'completed', result: { filename }, params: { filmShot: { workId: work.id } } }));
  for (const name of names) expect((await vote(work, name, 'bad', 'image')).status).toBe(200);
  sources.jobs = [];
  await unlink(join(PATHS.images, 'gone.png'));
  expect((await list(work)).items).toEqual([{ filename: 'keep.png', kind: 'image', rating: 'bad' }]);
  expect((await vote(work, 'unrelated.png', 'good', 'image')).status).toBe(404);
  expect((await vote(work, 'keep.png', null, 'image')).status).toBe(200);
  expect((await list(work)).items).toEqual([{ filename: 'keep.png', kind: 'image', rating: null }]);
  // One machine lacking the image must not clear another machine's decision.
  expect((await getWorkForEditor(work.id)).filmIngredientRatings).toEqual({ 'keep.png': null, 'gone.png': 'bad' });
});
