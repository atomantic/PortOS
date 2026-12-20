import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('portos-film-chapter-cut-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
vi.mock('../../services/videoGen/history.js', async importOriginal => ({ ...await importOriginal(), loadHistory: async () => [] }));

const { default: router } = await import('../writersRoom.js');
const { default: timelineRouter } = await import('../videoTimeline.js');
const { filmLookPreset } = await import('../../lib/film/filmLook.js');
const { getProject, loadProjects } = await import('../../services/videoTimeline/local.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use('/api/video-timeline', timelineRouter);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

it('creates complete independent timeline projects for chapter and whole film using the saved revision', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n'
    + '[[CHAPTER second | Second]]\nEXT. FIELD\n[[SHOT b 3s]]\n[[TAKE b.png]]\nRun.';
  const saved = await request(app).put(`${base}/draft`).send({ body });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  const cut = (scope) => request(app).post(`${base}/film-chapter-cut`).send({ ...input, ...scope });
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  expect((await cut({ target: 'film' })).status).toBe(404);
  expect(await loadProjects()).toEqual([]);
  await writeFile(join(ROOT(), 'images', 'b.png'), 'fixture');
  const chapter = await cut({ target: 'chapter', chapterId: 'second' });
  const film = await cut({ target: 'film' });
  expect(chapter.status).toBe(201);
  expect(film.status).toBe(201);
  expect(await getProject(chapter.body.id)).toMatchObject({ name: 'Example Film · Second', segments: [{ assetFile: 'b.png', durationSec: 3 }] });
  expect(await getProject(film.body.id)).toMatchObject({ name: 'Example Film · Full film',
    segments: [{ assetFile: 'a.png', durationSec: 2 }, { assetFile: 'b.png', durationSec: 3 }] });
  expect((await cut({ target: 'film', contentHash: '0'.repeat(64) })).status).toBe(409);
  expect(await loadProjects()).toHaveLength(2);
  expect((await request(app).get(base)).body.activeDraftBody).toBe(body);
});

it('copies the Film Look onto the prepared cut and Remove clears it from that timeline only', async () => {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Graded Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const body = '[[CHAPTER first | First]]\nINT. ROOM\n[[SHOT a 2s]]\n[[TAKE a.png]]\nWait.\n'
    + '[[CHAPTER second | Second]]\nEXT. FIELD\n[[SHOT b 3s]]\n[[TAKE b.png]]\nRun.';
  const saved = await request(app).put(`${base}/draft`).send({ body });
  const revision = saved.body.drafts.find(draft => draft.id === saved.body.activeDraftVersionId);
  await mkdir(join(ROOT(), 'images'), { recursive: true });
  await writeFile(join(ROOT(), 'images', 'a.png'), 'fixture');
  await writeFile(join(ROOT(), 'images', 'b.png'), 'fixture');
  const look = filmLookPreset('kodak-double-x');
  const shotLook = filmLookPreset('polaroid');
  const finishing = await request(app).put(`${base}/versions/${revision.id}/finishing`)
    .send({ baseRevision: null, filmLook: look, shots: { b: { filmLook: shotLook } } });
  expect(finishing.status).toBe(200);
  const input = { draftId: revision.id, contentHash: revision.contentHash, soundtrackRevision: null };
  const cut = await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'chapter', chapterId: 'second' });
  expect(cut.status).toBe(201);
  const expected = { filmLook: look };
  const prepared = (await request(app).get(`/api/video-timeline/projects/${cut.body.id}`)).body;
  expect(prepared.finishing).toEqual(expected);
  expect(prepared.segments.map(segment => segment.filmLook)).toEqual([shotLook]);
  const other = (await request(app).post(`${base}/film-chapter-cut`).send({ ...input, target: 'film' })).body;

  const removed = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`)
    .send({ finishing: null, expectedUpdatedAt: cut.body.updatedAt });
  expect(removed.status).toBe(200);
  expect(removed.body).not.toHaveProperty('finishing');
  expect(await getProject(cut.body.id)).not.toHaveProperty('finishing');
  expect((await getProject(other.id)).finishing.filmLook).toEqual(look);
  // Undo puts the same finishing back; a malformed look is refused.
  const restored = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`).send({ finishing: expected });
  expect(restored.body.finishing).toEqual(expected);
  const bad = await request(app).patch(`/api/video-timeline/projects/${cut.body.id}`)
    .send({ finishing: { filmLook: { grain: 99 }, scenes: [] } });
  expect(bad.status).toBe(400);
});
