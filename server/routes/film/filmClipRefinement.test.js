import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { PATHS } from '../../lib/fileUtils.js';

const state = vi.hoisted(() => ({ enqueue: vi.fn(), verify: vi.fn(), jobs: [], settings: {} }));
// Script extraction reads catalog links; answer that there are none.
vi.mock('../../lib/db.js', async (load) => (await import('../../lib/mockPathsDataRoot.js')).mockEmptyDatabase(await load()));
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-refine-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-refine-') }));
vi.mock('../../services/settings.js', () => ({ getSettings: async () => state.settings }));
vi.mock('../../services/videoGen/history.js', async (original) => ({
  ...await original(),
  getHistoryItem: async (id) => (id === 'take-1' ? { id, filename: 'take-1.mp4', durationSec: 4 } : null),
  readHistorySnapshot: async () => [{ id: 'renamed-id', filename: 'renamed.mov', durationSec: 6 }],
}));
// The fake provider: no ffprobe and no queue. The real request builder still composes the preview's prompt.
vi.mock('../../services/videoGen/fal.js', async (original) => ({ ...await original(), verifyFalRefinementSource: state.verify }));
vi.mock('../../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), enqueueJob: state.enqueue, listJobs: () => state.jobs,
}));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);
afterAll(() => rm(lazyTempDataRoot('portos-film-refine-'), { recursive: true, force: true }));

const SCRIPT = [
  'INT. KITCHEN - NIGHT',
  '[[SHOT K1 4s | Close on the cook]]', '[[TAKE still.png | Image Gen still | approved]]', '[[TAKE take-1.mp4 | Clip 1]]', 'She tastes the soup.',
  '[[SHOT K2 6s]]', '[[TAKE renamed.mov | Imported clip]]', 'Steam rises.',
].join('\n');

async function film(script = SCRIPT) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Kitchen', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: script });
  return work.id;
}
const base = (workId, shotId = 'K1') => `/api/writers-room/works/${workId}/film/shots/${shotId}/refine`;
const lighting = { change: 'Warm the window light behind her', where: 'the back wall', when: 'from the first frame' };

beforeEach(async () => {
  vi.clearAllMocks();
  state.jobs = [];
  state.settings = { videoGen: { fal: { apiKey: 'test-key' } } };
  state.enqueue.mockResolvedValue({ jobId: 'refine-job' });
  state.verify.mockResolvedValue({ durationSec: 4 });
  await mkdir(PATHS.images, { recursive: true });
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(join(PATHS.images, 'still.png'), 'png');
  await writeFile(join(PATHS.videos, 'take-1.mp4'), 'mp4');
  await writeFile(join(PATHS.videos, 'renamed.mov'), 'mov');
});

it('offers the draft identity, the models and the shot stills, then previews without queuing', async () => {
  const workId = await film();
  const options = await request(app).get(`${base(workId)}?source=take-1.mp4`);
  expect(options.status).toBe(200);
  expect(options.body).toMatchObject({ source: { id: 'take-1', filename: 'take-1.mp4', duration: 4 }, references: [{ id: 'still.png', label: 'Image Gen still' }] });
  expect(options.body.models.map((model) => model.id)).toEqual(['gemini', 'fal-kling-o3', 'fal']);
  const body = { ...options.body.draft, source: 'take-1.mp4', backend: 'fal-kling-o3', intent: 'lighting', lighting };
  const dry = await request(app).post(`${base(workId)}/preview`).send(body);
  expect(dry.status).toBe(200);
  expect(dry.body).toMatchObject({ dryRun: true, intent: 'lighting', attachments: [{ kind: 'video', filename: 'take-1.mp4' }], blockers: [], cost: { priced: true } });
  expect(dry.body.prompt).toContain('Where: the back wall.');
  expect(dry.body.source.revision).toBe(options.body.revision);
  expect(state.enqueue).not.toHaveBeenCalled();

  const sent = await request(app).post(base(workId)).send({ ...body, expectedSourceRevision: dry.body.source.revision });
  expect(sent.status).toBe(202);
  expect(state.enqueue).toHaveBeenCalledExactlyOnceWith({
    kind: 'video',
    params: {
      mode: 'fal', modelId: 'fal-ai/kling-video/o3/pro/video-to-video/edit', prompt: dry.body.prompt,
      sourceVideoPath: join(PATHS.videos, 'take-1.mp4'), castReferences: [],
      refinement: { sourceId: 'take-1', sourceFilename: 'take-1.mp4', intent: 'lighting' },
      filmShot: { workId, draftId: options.body.draft.draftVersionId, shotId: 'K1', expected: { refinedFrom: 'take-1.mp4' } },
    },
  });
  expect(sent.body).toMatchObject({ shotId: 'K1', job: { jobId: 'refine-job' } });
});

