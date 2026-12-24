import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

vi.mock('../services/fableLoom/index.js', () => ({
  addEpisode: vi.fn(),
  addNode: vi.fn(),
  addNodeTransition: vi.fn(),
  branchNode: vi.fn(),
  cancelFableLoomEditorialAutopilot: vi.fn(),
  createLoom: vi.fn(),
  deleteEpisode: vi.fn(),
  deleteLoom: vi.fn(),
  deleteNode: vi.fn(),
  deleteNodeTransition: vi.fn(),
  feedbackEpisode: vi.fn(),
  feedbackSeriesPlan: vi.fn(),
  generateEpisodeOutline: vi.fn(),
  generateSeriesPlan: vi.fn(),
  cancelFalVideoAutomation: vi.fn(),
  getFalVideoAutomation: vi.fn(),
  listActiveFalVideoAutomations: vi.fn(),
  listEpisodeMediaJobs: vi.fn(),
  getFableLoomEditorialAutopilot: vi.fn(),
  getLatestFableLoomEditorialAutopilot: vi.fn(),
  getLoom: vi.fn(),
  listLoomSummaries: vi.fn(async () => []),
  playTurn: vi.fn(),
  publicFableLoomEditorialAutopilot: vi.fn((run) => run),
  reformatEpisodeScenes: vi.fn(),
  reviewEpisode: vi.fn(),
  reviewEpisodeOutline: vi.fn(),
  reviewFableLoomPlaythroughs: vi.fn(),
  reviewSeriesPlan: vi.fn(),
  reviewSeriesTeleplay: vi.fn(),
  evaluateAndRemediateFableLoom: vi.fn(),
  startFableLoomEditorialAutopilot: vi.fn(),
  updateEpisode: vi.fn(),
  updateLoom: vi.fn(),
  updateNode: vi.fn(),
  updateNodeTransition: vi.fn(),
  validateEpisodeOutline: vi.fn(),
  weaveEpisode: vi.fn(),
  checkHostedSessionReadiness: vi.fn(),
  createHostedSession: vi.fn(),
  updateHostedSession: vi.fn(),
  endHostedSession: vi.fn(),
  planEpisodeProduction: vi.fn(),
  startEpisodeProductionBatch: vi.fn(),
  startFalVideoAutomation: vi.fn(),
  getEpisodeProductionBatch: vi.fn(),
  getLatestEpisodeProductionBatch: vi.fn(),
  cancelEpisodeProductionBatch: vi.fn(),
  resumeEpisodeProductionBatch: vi.fn(),
  reviewEpisodeContinuity: vi.fn(),
}));

vi.mock('../services/fableLoom/shotRuns.js', () => ({ startEpisodeShotRun: vi.fn(), getEpisodeShotRun: vi.fn(), cancelEpisodeShotRun: vi.fn() }));
vi.mock('../services/universeBuilder.js', () => ({ getUniverse: vi.fn() }));
vi.mock('../services/pipeline/series.js', () => ({ getSeries: vi.fn() }));
vi.mock('../services/voice/profiles.js', () => ({ listVoiceProfiles: vi.fn(async () => []) }));
import { getUniverse } from '../services/universeBuilder.js';
import { getSeries } from '../services/pipeline/series.js';
import { listVoiceProfiles } from '../services/voice/profiles.js';
import { buildEpisodeProductionPlan } from '../lib/fableLoom/fableLoomProduction.js';
import * as shotRuns from '../services/fableLoom/shotRuns.js';
import * as fableLoom from '../services/fableLoom/index.js';
import routes from './fableLoom.js';

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/fableloom', routes);
  app.use(errorMiddleware);
  return app;
};

