import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { atomicWrite, PATHS } from '../../lib/fileUtils.js';

const state = vi.hoisted(() => ({ submit: vi.fn(), preview: vi.fn(), room: vi.fn(), query: vi.fn(), jobs: [], settings: {}, linked: [] }));
// Keep Writers Room on disk and exercise the real ledger reader against fixture rows.
vi.mock('../../lib/pgFileFacade.js', async (original) => ({ ...await original(), isFileBackend: () => false }));
vi.mock('../../lib/db.js', async (original) => ({ ...await original(), query: state.query }));
vi.mock('../../services/continuityAudit/ledger.js', async (original) => {
  const actual = await original();
  return { ...actual, loadContinuityScope: vi.fn(actual.loadContinuityScope) };
});
vi.mock('../../services/writersRoom/workManifest.js', async (original) => {
  const actual = await original();
  return { ...actual, getWorkWithBody: vi.fn(actual.getWorkWithBody) };
});
// Both modules: the gallery resolver reads `paths.js`, the stores read `fileUtils.js`.
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-shot-tests-') }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-shot-tests-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
// The Film Cast tab's links live in Postgres; a test names them directly.
vi.mock('../../services/catalog/catalogDB.js', async (original) => ({
  ...await original(), listIngredientsForRef: async () => state.linked,
}));
vi.mock('../../services/settings.js', () => ({ getSettings: async () => state.settings }));
vi.mock('../../services/videoGen/submitJob.js', () => ({ submitVideoGenJob: state.submit }));
vi.mock('../../services/videoGen/promptPreview.js', () => ({ previewVideoPrompt: state.preview }));
// The install's local catalog depends on the host platform; the batch only needs a model that starts from a still.
vi.mock('../../lib/mediaModels.js', async (original) => ({
  ...await original(), getVideoModels: () => [{ id: 'ltx23_unified', name: 'Example local model', supportedModes: ['text', 'image'] }],
}));
vi.mock('../../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), assertMediaQueueRoom: state.room, enqueueJob: async () => ({ jobId: 'retry-job' }), listJobs: ({ kind } = {}) => state.jobs.filter(job => !kind || job.kind === kind),
  cancelQueuedJobs: async ({ kind, match }) => {
    const waiting = state.jobs.filter(job => job.status === 'queued' && (!kind || job.kind === kind) && (!match || match(job)));
    waiting.forEach((job) => { job.status = 'canceled'; });
    return { canceled: waiting.length };
  },
}));

state.settings = {};
const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { loadContinuityScope } = await import('../../services/continuityAudit/ledger.js');
const { getWorkWithBody } = await import('../../services/writersRoom/workManifest.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-film-shot-tests-'), { recursive: true, force: true }));

const LOCAL = 'ltx23_unified';
// Six timed shots: A1 and A2 are approved stills waiting for a clip, A3 already has a clip, A4's still is
// rejected, A5 has a clip rendering and B1 has an approved still the gallery lost.
const SCRIPT = [
  'INT. LIGHTHOUSE - NIGHT',
  '[[SHOT A1 4s | Keeper approaches the door and hands the bag over, rear three-quarter, her body behind his]]', '[[TAKE lamp.png | Image Gen still | approved]]', 'The lamp turns.',
  '[[SHOT A2 3s | Close on the keeper]]', '[[TAKE keeper.png | Image Gen still | approved]]', 'MARA', 'Who rang the bell?',
  '[[SHOT A3 2s]]', '[[TAKE stairs.png | Image Gen still | approved]]', '[[TAKE stairs.mp4 | Video Gen clip]]', 'Footsteps below.',
  '[[SHOT A4 5s]]', '[[TAKE rain.png | Image Gen still | rejected]]', 'Rain on the glass.',
  '[[SHOT A5 6s | Boat in the fog]]', '[[TAKE boat.png | Image Gen still | approved]]', 'A hull slides past.',
  'EXT. PIER - DAWN',
  '[[SHOT B1 4s]]', '[[TAKE gone.png | Image Gen still | approved]]', 'Gulls.',
].join('\n');

async function screenplay({ script = SCRIPT, frame } = {}) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Light', kind: 'screenplay' })).body;
  await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: script });
  if (frame) {
    const current = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    await request(app).put(`/api/writers-room/works/${work.id}/versions/${current.activeDraftVersionId}/finishing`).send({ baseRevision: null, frame });
  }
  const saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
  return { workId: work.id, snapshot: { draftVersionId: draft.id, expectedContentHash: draft.contentHash, lane: 'local', model: LOCAL } };
}