it('sends a picked still only on request, finds a take whose file is not its history id, and waits for an unpriced go-ahead', async () => {
  const workId = await film();
  const { draft } = (await request(app).get(`${base(workId)}?source=take-1.mp4`)).body;
  const free = { ...draft, source: 'take-1.mp4', backend: 'gemini', prompt: 'Match the still.', referenceImages: ['still.png'] };
  const dry = await request(app).post(`${base(workId)}/preview`).send(free);
  expect(dry.body.attachments.map((item) => item.id ?? item.filename)).toEqual(['take-1.mp4', 'still.png']);
  expect((await request(app).post(base(workId)).send(free)).status).toBe(202);
  expect(state.enqueue.mock.calls[0][0].params.castReferences).toEqual([{ path: join(PATHS.images, 'still.png'), label: 'Image Gen still' }]);

  const seedance = { ...draft, source: 'renamed.mov', backend: 'fal', prompt: 'Cooler light.' };
  const unpriced = await request(app).post(`${base(workId, 'K2')}/preview`).send(seedance);
  expect(unpriced.body.source).toMatchObject({ id: 'renamed-id', filename: 'renamed.mov' });
  expect(unpriced.body.blockers.map((item) => item.code)).toEqual(['CLIP_REFINEMENT_PRICE_UNKNOWN']);
  const refused = await request(app).post(base(workId, 'K2')).send(seedance);
  expect([refused.status, refused.body.code]).toEqual([409, 'CLIP_REFINEMENT_PRICE_UNKNOWN']);
  expect((await request(app).post(base(workId, 'K2')).send({ ...seedance, acceptUnpriced: true })).status).toBe(202);
});

it('offers the pictures saved on the shot and sends any gallery picture or board pin named', async () => {
  const workId = await film();
  await writeFile(join(PATHS.images, 'lantern.png'), 'png');
  await writeFile(join(PATHS.images, 'mood.png'), 'png');
  await mkdir(PATHS.imageRefs, { recursive: true });
  await writeFile(join(PATHS.imageRefs, 'pin.png'), 'png');
  const { draft } = (await request(app).get(`${base(workId)}?source=take-1.mp4`)).body;
  const saved = await request(app).put(`/api/writers-room/works/${workId}/versions/${draft.draftVersionId}/finishing`)
    .send({ baseRevision: null, shots: { K1: { clipReferences: [{ filename: 'lantern.png', name: 'Brass lantern', role: 'prop' }] } } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const { references } = (await request(app).get(`${base(workId)}?source=take-1.mp4`)).body;
  expect(references).toEqual([
    { id: 'still.png', imageId: 'still.png', label: 'Image Gen still' }, { id: 'lantern.png', imageId: 'lantern.png', label: 'Brass lantern', role: 'prop' },
  ]);
  const sent = await request(app).post(base(workId)).send({ ...draft, source: 'take-1.mp4', backend: 'gemini', prompt: 'Add the lantern.', referenceImages: ['lantern.png', 'mood.png', 'pin.png'] });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  expect(state.enqueue.mock.calls[0][0].params.castReferences).toEqual([
    { path: join(PATHS.images, 'lantern.png'), label: 'Brass lantern' }, { path: join(PATHS.images, 'mood.png'), label: 'mood.png' },
    { path: join(PATHS.imageRefs, 'pin.png'), label: 'pin.png' },
  ]);
});

it('refuses a stale draft, a take that is not on the shot, a picture that is gone and a disabled backend', async () => {
  const workId = await film();
  const { draft } = (await request(app).get(`${base(workId)}?source=take-1.mp4`)).body;
  const body = { ...draft, source: 'take-1.mp4', backend: 'gemini', prompt: 'Relight.' };
  const wrongShot = await request(app).post(`${base(workId, 'K2')}/preview`).send(body);
  expect(wrongShot.status).toBe(404);
  expect((await request(app).post(`${base(workId, 'K2')}/preview`).send({ ...body, source: 'renamed.mov', referenceImages: ['gone.png'] })).body.code)
    .toBe('CLIP_REFINEMENT_REFERENCE_UNAVAILABLE');
  state.settings = {};
  expect((await request(app).post(base(workId)).send({ ...body, backend: 'fal' })).body.code).toBe('VIDEO_BACKEND_UNAVAILABLE');
  state.settings = { videoGen: { fal: { apiKey: 'test-key' } } };

  await request(app).put(`/api/writers-room/works/${workId}/draft`).send({ body: `${SCRIPT}\nA spoon falls.` });
  for (const path of [`${base(workId)}/preview`, base(workId)]) {
    const stale = await request(app).post(path).send(body);
    expect([stale.status, stale.body.code]).toEqual([409, 'FILM_STILLS_STALE']);
  }
  expect(state.enqueue).not.toHaveBeenCalled();
});