describe('FableLoom routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the legacy list or a page when requested', async () => {
    const records = [{ id: 'first' }, { id: 'second' }, { id: 'third' }];
    fableLoom.listLoomSummaries.mockResolvedValueOnce(records).mockResolvedValueOnce(records);
    const list = await request(makeApp()).get('/api/fableloom?seriesId=series-1');
    expect(list.status).toBe(200);
    expect(list.body).toEqual(records);
    const page = await request(makeApp()).get('/api/fableloom?seriesId=series-1&limit=1&offset=1');
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ items: [records[1]], total: 3, limit: 1, offset: 1 });
    expect(fableLoom.listLoomSummaries).toHaveBeenLastCalledWith({ seriesId: 'series-1' });
    expect((await request(makeApp()).get('/api/fableloom?limit=1&limit=2')).status).toBe(400);
  });

  it('GET /?seriesId= scopes the list to one series', async () => {
    fableLoom.listLoomSummaries.mockResolvedValueOnce([{ id: 'loom-1', seriesId: 'ser-1' }]);
    const response = await request(makeApp()).get('/api/fableloom?seriesId=ser-1');
    expect(response.status).toBe(200);
    expect(fableLoom.listLoomSummaries).toHaveBeenCalledWith({ seriesId: 'ser-1' });
  });

  it('GET / treats a blank seriesId as no filter and rejects an over-long one', async () => {
    const blank = await request(makeApp()).get('/api/fableloom?seriesId=');
    expect(blank.status).toBe(200);
    expect(fableLoom.listLoomSummaries).toHaveBeenCalledWith({ seriesId: undefined });

    const tooLong = await request(makeApp()).get(`/api/fableloom?seriesId=${'s'.repeat(65)}`);
    expect(tooLong.status).toBe(400);
    expect(fableLoom.listLoomSummaries).toHaveBeenCalledTimes(1);
  });

  it('POST / rejects a missing name', async () => {
    const response = await request(makeApp()).post('/api/fableloom').send({});
    expect(response.status).toBe(400);
    expect(fableLoom.createLoom).not.toHaveBeenCalled();
  });

  it('GET /:id 404s on a missing loom', async () => {
    fableLoom.getLoom.mockResolvedValueOnce(null);
    const response = await request(makeApp()).get('/api/fableloom/loom-gone');
    expect(response.status).toBe(404);
  });

  it('PATCH /:id forwards only provided fields', async () => {
    fableLoom.updateLoom.mockResolvedValueOnce({ id: 'loom-1', name: 'Y' });
    const response = await request(makeApp())
      .patch('/api/fableloom/loom-1')
      .send({ name: 'Y' });
    expect(response.status).toBe(200);
    expect(fableLoom.updateLoom).toHaveBeenCalledWith('loom-1', { name: 'Y' });
  });

  it('generates, reviews, and conversationally edits the series plan', async () => {
    fableLoom.generateSeriesPlan.mockResolvedValueOnce({ loom: { id: 'loom-1' }, runId: 'run-draft' });
    const generated = await request(makeApp())
      .post('/api/fableloom/loom-1/plan/generate')
      .send({ providerId: 'writer', model: 'large', effort: 'high' });
    expect(generated.status).toBe(200);
    expect(fableLoom.generateSeriesPlan).toHaveBeenCalledWith('loom-1', {
      providerId: 'writer', model: 'large', effort: 'high',
    });

    fableLoom.reviewSeriesPlan.mockResolvedValueOnce({ analysis: { summary: 'Coherent.' } });
    const reviewed = await request(makeApp())
      .post('/api/fableloom/loom-1/plan/review')
      .send({ providerId: 'writer', model: 'large' });
    expect(reviewed.status).toBe(200);
    expect(fableLoom.reviewSeriesPlan).toHaveBeenCalledWith('loom-1', { providerId: 'writer', model: 'large' });

    fableLoom.feedbackSeriesPlan.mockResolvedValueOnce({ loom: { id: 'loom-1' }, changes: ['Moved midpoint'] });
    const edited = await request(makeApp())
      .post('/api/fableloom/loom-1/plan/feedback')
      .send({ feedback: 'Move the midpoint earlier.' });
    expect(edited.status).toBe(200);
    expect(fableLoom.feedbackSeriesPlan).toHaveBeenCalledWith('loom-1', { feedback: 'Move the midpoint earlier.' });

    const invalid = await request(makeApp()).post('/api/fableloom/loom-1/plan/feedback').send({ feedback: '   ' });
    expect(invalid.status).toBe(400);
    expect(fableLoom.feedbackSeriesPlan).toHaveBeenCalledTimes(1);
  });

  it('reviews the complete expanded teleplay through the series route', async () => {
    fableLoom.reviewSeriesTeleplay.mockResolvedValueOnce({ analysis: { summary: 'The season holds together.' } });
    const response = await request(makeApp())
      .post('/api/fableloom/loom-1/review-teleplay')
      .send({ providerId: 'writer', effort: 'high' });
    expect(response.status).toBe(200);
    expect(fableLoom.reviewSeriesTeleplay).toHaveBeenCalledWith('loom-1', {
      providerId: 'writer', effort: 'high',
    });
  });

  it('runs validated whole-series remediation and branching playthrough review', async () => {
    fableLoom.evaluateAndRemediateFableLoom.mockResolvedValueOnce({
      loom: { id: 'loom-1' }, changed: true,
    });
    const remediated = await request(makeApp())
      .post('/api/fableloom/loom-1/editorial/remediate')
      .send({
        guidance: 'Preserve the quiet ending.', providerId: 'writer', effort: 'high',
        operationId: '00000000-0000-4000-8000-000000000001',
      });
    expect(remediated.status).toBe(200);
    expect(fableLoom.evaluateAndRemediateFableLoom).toHaveBeenCalledWith('loom-1', {
      guidance: 'Preserve the quiet ending.', providerId: 'writer', effort: 'high',
      operationId: '00000000-0000-4000-8000-000000000001',
    });

    fableLoom.reviewFableLoomPlaythroughs.mockResolvedValueOnce({ passed: true });
    const reviewed = await request(makeApp())
      .post('/api/fableloom/loom-1/playtest')
      .send({ aiReview: true, maxPaths: 128, model: 'large' });
    expect(reviewed.status).toBe(200);
    expect(fableLoom.reviewFableLoomPlaythroughs).toHaveBeenCalledWith('loom-1', {
      aiReview: true, maxPaths: 128, model: 'large',
    });

    const invalid = await request(makeApp())
      .post('/api/fableloom/loom-1/playtest')
      .send({ maxPaths: 257 });
    expect(invalid.status).toBe(400);
    expect(fableLoom.reviewFableLoomPlaythroughs).toHaveBeenCalledTimes(1);
  });

  it('starts, reads, and cooperatively cancels a loom-scoped editorial autopilot', async () => {
    const running = {
      id: 'editorial-run-1', loomId: 'loom-1', status: 'running', round: 1, maxRounds: 3,
    };
    fableLoom.startFableLoomEditorialAutopilot.mockResolvedValueOnce(running);
    const started = await request(makeApp())
      .post('/api/fableloom/loom-1/editorial/autopilot/start')
      .send({ maxRounds: 3, maxPaths: 128, providerId: 'writer', selfImprove: true });
    expect(started.status).toBe(202);
    expect(fableLoom.startFableLoomEditorialAutopilot).toHaveBeenCalledWith('loom-1', {
      maxRounds: 3, maxPaths: 128, providerId: 'writer', selfImprove: true,
    });

    const invalid = await request(makeApp())
      .post('/api/fableloom/loom-1/editorial/autopilot/start')
      .send({ selfImprove: 'yes' });
    expect(invalid.status).toBe(400);
    expect(fableLoom.startFableLoomEditorialAutopilot).toHaveBeenCalledTimes(1);

    fableLoom.getLoom.mockResolvedValueOnce({ id: 'loom-1' });
    fableLoom.getLatestFableLoomEditorialAutopilot.mockReturnValueOnce(running);
    const status = await request(makeApp())
      .get('/api/fableloom/loom-1/editorial/autopilot/status');
    expect(status.status).toBe(200);
    expect(status.body.run).toMatchObject({ id: 'editorial-run-1', status: 'running' });

    fableLoom.getFableLoomEditorialAutopilot.mockReturnValueOnce(running);
    const fetched = await request(makeApp())
      .get('/api/fableloom/loom-1/editorial/autopilot/editorial-run-1');
    expect(fetched.status).toBe(200);

    fableLoom.getFableLoomEditorialAutopilot.mockReturnValueOnce(running);
    fableLoom.cancelFableLoomEditorialAutopilot.mockReturnValueOnce({ ...running, status: 'canceling' });
    const canceled = await request(makeApp())
      .post('/api/fableloom/loom-1/editorial/autopilot/editorial-run-1/cancel')
      .send({});
    expect(canceled.status).toBe(200);
    expect(canceled.body.status).toBe('canceling');

    fableLoom.getFableLoomEditorialAutopilot.mockReturnValueOnce({ ...running, loomId: 'loom-other' });
    const wrongLoom = await request(makeApp())
      .get('/api/fableloom/loom-1/editorial/autopilot/editorial-run-1');
    expect(wrongLoom.status).toBe(404);
  });

  it('validates and forwards structured series-plan patches', async () => {
    const seriesPlan = {
      seriesDesign: {
        mode: 'finite',
        episodeActivity: 'The courier decodes one dangerous signal.',
        endingCondition: 'The source is identified and silenced.',
      },
      storyArc: 'A courier becomes a leader.',
      plotPoints: [{ id: 'plot-1', title: 'The choice', description: 'She stays.', episodeId: 'ep-1' }],
      sideQuests: [{ id: 'quest-1', title: 'Lost map', description: 'Recover it.', status: 'active', startEpisodeId: 'ep-1', endEpisodeId: null }],
    };
    fableLoom.updateLoom.mockResolvedValueOnce({ id: 'loom-1', seriesPlan });
    const response = await request(makeApp()).patch('/api/fableloom/loom-1').send({ seriesPlan });
    expect(response.status).toBe(200);
    expect(fableLoom.updateLoom).toHaveBeenCalledWith('loom-1', { seriesPlan });

    fableLoom.updateLoom.mockResolvedValueOnce({ id: 'loom-1', seriesPlan: { ...seriesPlan, seriesDesign: null } });
    const cleared = await request(makeApp()).patch('/api/fableloom/loom-1').send({
      seriesPlan: { ...seriesPlan, seriesDesign: null },
    });
    expect(cleared.status).toBe(200);
    expect(fableLoom.updateLoom).toHaveBeenLastCalledWith('loom-1', {
      seriesPlan: { ...seriesPlan, seriesDesign: null },
    });
  });

  it('episode + node CRUD dispatches with route params', async () => {
    fableLoom.addEpisode.mockResolvedValueOnce({ id: 'loom-1' });
    await request(makeApp()).post('/api/fableloom/loom-1/episodes').send({ title: 'Pilot' });
    expect(fableLoom.addEpisode).toHaveBeenCalledWith('loom-1', { title: 'Pilot' });

    fableLoom.updateNode.mockResolvedValueOnce({ id: 'loom-1' });
    await request(makeApp())
      .patch('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1')
      .send({ prose: 'New prose' });
    expect(fableLoom.updateNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', { prose: 'New prose' });

    fableLoom.deleteNode.mockResolvedValueOnce({ id: 'loom-1' });
    await request(makeApp()).delete('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1');
    expect(fableLoom.deleteNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1');
  });

  it('starts and reads a validated fal.ai browser job for one scene', async () => {
    const job = {
      id: 'fal-job-1', source: 'fal-browser', loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1', status: 'queued',
    };
    fableLoom.startFalVideoAutomation.mockResolvedValueOnce(job);
    const app = makeApp();
    const io = recordingOperatorIo();
    app.set('io', io);
    const created = await request(app)
      .post('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/fal-video')
      .send({ prompt: 'One continuous example shot.', aspectRatio: '9:16' });

    expect(created.status).toBe(202);
    expect(created.body).toEqual(job);
    expect(fableLoom.startFalVideoAutomation).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', {
      prompt: 'One continuous example shot.', aspectRatio: '9:16', io,
    });

    fableLoom.getFalVideoAutomation.mockReturnValueOnce({ ...job, status: 'running' });
    const status = await request(makeApp())
      .get('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/fal-video/fal-job-1');
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('running');
    expect(fableLoom.getFalVideoAutomation).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'node-1', 'fal-job-1',
    );
  });

  it('lists active fal.ai jobs for an episode and cancels one by id', async () => {
    const job = { id: 'fal-job-1', source: 'fal-browser', loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1', status: 'running' };
    fableLoom.listActiveFalVideoAutomations.mockReturnValueOnce([job]);
    const listed = await request(makeApp()).get('/api/fableloom/loom-1/episodes/ep-1/fal-video');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([job]);
    expect(fableLoom.listActiveFalVideoAutomations).toHaveBeenCalledWith('loom-1', 'ep-1');

    fableLoom.cancelFalVideoAutomation.mockReturnValueOnce({ ...job, status: 'canceled' });
    const canceled = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/fal-video/fal-job-1/cancel');
    expect(canceled.status).toBe(200);
    expect(canceled.body.status).toBe('canceled');
    expect(fableLoom.cancelFalVideoAutomation).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', 'fal-job-1');
  });

  it('lists the media queue jobs of an episode', async () => {
    const jobs = [{ jobId: 'job-1', nodeId: 'node-1', kind: 'image', role: null, status: 'queued' }];
    fableLoom.listEpisodeMediaJobs.mockReturnValueOnce(jobs);
    const listed = await request(makeApp()).get('/api/fableloom/loom-1/episodes/ep-1/media-jobs');
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual(jobs);
    expect(fableLoom.listEpisodeMediaJobs).toHaveBeenCalledWith('loom-1', 'ep-1');
  });

  it('rejects an empty fal.ai scene prompt before browser automation starts', async () => {
    const response = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/fal-video')
      .send({ prompt: '   ', aspectRatio: '16:9' });

    expect(response.status).toBe(400);
    expect(fableLoom.startFalVideoAutomation).not.toHaveBeenCalled();
  });

  it('POST transitions mints one path and answers with the loom plus the row', async () => {
    fableLoom.addNodeTransition.mockResolvedValueOnce({
      loom: { id: 'loom-1' }, transition: { id: 'tr-1', targetNodeId: 'node-2', intent: 'press on' },
    });
    const created = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/transitions')
      .send({ targetNodeId: 'node-2', intent: 'press on', triggers: ['keep going'] });
    expect(created.status).toBe(201);
    expect(created.body.transition.id).toBe('tr-1');
    expect(fableLoom.addNodeTransition).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', {
      targetNodeId: 'node-2', intent: 'press on', triggers: ['keep going'],
    });
  });

  it('POST transitions rejects a body with no target and never mints an id client-side', async () => {
    const noTarget = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/transitions')
      .send({ intent: 'press on' });
    expect(noTarget.status).toBe(400);
    expect(fableLoom.addNodeTransition).not.toHaveBeenCalled();

    fableLoom.addNodeTransition.mockResolvedValueOnce({ loom: { id: 'loom-1' }, transition: { id: 'tr-2' } });
    await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/transitions')
      .send({ targetNodeId: 'node-2', intent: 'press on', id: 'tr-mine' });
    expect(fableLoom.addNodeTransition).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', {
      targetNodeId: 'node-2', intent: 'press on',
    });
  });

  it('PATCH/DELETE transitions dispatch with the transition id', async () => {
    fableLoom.updateNodeTransition.mockResolvedValueOnce({ id: 'loom-1' });
    const patched = await request(makeApp())
      .patch('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/transitions/tr-1')
      .send({ intent: '' });
    expect(patched.status).toBe(200);
    expect(fableLoom.updateNodeTransition).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', 'tr-1', { intent: '' });

    fableLoom.deleteNodeTransition.mockResolvedValueOnce({ id: 'loom-1' });
    const removed = await request(makeApp())
      .delete('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1/transitions/tr-1');
    expect(removed.status).toBe(200);
    expect(fableLoom.deleteNodeTransition).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', 'tr-1');
  });

  it('PATCH nodes still accepts the whole transitions array (back-compat)', async () => {
    fableLoom.updateNode.mockResolvedValueOnce({ id: 'loom-1' });
    const rows = [{ id: 'tr-1', targetNodeId: 'node-2', intent: 'press on' }];
    const response = await request(makeApp())
      .patch('/api/fableloom/loom-1/episodes/ep-1/nodes/node-1')
      .send({ transitions: rows });
    expect(response.status).toBe(200);
    expect(fableLoom.updateNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'node-1', { transitions: rows });
  });

  it('GET validate runs the deterministic analysis on the episode', async () => {
    fableLoom.getLoom.mockResolvedValueOnce({
      id: 'loom-1',
      episodes: [{ id: 'ep-1', startNodeId: 'n1', nodes: [{ id: 'n1', isEnding: true, transitions: [] }] }],
    });
    const response = await request(makeApp()).get('/api/fableloom/loom-1/episodes/ep-1/validate');
    expect(response.status).toBe(200);
    expect(response.body.stats.nodeCount).toBe(1);
    expect(response.body.issues).toEqual([]);
  });

  it('GET validate checks the cast of the linked series and reports a database failure', async () => {
    const loom = {
      id: 'loom-1', universeId: null, seriesId: 'series-1',
      episodes: [{ id: 'ep-1', startNodeId: 'n1', nodes: [{
        id: 'n1', isEnding: true, transitions: [],
        interactionWindow: { enabled: true, protagonistCharacterId: 'char-missing' },
      }] }],
    };
    const validate = () => {
      fableLoom.getLoom.mockResolvedValueOnce(loom);
      getSeries.mockResolvedValueOnce({ id: 'series-1', universeId: 'universe-1' });
      return request(makeApp()).get('/api/fableloom/loom-1/episodes/ep-1/validate');
    };
    getUniverse.mockResolvedValueOnce({ id: 'universe-1', characters: [{ id: 'char-1', name: 'Mara' }] });
    const checked = await validate();
    expect(checked.status).toBe(200);
    expect(JSON.stringify(checked.body.productionReadiness)).toContain('PROTAGONIST_NOT_IN_UNIVERSE');
    expect(JSON.stringify(checked.body.productionReadiness)).not.toContain('LIVE_VOICE');
    getUniverse.mockRejectedValueOnce(new ServerError('down', { status: 503, code: 'DATABASE_UNAVAILABLE' }));
    expect((await validate()).status).toBe(503);
  });

  it.each([
    ['no voice', [], 'LIVE_VOICE_MISSING'],
    ['a voice with live use off', [{ approval: { status: 'approved' }, binding: { characterId: 'char-1', universeId: 'universe-1' } }], 'LIVE_VOICE_USE_OFF'],
    ['a live voice', [{ approval: { status: 'approved' }, binding: { characterId: 'char-1', universeId: 'universe-1' }, routes: { interactive: { enabled: true } } }], null],
  ])('GET validate says that the live character has %s, as the production plan does', async (_label, profiles, code) => {
    const talk = {
      id: 'n1', title: 'The call', prose: 'A radio hums.', audienceConnection: 'connected', transitions: [],
      interactionWindow: { enabled: true, protagonistCharacterId: 'char-1', protagonistPresence: 'offscreen' },
    };
    const episode = { id: 'ep-1', startNodeId: 'n1', nodes: [talk] };
    const loom = { id: 'loom-1', universeId: 'universe-1', episodes: [episode] };
    const universe = { id: 'universe-1', characters: [{ id: 'char-1', name: 'Mara' }] };
    fableLoom.getLoom.mockResolvedValueOnce(loom);
    getUniverse.mockResolvedValueOnce(universe);
    listVoiceProfiles.mockResolvedValueOnce(profiles);
    const { body: { productionReadiness } } = await request(makeApp()).get('/api/fableloom/loom-1/episodes/ep-1/validate');
    expect(productionReadiness).toMatchObject({ ready: !code, liveSceneCount: 1 });
    expect(productionReadiness.findings.filter(({ severity }) => severity === 'error').map((finding) => finding.code)).toEqual(code ? [code] : []);
    const plan = buildEpisodeProductionPlan({ loom, episode, universe, localVoiceProfiles: profiles });
    expect(plan.plannedAssets[0].readiness.ready).toBe(productionReadiness.ready);
  });

  it('GET /outlines/validate reports whether the complete series beat arc is ready', async () => {
    fableLoom.getLoom.mockResolvedValueOnce({ id: 'loom-1', episodes: [] });
    const response = await request(makeApp()).get('/api/fableloom/loom-1/outlines/validate');
    expect(response.status).toBe(200);
    expect(response.body.stats.ready).toBe(false);
  });

  it('POST weave ignores legacy count hints and forwards current options', async () => {
    fableLoom.weaveEpisode.mockResolvedValueOnce({ loom: { id: 'loom-1' }, runId: 'r' });
    const ok = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/weave')
      .send({ guidance: 'darker', replace: true, nodeTarget: 999, endingTarget: 999 });
    expect(ok.status).toBe(200);
    expect(fableLoom.weaveEpisode).toHaveBeenCalledWith('loom-1', 'ep-1', { guidance: 'darker', replace: true });
  });

  it('plans, validates, and reviews an episode outline before expansion', async () => {
    fableLoom.generateEpisodeOutline.mockResolvedValueOnce({ outline: { scenes: [] }, runId: 'outline-run' });
    const generated = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/outline/generate')
      .send({ guidance: 'Keep the turn costly.', providerId: 'writer', model: 'large' });
    expect(generated.status).toBe(200);
    expect(fableLoom.generateEpisodeOutline).toHaveBeenCalledWith('loom-1', 'ep-1', {
      guidance: 'Keep the turn costly.', providerId: 'writer', model: 'large',
    });

    fableLoom.validateEpisodeOutline.mockResolvedValueOnce({ validation: { stats: { errorCount: 0 } } });
    const validated = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/outline/validate')
      .send({});
    expect(validated.status).toBe(200);
    expect(fableLoom.validateEpisodeOutline).toHaveBeenCalledWith('loom-1', 'ep-1');

    fableLoom.reviewEpisodeOutline.mockResolvedValueOnce({ analysis: { summary: 'Sound.' } });
    const reviewed = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/outline/review')
      .send({ effort: 'high' });
    expect(reviewed.status).toBe(200);
    expect(fableLoom.reviewEpisodeOutline).toHaveBeenCalledWith('loom-1', 'ep-1', { effort: 'high' });
  });

  it('POST feedback requires an instruction and forwards the route selection', async () => {
    const invalid = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/feedback')
      .send({ feedback: '   ' });
    expect(invalid.status).toBe(400);
    expect(fableLoom.feedbackEpisode).not.toHaveBeenCalled();

    fableLoom.feedbackEpisode.mockResolvedValueOnce({ loom: { id: 'loom-1' }, changedScenes: 1 });
    const ok = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/feedback')
      .send({ feedback: 'Tighten the opening.', providerId: 'writer', model: 'large', effort: 'high' });
    expect(ok.status).toBe(200);
    expect(fableLoom.feedbackEpisode).toHaveBeenCalledWith('loom-1', 'ep-1', {
      feedback: 'Tighten the opening.', providerId: 'writer', model: 'large', effort: 'high',
    });
  });

  it('POST play accepts a tapped path instead of a message', async () => {
    const neither = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/play')
      .send({ nodeId: 'node-1' });
    expect(neither.status).toBe(400);
    expect(fableLoom.playTurn).not.toHaveBeenCalled();

    fableLoom.playTurn.mockResolvedValueOnce({ action: 'move', resolvedBy: 'choice' });
    const tapped = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/play')
      .send({ nodeId: 'node-1', transitionId: 'tr-1' });
    expect(tapped.status).toBe(200);
    expect(fableLoom.playTurn).toHaveBeenCalledWith('loom-1', 'ep-1', { nodeId: 'node-1', transitionId: 'tr-1' });
  });

  it('POST reformat is episode-scoped, validates the target format, and forwards it', async () => {
    const invalid = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/reformat')
      .send({ format: 'haiku' });
    expect(invalid.status).toBe(400);
    expect(fableLoom.reformatEpisodeScenes).not.toHaveBeenCalled();

    fableLoom.reformatEpisodeScenes.mockResolvedValueOnce({ loom: { id: 'loom-1' }, rewritten: 3 });
    const ok = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/reformat')
      .send({ format: 'teleplay', providerId: 'claude' });
    expect(ok.status).toBe(200);
    expect(fableLoom.reformatEpisodeScenes).toHaveBeenCalledWith('loom-1', 'ep-1', { format: 'teleplay', providerId: 'claude' });

    // The loom-scoped route is gone: one request per episode is the whole point
    // of the change, so a caller still hitting the old path must fail loudly
    // rather than quietly rewriting nothing.
    const legacy = await request(makeApp())
      .post('/api/fableloom/loom-1/reformat')
      .send({ format: 'teleplay' });
    expect(legacy.status).toBe(404);
  });

  it('POST play requires a nodeId and message', async () => {
    const invalid = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/play')
      .send({ message: 'hello' });
    expect(invalid.status).toBe(400);
    expect(fableLoom.playTurn).not.toHaveBeenCalled();

    fableLoom.playTurn.mockResolvedValueOnce({ action: 'stay' });
    const ok = await request(makeApp())
      .post('/api/fableloom/loom-1/episodes/ep-1/play')
      .send({ nodeId: 'node-1', message: 'open the gate', transcript: [{ role: 'reader', text: 'hi' }] });
    expect(ok.status).toBe(200);
    expect(fableLoom.playTurn).toHaveBeenCalledWith('loom-1', 'ep-1', {
      nodeId: 'node-1', message: 'open the gate', transcript: [{ role: 'reader', text: 'hi' }],
    });
  });

  describe('QR-Hosted Sessions API', () => {
    it('POST preflight checks readiness', async () => {
      fableLoom.checkHostedSessionReadiness.mockResolvedValueOnce({ ready: true, checks: { https: { ok: true } } });
      const res = await request(makeApp()).post('/api/fableloom/loom-1/episodes/ep-1/sessions/preflight');
      expect(res.status).toBe(200);
      expect(fableLoom.checkHostedSessionReadiness).toHaveBeenCalledWith({ loomId: 'loom-1', episodeId: 'ep-1' });
    });

    it('POST host creates hosted session', async () => {
      fableLoom.createHostedSession.mockResolvedValueOnce({ session: { id: 'sess-1' }, token: 'abc' });
      const res = await request(makeApp())
        .post('/api/fableloom/loom-1/episodes/ep-1/sessions/host')
        .send({ audioTarget: 'host' });
      expect(res.status).toBe(201);
      expect(fableLoom.createHostedSession).toHaveBeenCalledWith('loom-1', 'ep-1', { audioTarget: 'host' });
    });

    it('POST host forwards ownerSessionId from authenticated session context', async () => {
      fableLoom.createHostedSession.mockResolvedValueOnce({ session: { id: 'sess-2' }, token: 'def' });
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.portosAuthContext = { enabled: true, authenticated: true, method: 'session', sessionId: 'op-sess-1' };
        next();
      });
      app.use('/api/fableloom', routes);
      app.use(errorMiddleware);
      const res = await request(app)
        .post('/api/fableloom/loom-1/episodes/ep-1/sessions/host')
        .send({ audioTarget: 'host' });
      expect(res.status).toBe(201);
      expect(fableLoom.createHostedSession).toHaveBeenCalledWith('loom-1', 'ep-1', {
        audioTarget: 'host',
        ownerSessionId: 'op-sess-1',
      });
    });

    it('PATCH sessions/:sessionId updates session', async () => {
      const app = makeApp();
      const io = { of: vi.fn() };
      app.set('io', io);
      fableLoom.updateHostedSession.mockReturnValueOnce({ id: 'sess-1', audioTarget: 'audience' });
      const res = await request(app)
        .patch('/api/fableloom/sessions/sess-1')
        .send({ audioTarget: 'audience' });
      expect(res.status).toBe(200);
      expect(fableLoom.updateHostedSession).toHaveBeenCalledWith('sess-1', { audioTarget: 'audience' }, { io });
    });

    it('DELETE sessions/:sessionId ends session', async () => {
      const app = makeApp();
      const io = { of: vi.fn() };
      app.set('io', io);
      fableLoom.endHostedSession.mockReturnValueOnce({ ok: true });
      const res = await request(app).delete('/api/fableloom/sessions/sess-1');
      expect(res.status).toBe(200);
      expect(fableLoom.endHostedSession).toHaveBeenCalledWith('sess-1', { reason: 'api_deleted', io });
    });
  });

  describe('production orchestration & continuity review', () => {
    it('POST /:id/episodes/:episodeId/production/plan returns production plan', async () => {
      fableLoom.planEpisodeProduction.mockResolvedValueOnce({ plannedAssets: [] });
      const res = await request(makeApp())
        .post('/api/fableloom/loom-1/episodes/ep-1/production/plan')
        .send({ videoMode: 'grok' });
      expect(res.status).toBe(200);
      expect(fableLoom.planEpisodeProduction).toHaveBeenCalledWith('loom-1', 'ep-1', { videoMode: 'grok' });
    });

    it.each([
      ['plan', 'planEpisodeProduction'], ['batch', 'startEpisodeProductionBatch'],
    ])('passes "no choice" on the %s route on as null, not as a missing field', async (route, service) => {
      const noChoice = { imageMode: null, imageModel: null, videoMode: null, videoModel: null, effort: null };
      fableLoom[service].mockResolvedValueOnce({});
      const res = await request(makeApp()).post(`/api/fableloom/loom-1/episodes/ep-1/production/${route}`).send(noChoice);
      expect(res.status).toBeLessThan(300);
      expect(fableLoom[service]).toHaveBeenLastCalledWith('loom-1', 'ep-1', noChoice);
    });

    it.each(['plan', 'batch'])('accepts an older client\'s current_canon on the %s route and refuses the removed mode by name', async (route) => {
      fableLoom.planEpisodeProduction.mockResolvedValueOnce({ plannedAssets: [] });
      fableLoom.startEpisodeProductionBatch.mockResolvedValueOnce({ id: 'batch-1' });
      const send = (mode) => request(makeApp()).post(`/api/fableloom/loom-1/episodes/ep-1/production/${route}`).send({ mode });
      expect((await send('current_canon')).status).toBeLessThan(300);
      const refused = await send('exact_inputs');
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain('Repeat exact inputs');
    });

    it('reattaches the latest scoped run without starting production', async () => {
      fableLoom.getLatestEpisodeProductionBatch.mockReturnValueOnce(null);
      const res = await request(makeApp()).get('/api/fableloom/loom-1/episodes/ep-1/production/batch');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ run: null });
      expect(fableLoom.getLatestEpisodeProductionBatch).toHaveBeenCalledWith('loom-1', 'ep-1');
      expect(fableLoom.startEpisodeProductionBatch).not.toHaveBeenCalled();
    });

    it('POST /:id/episodes/:episodeId/production/batch starts a batch run', async () => {
      fableLoom.startEpisodeProductionBatch.mockResolvedValueOnce({ id: 'batch-1', status: 'in_progress' });
      const res = await request(makeApp())
        .post('/api/fableloom/loom-1/episodes/ep-1/production/batch')
        .send({ assetTypes: ['image'] });
      expect(res.status).toBe(201);
      expect(fableLoom.startEpisodeProductionBatch).toHaveBeenCalledWith('loom-1', 'ep-1', { assetTypes: ['image'] });
    });

    it('POST /:id/episodes/:episodeId/production/batch/:runId/cancel cancels run', async () => {
      fableLoom.getEpisodeProductionBatch.mockReturnValueOnce({ id: 'batch-1', loomId: 'loom-1', episodeId: 'ep-1', status: 'in_progress' });
      fableLoom.cancelEpisodeProductionBatch.mockReturnValueOnce({ id: 'batch-1', status: 'canceled' });
      const res = await request(makeApp()).post('/api/fableloom/loom-1/episodes/ep-1/production/batch/batch-1/cancel');
      expect(res.status).toBe(200);
      expect(fableLoom.cancelEpisodeProductionBatch.mock.calls[0][0]).toBe('batch-1');
    });

    it('POST /:id/episodes/:episodeId/production/batch/:runId/resume resumes a run', async () => {
      fableLoom.getEpisodeProductionBatch.mockReturnValueOnce({ id: 'batch-1', loomId: 'loom-1', episodeId: 'ep-1', status: 'failed' });
      fableLoom.resumeEpisodeProductionBatch.mockReturnValueOnce({ id: 'batch-1', status: 'in_progress' });
      const res = await request(makeApp()).post('/api/fableloom/loom-1/episodes/ep-1/production/batch/batch-1/resume');
      expect(res.status).toBe(200);
      expect(fableLoom.resumeEpisodeProductionBatch).toHaveBeenCalledWith('batch-1');
    });

    it('POST /:id/episodes/:episodeId/continuity/review performs continuity review', async () => {
      fableLoom.reviewEpisodeContinuity.mockResolvedValueOnce({ passed: true, findings: [] });
      const res = await request(makeApp())
        .post('/api/fableloom/loom-1/episodes/ep-1/continuity/review')
        .send({});
      expect(res.status).toBe(200);
      expect(fableLoom.reviewEpisodeContinuity).toHaveBeenCalledWith('loom-1', 'ep-1');
    });
  });
});

it('starts detached shot planning, validates resume, and exposes reattach/cancel', async () => {
  const run = { id: 'shots-example', status: 'running' };
  shotRuns.startEpisodeShotRun.mockResolvedValue(run);
  shotRuns.getEpisodeShotRun.mockResolvedValue(run);
  shotRuns.cancelEpisodeShotRun.mockResolvedValue({ ...run, status: 'canceling' });
  const base = '/api/fableloom/loom-1/episodes/ep-1/shots';
  const started = await request(makeApp()).post(`${base}/start`).send({ resume: true });
  expect(started.status).toBe(202);
  expect(shotRuns.startEpisodeShotRun).toHaveBeenCalledWith('loom-1', 'ep-1', expect.objectContaining({ resume: true }));
  expect((await request(makeApp()).post(`${base}/start`).send({ resume: 'yes' })).status).toBe(400);
  expect((await request(makeApp()).get(`${base}/status`)).body).toEqual(run);
  expect((await request(makeApp()).post(`${base}/cancel`)).body.status).toBe('canceling');
});