const url = (workId, path = '') => `/api/writers-room/works/${workId}/film/shot-tests${path}`;
const clipTest = (snapshot, extra = {}) => ({
  ...snapshot, shotId: 'A1', condition: 'The approach, the handoff and his reaction are visible.', ...extra,
});

beforeEach(async () => {
  vi.clearAllMocks();
  state.jobs = [];
  state.settings = {};
  state.linked = [];
  state.query.mockResolvedValue({ rows: [] });
  await mkdir(PATHS.images, { recursive: true });
  for (const file of ['lamp', 'keeper', 'stairs', 'rain', 'boat']) await writeFile(join(PATHS.images, `${file}.png`), 'png');
  let next = 0;
  state.submit.mockImplementation(async () => ({ jobId: `clip-job-${++next}` }));
  state.preview.mockImplementation(async (body) => ({ backend: body.backend, sentPrompt: body.prompt, sentNegativePrompt: null }));
});

describe('Film shot tests', () => {
  it('suggests the shot whose description shows the risk and explains why', async () => {
    const { workId, snapshot } = await screenplay();
    const { draftVersionId, expectedContentHash } = snapshot;
    const res = await request(app).post(url(workId, '/suggest')).send({ draftVersionId, expectedContentHash });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.suggestion).toMatchObject({ shotId: 'A1' });
    expect(res.body.suggestion.reasons).toContain('a prop changing hands');
  });

  it('previews a motion test as one clip with its price, dependents and fallback, queueing nothing', async () => {
    const { workId, snapshot } = await screenplay();
    const res = await request(app).post(url(workId, '/preview')).send(clipTest(snapshot, { batchShotIds: ['A1', 'A2'], productionModel: 'other-model' }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ route: 'clip', count: 1, estimateUsd: 0, evidenceFor: 'rehearsal', dependents: ['A2'] });
    expect(res.body.spec.requirements.map((r) => r.id)).toEqual(['approach', 'handoff', 'reaction']);
    expect(res.body.fallback).toMatch(/inconclusive/);
    expect(loadContinuityScope).not.toHaveBeenCalled();
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('plans a layout-only test as a still', async () => {
    const { workId, snapshot } = await screenplay();
    state.settings = { imageGen: { mode: 'codex', codex: { enabled: true } } };
    const res = await request(app).post(url(workId, '/preview')).send({ ...snapshot, shotId: 'A2', condition: 'Seen from behind, the bag sits on the left shoulder.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ route: 'still', count: 1, evidenceFor: 'production-model' });
    expect(state.submit).not.toHaveBeenCalled();
  });

  it('queues only the requested shot, once, and refuses a second submit while it renders', async () => {
    const { workId, snapshot } = await screenplay();
    const first = await request(app).post(url(workId)).send(clipTest(snapshot));
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    expect(first.body.jobs).toEqual([{ jobId: 'clip-job-1', shotId: 'A1' }]);
    expect(loadContinuityScope).not.toHaveBeenCalled();
    expect(state.submit).toHaveBeenCalledTimes(1);
    expect(state.submit.mock.calls[0][0].filmShot.shotId).toBe('A1');
    state.jobs = [{ id: 'clip-job-1', kind: 'video', status: 'running', params: { filmShot: { workId, draftId: snapshot.draftVersionId, shotId: 'A1' } } }];
    const again = await request(app).post(url(workId)).send(clipTest(snapshot));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('FILM_SHOT_TEST_RENDERING');
    expect(state.submit).toHaveBeenCalledTimes(1);
  });

  it('retries a failed test as that one shot only', async () => {
    const { workId, snapshot } = await screenplay();
    await request(app).post(url(workId)).send(clipTest(snapshot));
    state.jobs = [{ id: 'clip-job-1', kind: 'video', status: 'failed', completedAt: '2026-12-01T09:30:00.000Z', params: { filmShot: { workId, draftId: snapshot.draftVersionId, shotId: 'A1' } } }];
    const retry = await request(app).post(url(workId)).send(clipTest(snapshot));
    expect(retry.status, JSON.stringify(retry.body)).toBe(202);
    expect(state.submit.mock.calls.map(([body]) => body.filmShot.shotId)).toEqual(['A1', 'A1']);
  });

  it('records inconclusive for a final pose, then fails an unsupported angle apart from the prop side, and reuses a current result', async () => {
    const { workId, snapshot } = await screenplay();
    const test = (await request(app).post(url(workId)).send(clipTest(snapshot, { requirements: [
      { id: 'handoff', kind: 'motion', text: 'The handoff is visible.' }, { id: 'angle', kind: 'angle', text: 'Rear three-quarter.' }, { id: 'side', kind: 'prop-side', text: 'Bag on the left.' },
    ] }))).body;
    const seen = await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'final-pose', media: 'lamp.png',
      observations: [{ requirementId: 'handoff', result: 'met' }, { requirementId: 'angle', result: 'met' }, { requirementId: 'side', result: 'met' }] });
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.outcome).toBe('inconclusive');
    expect(seen.body.findings.find((f) => f.requirementId === 'handoff').cause).toBe('needs-motion');

    const judged = await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', media: 'lamp.png',
      observations: [{ requirementId: 'handoff', result: 'met' }, { requirementId: 'angle', result: 'violated' }, { requirementId: 'side', result: 'met' }] });
    expect(judged.body.outcome).toBe('fail');
    expect(judged.body.findings.filter((f) => f.status === 'violated').map((f) => f.cause)).toEqual(['unsupported-angle']);

    const preview = await request(app).post(url(workId, '/preview')).send(clipTest(snapshot, { requirements: test.spec.requirements }));
    expect(preview.body.reusable).toMatchObject({ testId: test.id, outcome: 'fail' });
    const refused = await request(app).post(url(workId)).send(clipTest(snapshot, { requirements: test.spec.requirements }));
    expect(refused.body.code).toBe('FILM_SHOT_TEST_CURRENT');
  });

  it('refuses a recorded media file that is not a take of the shot, and tracks a provider refusal separately', async () => {
    const { workId, snapshot } = await screenplay();
    const test = (await request(app).post(url(workId)).send(clipTest(snapshot))).body;
    const wrong = await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', media: 'rain.png', observations: [] });
    expect(wrong.status).toBe(409);
    const refused = await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', refused: true, observations: [] });
    expect(refused.body.outcome).toBe('refused');
  });

  it('marks a result stale when the shot changes and keeps it current when an unrelated shot does', async () => {
    const { workId, snapshot } = await screenplay();
    const test = (await request(app).post(url(workId)).send(clipTest(snapshot))).body;
    await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', media: 'lamp.png', observations: [{ requirementId: 'approach', result: 'met' }] });
    const list = async (script) => {
      await request(app).put(`/api/writers-room/works/${workId}/draft`).send({ body: script });
      const saved = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
      const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
      return (await request(app).get(`${url(workId)}?draftVersionId=${draft.id}&expectedContentHash=${draft.contentHash}`)).body;
    };
    expect((await list(SCRIPT.replace('Boat in the fog', 'Boat at dusk'))).tests[0].current).toBe(true);
    const moved = await list(SCRIPT.replace('[[SHOT A1 4s |', '[[SHOT A1 6s |'));
    expect(moved.tests[0].current).toBe(false);
    expect(moved.stale).toEqual([{ testId: test.id, shotId: 'A1' }]);
  });

  it('marks a clip result stale when a speed change orders a different clip length', async () => {
    const { workId, snapshot } = await screenplay();
    const test = (await request(app).post(url(workId)).send(clipTest(snapshot))).body;
    await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', media: 'lamp.png', observations: [{ requirementId: 'approach', result: 'met' }] });
    await request(app).put(`/api/writers-room/works/${workId}/versions/${snapshot.draftVersionId}/finishing`).send({ baseRevision: null, shots: { A1: { speedFps: 24 } } });
    const listed = (await request(app).get(`${url(workId)}?draftVersionId=${snapshot.draftVersionId}&expectedContentHash=${snapshot.expectedContentHash}`)).body;
    expect(listed.stale).toEqual([{ testId: test.id, shotId: 'A1' }]);
    const preview = (await request(app).post(url(workId, '/preview')).send(clipTest(snapshot))).body;
    expect(preview.seconds).toBe(8);
  });

  const finishing = (workId, draftId, body) => request(app).put(`/api/writers-room/works/${workId}/versions/${draftId}/finishing`).send(body);

  it('refuses a clip test whose previewed finishing has since changed, so no unseen length is billed', async () => {
    const { workId, snapshot } = await screenplay();
    const body = clipTest(snapshot, { expectedFinishingRevision: null });
    expect((await request(app).post(url(workId, '/preview')).send(body)).status).toBe(200);
    await finishing(workId, snapshot.draftVersionId, { baseRevision: null, shots: { A1: { speedFps: 24 } } });
    for (const path of ['/preview', '']) {
      const res = await request(app).post(url(workId, path)).send(body);
      expect([res.status, res.body.code]).toEqual([409, 'FILM_STILLS_STALE']);
    }
    expect(state.submit).not.toHaveBeenCalled();
  });

  // The Google lane renders 4, 6 or 8 s, so A2 (3 s) still orders 4 s from 0.5 s in, but 6 s from 2 s in.
  it('keeps a clip result current across a start offset only while the same clip would be ordered', async () => {
    state.settings = { videoGen: { google: { apiKey: 'example-key' } } };
    const { workId, snapshot } = await screenplay();
    const body = clipTest(snapshot, { shotId: 'A2', lane: 'google', model: undefined });
    const test = (await request(app).post(url(workId)).send(body)).body;
    const recorded = await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', media: 'keeper.png', observations: [] });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    const first = await finishing(workId, snapshot.draftVersionId, { baseRevision: null, shots: { A2: { clipStartSec: 0.5 } } });
    expect((await listTests(workId)).tests[0].current).toBe(true);
    await finishing(workId, snapshot.draftVersionId, { baseRevision: first.body.revision, shots: { A2: { clipStartSec: 2 } } });
    expect((await listTests(workId)).tests[0].current).toBe(false);
  });

  const currentSnapshot = async (workId) => {
    const saved = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
    const draft = saved.drafts.find((item) => item.id === saved.activeDraftVersionId);
    return { draftVersionId: draft.id, expectedContentHash: draft.contentHash };
  };
  const listTests = async (workId) => {
    const { draftVersionId, expectedContentHash } = await currentSnapshot(workId);
    return (await request(app).get(`${url(workId)}?draftVersionId=${draftVersionId}&expectedContentHash=${expectedContentHash}`)).body;
  };
  const recordedTest = async (workId, body) => {
    const test = (await request(app).post(url(workId)).send(body)).body;
    const res = await request(app).post(url(workId, `/${test.id}/record`)).send({ coverage: 'clip', media: 'lamp.png', observations: [] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return test;
  };
  const saveScript = (workId, body) => request(app).put(`/api/writers-room/works/${workId}/draft`).send({ body });

  it('marks a clip test stale when its start still is replaced, but not when another shot\'s is', async () => {
    const { workId, snapshot } = await screenplay();
    await recordedTest(workId, clipTest(snapshot));
    await saveScript(workId, SCRIPT.replace('boat.png', 'keeper.png'));
    expect((await listTests(workId)).tests[0].current).toBe(true);
    await saveScript(workId, SCRIPT.replace('lamp.png', 'keeper.png'));
    expect((await listTests(workId)).tests[0].current).toBe(false);
    const preview = await request(app).post(url(workId, '/preview')).send(clipTest({ ...snapshot, ...await currentSnapshot(workId) }));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.reusable).toBeNull();
  });

  it('marks a clip test stale when its saved motion text is edited, but not when another shot\'s is', async () => {
    const { workId, snapshot } = await screenplay();
    let revision = null;
    const saveMotion = async (a1, a5) => {
      const res = await request(app).put(`/api/writers-room/works/${workId}/versions/${snapshot.draftVersionId}/finishing`)
        .send({ baseRevision: revision, shots: { A1: { motionMode: true, motionPrompt: a1 }, A5: { motionMode: true, motionPrompt: a5 } } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      revision = res.body.revision;
    };
    await saveMotion('The keeper walks to the door.', 'The boat drifts.');
    await recordedTest(workId, clipTest(snapshot));
    await saveMotion('The keeper walks to the door.', 'The boat stops.');
    expect((await listTests(workId)).tests[0].current).toBe(true);
    await saveMotion('The keeper runs to the door.', 'The boat stops.');
    expect((await listTests(workId)).tests[0].current).toBe(false);
  });

  it('marks a test stale when its shot is retimed or reversed, but not when another shot is', async () => {
    const { workId, snapshot } = await screenplay();
    let revision = null;
    const retime = async (shots) => {
      const res = await request(app).put(`/api/writers-room/works/${workId}/versions/${snapshot.draftVersionId}/finishing`)
        .send({ baseRevision: revision, shots });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      revision = res.body.revision;
      return (await listTests(workId)).tests[0].current;
    };
    await recordedTest(workId, clipTest(snapshot));
    expect(await retime({ A5: { speedFps: 12, reverse: true } })).toBe(true);
    expect(await retime({ A1: { speedFps: 12 } })).toBe(false);
    expect(await retime({ A1: { reverse: true } })).toBe(false);
    expect(await retime({ A1: { speedFps: 0, reverse: false } })).toBe(true);
  });

  it('reads one continuity ledger and keeps the same basis for an inherited fact and a muted shot', async () => {
    const { workId, snapshot } = await screenplay();
    const entity = {
      id: '11111111-1111-4111-8111-111111111111', scope_kind: 'film', scope_id: workId,
      data: { name: 'Bag', type: 'prop', description: 'Bag in the left hand.', dimensions: '', negatives: [], referenceImages: [] },
    };
    const binding = (shotId, range, muted = false) => ({
      entity_id: entity.id, shot_id: shotId, data: { muted, range, override: null, fromSeconds: null },
    });
    const rows = [{ ...entity, bindings: [binding('A1', { kind: 'onward' }), binding('A2', { kind: 'shot' }, true)] }];
    state.query.mockResolvedValue({ rows });

    const record = async (shotId, media) => {
      const body = clipTest(snapshot, { shotId });
      const preview = await request(app).post(url(workId, '/preview')).send(body);
      const submitted = await request(app).post(url(workId)).send(body);
      expect(preview.status).toBe(200);
      expect(submitted.status).toBe(202);
      expect(submitted.body.basis).toBe(preview.body.basis);
      const seen = await request(app).post(url(workId, `/${submitted.body.id}/record`)).send({ coverage: 'clip', media, observations: [] });
      expect(seen.status).toBe(200);
      return submitted.body.id;
    };
    await record('A2', 'keeper.png');
    const inherited = await record('A5', 'boat.png');
    vi.clearAllMocks();

    const listing = `${url(workId)}?draftVersionId=${snapshot.draftVersionId}&expectedContentHash=${snapshot.expectedContentHash}`;
    const current = await request(app).get(listing);
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body.tests.map(test => test.current)).toEqual([true, true]);
    expect(current.body.stale).toEqual([]);
    expect(getWorkWithBody).toHaveBeenCalledExactlyOnceWith(workId);
    expect(loadContinuityScope).not.toHaveBeenCalled();
    expect(state.query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('FROM continuity_entities'), ['film', workId, null, snapshot.draftVersionId]);

    entity.data.description = 'Bag in the right hand.';
    const changed = await request(app).get(listing);
    expect(changed.body.tests.map(test => test.current)).toEqual([true, false]);
    expect(changed.body.stale).toEqual([{ testId: inherited, shotId: 'A5' }]);
  });

  it('preserves the response for queued, superseded and refused tests without evaluating their requests', async () => {
    const { workId, snapshot } = await screenplay();
    const tests = [
      { id: 'queued', shotId: 'A1', status: 'queued', outcome: null },
      { id: 'superseded', shotId: 'A2', status: 'superseded', outcome: null },
      { id: 'refused', shotId: 'A3', status: 'recorded', outcome: 'refused' },
      { id: 'removed', shotId: 'Gone', status: 'recorded', outcome: 'pass' },
    ];
    await atomicWrite(join(PATHS.data, 'film-shot-tests', `${workId}.json`), { workId, tests });
    const listed = await request(app).get(`${url(workId)}?draftVersionId=${snapshot.draftVersionId}&expectedContentHash=${snapshot.expectedContentHash}`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body).toEqual({ draftId: snapshot.draftVersionId, tests: tests.map(test => ({ ...test, current: true })), stale: [] });
    expect(state.query).not.toHaveBeenCalled();
  });

  it('judges a still test and a clip test on the same shot each against its own route', async () => {
    const { workId, snapshot } = await screenplay();
    state.settings = { imageGen: { mode: 'codex', codex: { enabled: true } } };
    const still = await recordedTest(workId, { ...snapshot, shotId: 'A1', condition: 'Seen from behind, the bag sits on the left shoulder.' });
    expect(still.route, JSON.stringify(still)).toBe('still');
    await recordedTest(workId, clipTest(snapshot));
    expect((await listTests(workId)).tests.map((test) => test.current)).toEqual([true, true]);
  });

  it('suggests a parcel handoff', async () => {
    const { workId, snapshot } = await screenplay({ script: '[[SHOT C1 4s]]\nThe courier hands the parcel to the clerk.' });
    const { draftVersionId, expectedContentHash } = snapshot;
    const res = await request(app).post(url(workId, '/suggest')).send({ draftVersionId, expectedContentHash });
    expect(res.body.suggestion).toMatchObject({ shotId: 'C1', reasons: ['a prop changing hands'] });
  });
});
