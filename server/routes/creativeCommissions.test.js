import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// The store service is mocked so the route test asserts exact call args without
// touching the collectionStore. Scheduler re-sync is now event-driven off the
// store (not called by the route), so the route no longer imports the scheduler.
const svc = {
  ERR_NOT_FOUND: 'NOT_FOUND',
  ERR_VALIDATION: 'VALIDATION_ERROR',
  listCommissions: vi.fn(),
  listCommissionsPage: vi.fn(),
  listCommissionSummaries: vi.fn(),
  listCommissionSummariesPage: vi.fn(),
  getCommission: vi.fn(),
  withNextRunProblem: async (rec) => rec,
  createCommission: vi.fn(),
  updateCommission: vi.fn(),
  deleteCommission: vi.fn(),
  removeCommissionRun: vi.fn(),
  submitCommissionFeedback: vi.fn(),
};
vi.mock('../services/creativeCommissions/store.js', () => svc);

// The scheduler is lazy-imported only by the /run handler; mocked so the manual
// fire path is asserted without dragging the eventScheduler/settings graph in.
const runNowMock = vi.fn();
vi.mock('../services/creativeCommissions/scheduler.js', () => ({
  runCommissionNow: (...a) => runNowMock(...a),
}));

const describeLocalWriter = vi.fn();
vi.mock('../services/creativeSketches/sketchWriter.js', () => ({ describeLocalWriter: () => describeLocalWriter() }));

const resolveStyle = vi.fn();
vi.mock('../services/creativeCommissions/styleSource.js', () => ({ resolveCommissionStyleSource: (...a) => resolveStyle(...a) }));

const routes = (await import('./creativeCommissions.js')).default;

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/creative-commission', routes);
  app.use(errorMiddleware);
  return app;
};

const validBody = () => ({
  name: 'Nightly Surreal',
  brief: { intent: 'something surreal, dreamlike' },
  schedule: { kind: 'DAILY', atLocalTime: '02:00' },
});

beforeEach(() => vi.clearAllMocks());

describe('POST /api/creative-commission', () => {
  it('validates and creates', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-1', name: 'Nightly Surreal' });
    const res = await request(buildApp()).post('/api/creative-commission').send(validBody());
    expect(res.status).toBe(201);
    expect(svc.createCommission).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Nightly Surreal',
      targetAbility: 'video',
      brief: expect.objectContaining({ intent: 'something surreal, dreamlike' }),
      schedule: expect.objectContaining({ kind: 'DAILY', atLocalTime: '02:00' }),
    }));
  });

  it('reads the local model of a sketch set, not a commission of that name', async () => {
    describeLocalWriter.mockResolvedValue({ provider: 'Example Local', model: 'small' });
    const res = await request(buildApp()).get('/api/creative-commission/sketch-writer');
    expect(res.body).toEqual({ provider: 'Example Local', model: 'small' });
    expect(svc.getCommission).not.toHaveBeenCalled();
  });

  it('returns the mood words for an unsaved style source, keeping an empty board choice', async () => {
    resolveStyle.mockResolvedValue({ mood: 'hushed' });
    const res = await request(buildApp()).get('/api/creative-commission/music-mood?universeId=u1&moodBoardId=');
    expect(res.body).toEqual({ mood: 'hushed' });
    expect(resolveStyle).toHaveBeenCalledWith({ brief: { constraints: { universeId: 'u1', moodBoardId: '' } } }, { lookOnly: true });
    expect(svc.getCommission).not.toHaveBeenCalled();
  });

  it('renders a sketch set locally unless the body names another backend, and takes no install default', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-2' });
    const send = (sketchSet) => request(buildApp()).post('/api/creative-commission').send({ ...validBody(), targetAbility: 'image', sketchSet });
    expect((await send({ counts: { image: 3, text: 1 } })).status).toBe(201);
    expect(svc.createCommission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sketchSet: expect.objectContaining({ imageMode: 'local', clipMode: 'local' }) }));
    expect((await send({ counts: { image: 3 }, imageMode: 'auto' })).status).toBe(400);
    expect((await send({ counts: { clip: 1 }, clipMode: 'auto' })).status).toBe(400);
    expect((await send({ counts: { text: 2 }, textForm: 'starter', textTense: 'present' })).status).toBe(201);
    expect(svc.createCommission).toHaveBeenLastCalledWith(expect.objectContaining({
      sketchSet: expect.objectContaining({ textForm: 'starter', textTense: 'present' }),
    }));
    expect((await send({ counts: { text: 1 }, textForm: 'invalid' })).status).toBe(400);
    expect((await send({ counts: { text: 1 }, textTense: 'invalid' })).status).toBe(400);
  });

  it('accepts an anchored calendar recurrence schedule', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-2', name: 'Biweekly Surreal' });
    const recurrence = { frequency: 'weekly', interval: 2, weekdays: [1], time: '02:00', anchorDate: '2026-08-31' };
    const res = await request(buildApp()).post('/api/creative-commission').send({
      ...validBody(), schedule: { kind: 'RECURRENCE', recurrence },
    });
    expect(res.status).toBe(201);
    expect(svc.createCommission).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ kind: 'RECURRENCE', recurrence }),
    }));
  });

  it('rejects a body missing the brief with 400 (service not called)', async () => {
    const res = await request(buildApp()).post('/api/creative-commission').send({ name: 'x', schedule: { kind: 'DAILY', atLocalTime: '02:00' } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('rejects a DAILY schedule missing atLocalTime with 400', async () => {
    const res = await request(buildApp()).post('/api/creative-commission').send({ ...validBody(), schedule: { kind: 'DAILY' } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('accepts a non-video output type with its own generation params (#2769)', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-2', name: 'Daily Stills' });
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'image', generation: { imageCount: 3, aspectRatio: '9:16' } });
    expect(res.status).toBe(201);
    expect(svc.createCommission).toHaveBeenCalledWith(expect.objectContaining({
      targetAbility: 'image',
      generation: expect.objectContaining({ imageCount: 3 }),
    }));
  });

  it('rejects an UNKNOWN target ability with 400 (#2769)', async () => {
    const res = await request(buildApp()).post('/api/creative-commission').send({ ...validBody(), targetAbility: 'hologram' });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('rejects a generation param that does not belong to the chosen type with 400 (#2769)', async () => {
    // targetDurationSeconds is a video knob, not an image one.
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'image', generation: { targetDurationSeconds: 10 } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('accepts an image-backend pin with a model id (#3135)', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-3', name: 'Daily Stills' });
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'image', generation: { imageMode: 'grok', imageModelId: null } });
    expect(res.status).toBe(201);
    expect(svc.createCommission).toHaveBeenCalledWith(expect.objectContaining({
      generation: expect.objectContaining({ imageMode: 'grok', imageModelId: null }),
    }));
  });

  it('accepts a video-backend pin on a video commission (#3135)', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-4' });
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'video', generation: { videoMode: 'local', videoModelId: 'example-model' } });
    expect(res.status).toBe(201);
  });

  it('rejects an unknown render backend with 400 (#3135)', async () => {
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'image', generation: { imageMode: 'midjourney' } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('rejects a video-backend pin on an IMAGE commission with 400 (#3135)', async () => {
    // videoMode is not an image knob — the per-ability superRefine catches it.
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'image', generation: { videoMode: 'grok' } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('rejects a render-backend pin on a MUSIC commission with 400 (#3135)', async () => {
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'music', generation: { imageMode: 'grok' } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('accepts a video pin on a music-video commission (#3135)', async () => {
    svc.createCommission.mockResolvedValue({ id: 'commission-5' });
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), targetAbility: 'music-video', generation: { videoMode: 'grok' } });
    expect(res.status).toBe(201);
  });

  it('rejects an invalid IANA timezone with 400 (before it can wedge the scheduler)', async () => {
    const res = await request(buildApp()).post('/api/creative-commission')
      .send({ ...validBody(), schedule: { kind: 'DAILY', atLocalTime: '02:00', timezone: 'Not/AZone' } });
    expect(res.status).toBe(400);
    expect(svc.createCommission).not.toHaveBeenCalled();
  });

  it('maps a service VALIDATION_ERROR to 400', async () => {
    svc.createCommission.mockRejectedValue(Object.assign(new Error('bad cron'), { code: 'VALIDATION_ERROR' }));
    const res = await request(buildApp()).post('/api/creative-commission').send(validBody());
    expect(res.status).toBe(400);
  });
});

describe('GET /api/creative-commission/:id', () => {
  it('maps a service NOT_FOUND to 404', async () => {
    svc.getCommission.mockRejectedValue(Object.assign(new Error('nope'), { code: 'NOT_FOUND' }));
    const res = await request(buildApp()).get('/api/creative-commission/missing');
    expect(res.status).toBe(404);
  });
});

describe('PATCH /api/creative-commission/:id', () => {
  it('updates the commission', async () => {
    svc.updateCommission.mockResolvedValue({ id: 'commission-1', enabled: false });
    const res = await request(buildApp()).patch('/api/creative-commission/commission-1').send({ enabled: false });
    expect(res.status).toBe(200);
    expect(svc.updateCommission).toHaveBeenCalledWith('commission-1', { enabled: false });
  });

  it('rejects an empty patch with 400', async () => {
    const res = await request(buildApp()).patch('/api/creative-commission/commission-1').send({});
    expect(res.status).toBe(400);
    expect(svc.updateCommission).not.toHaveBeenCalled();
  });

  it('rejects a PATCH whose generation param conflicts with an explicit targetAbility (#2769)', async () => {
    // targetAbility is in the patch, so the off-type key is checkable → 400.
    const res = await request(buildApp()).patch('/api/creative-commission/commission-1')
      .send({ targetAbility: 'image', generation: { targetDurationSeconds: 10 } });
    expect(res.status).toBe(400);
    expect(svc.updateCommission).not.toHaveBeenCalled();
  });

  it('accepts a PATCH that switches type and sets that type\'s params (#2769)', async () => {
    svc.updateCommission.mockResolvedValue({ id: 'commission-1', targetAbility: 'image' });
    const res = await request(buildApp()).patch('/api/creative-commission/commission-1')
      .send({ targetAbility: 'image', generation: { imageCount: 3 } });
    expect(res.status).toBe(200);
    expect(svc.updateCommission).toHaveBeenCalledWith('commission-1', { targetAbility: 'image', generation: { imageCount: 3 } });
  });

  it('accepts a generation-only PATCH without targetAbility (sanitizer backstops off-type keys) (#2769)', async () => {
    // No targetAbility in the patch → the effective type is the stored record's,
    // which the schema can't see; the adapter drops any off-type key on sanitize.
    svc.updateCommission.mockResolvedValue({ id: 'commission-1' });
    const res = await request(buildApp()).patch('/api/creative-commission/commission-1')
      .send({ generation: { imageCount: 3 } });
    expect(res.status).toBe(200);
  });
});

describe('POST /api/creative-commission/:id/run', () => {
  it('fires the manual run and returns the outcome plus the refreshed record (202)', async () => {
    runNowMock.mockResolvedValue({ status: 'started', projectId: 'cd-xyz', run: { id: 'run-1' } });
    svc.getCommission.mockResolvedValue({ id: 'commission-1', runs: [{ id: 'run-1' }] });
    const res = await request(buildApp()).post('/api/creative-commission/commission-1/run');
    expect(res.status).toBe(202);
    expect(runNowMock).toHaveBeenCalledWith('commission-1');
    expect(res.body).toMatchObject({
      status: 'started',
      projectId: 'cd-xyz',
      commission: { id: 'commission-1' },
    });
  });

  it('returns a skipped outcome verbatim (the gate result IS the test result)', async () => {
    runNowMock.mockResolvedValue({ status: 'skipped', reason: 'autonomy-off', run: { id: 'run-1' } });
    svc.getCommission.mockResolvedValue({ id: 'commission-1' });
    const res = await request(buildApp()).post('/api/creative-commission/commission-1/run');
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'skipped', reason: 'autonomy-off' });
  });

  it('maps a service NOT_FOUND to 404', async () => {
    runNowMock.mockRejectedValue(Object.assign(new Error('gone'), { code: 'NOT_FOUND' }));
    const res = await request(buildApp()).post('/api/creative-commission/missing/run');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/creative-commission/:id/feedback', () => {
  it('validates and forwards the reaction to the service', async () => {
    svc.submitCommissionFeedback.mockResolvedValue({ id: 'commission-1', feedback: [{ runId: 'run-A', rating: 'up' }] });
    const res = await request(buildApp())
      .post('/api/creative-commission/commission-1/feedback')
      .send({ runId: 'run-A', rating: 'up', note: 'more Magritte' });
    expect(res.status).toBe(201);
    expect(svc.submitCommissionFeedback).toHaveBeenCalledWith('commission-1', expect.objectContaining({
      runId: 'run-A', rating: 'up', note: 'more Magritte',
    }));
  });

  it('accepts null as taking the reaction back', async () => {
    svc.submitCommissionFeedback.mockResolvedValue({ id: 'commission-1', feedback: [] });
    const res = await request(buildApp()).post('/api/creative-commission/commission-1/feedback').send({ runId: 'run-A', rating: null });
    expect(res.status).toBe(201);
    expect(svc.submitCommissionFeedback).toHaveBeenCalledWith('commission-1', expect.objectContaining({ runId: 'run-A', rating: null }));
  });

  it('rejects a body missing runId with 400 (service not called)', async () => {
    const res = await request(buildApp())
      .post('/api/creative-commission/commission-1/feedback')
      .send({ rating: 'up' });
    expect(res.status).toBe(400);
    expect(svc.submitCommissionFeedback).not.toHaveBeenCalled();
  });

  it('rejects a zero numeric rating with 400 (meaningless)', async () => {
    const res = await request(buildApp())
      .post('/api/creative-commission/commission-1/feedback')
      .send({ runId: 'run-A', rating: 0 });
    expect(res.status).toBe(400);
    expect(svc.submitCommissionFeedback).not.toHaveBeenCalled();
  });

  it('maps a service NOT_FOUND to 404', async () => {
    svc.submitCommissionFeedback.mockRejectedValue(Object.assign(new Error('gone'), { code: 'NOT_FOUND' }));
    const res = await request(buildApp())
      .post('/api/creative-commission/missing/feedback')
      .send({ runId: 'run-A', rating: 'down' });
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/creative-commission/:id', () => {
  it('deletes the commission', async () => {
    svc.deleteCommission.mockResolvedValue({ id: 'commission-1', deleted: true });
    const res = await request(buildApp()).delete('/api/creative-commission/commission-1');
    expect(res.status).toBe(200);
    expect(svc.deleteCommission).toHaveBeenCalledWith('commission-1');
  });
});

describe('GET /api/creative-commission pagination (#17475)', () => {
  it('returns the legacy array when no pagination param is sent', async () => {
    svc.listCommissions.mockResolvedValue([{ id: 'commission-1' }]);
    const res = await request(buildApp()).get('/api/creative-commission');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 'commission-1' }]);
    expect(svc.listCommissionsPage).not.toHaveBeenCalled();
  });

  it('pushes a bounded page to the service and returns the envelope', async () => {
    svc.listCommissionsPage.mockResolvedValue({ items: [{ id: 'commission-2' }], total: 7 });
    const res = await request(buildApp()).get('/api/creative-commission?limit=5&offset=5');
    expect(res.status).toBe(200);
    expect(svc.listCommissionsPage).toHaveBeenCalledWith({ limit: 5, offset: 5 });
    expect(res.body).toEqual({ items: [{ id: 'commission-2' }], total: 7, limit: 5, offset: 5 });
    expect(svc.listCommissions).not.toHaveBeenCalled();
  });

  it('defaults limit to 100 when only offset is sent and rejects out-of-range values', async () => {
    svc.listCommissionsPage.mockResolvedValue({ items: [], total: 0 });
    await request(buildApp()).get('/api/creative-commission?offset=3');
    expect(svc.listCommissionsPage).toHaveBeenCalledWith({ limit: 100, offset: 3 });
    for (const bad of ['limit=501', 'limit=0', 'offset=-1', 'view=bogus']) {
      expect((await request(buildApp()).get(`/api/creative-commission?${bad}`)).status, bad).toBe(400);
    }
  });

  it('dispatches view=summary to summary service methods for unpaginated and paginated reads', async () => {
    const summaryRow = {
      id: 'commission-1', name: 'Nightly Surreal', enabled: true, targetAbility: 'video',
      sketchSet: false, schedule: { kind: 'DAILY', atLocalTime: '02:00' },
      assignment: { providerId: null, model: null }, lastOutcome: null, runs: [],
    };
    svc.listCommissionSummaries.mockResolvedValue([summaryRow]);
    const unpaged = await request(buildApp()).get('/api/creative-commission?view=summary');
    expect(unpaged.status).toBe(200);
    expect(unpaged.body).toEqual([summaryRow]);
    expect(svc.listCommissionSummaries).toHaveBeenCalledTimes(1);
    expect(svc.listCommissions).not.toHaveBeenCalled();

    svc.listCommissionSummariesPage.mockResolvedValue({ items: [summaryRow], total: 1 });
    const paged = await request(buildApp()).get('/api/creative-commission?view=summary&limit=20&offset=0');
    expect(paged.status).toBe(200);
    expect(svc.listCommissionSummariesPage).toHaveBeenCalledWith({ limit: 20, offset: 0 });
    expect(paged.body).toEqual({ items: [summaryRow], total: 1, limit: 20, offset: 0 });
    expect(svc.listCommissionsPage).not.toHaveBeenCalled();

    svc.listCommissions.mockResolvedValue([{ id: 'commission-1', brief: { intent: 'full' } }]);
    const full = await request(buildApp()).get('/api/creative-commission?view=full');
    expect(full.status).toBe(200);
    expect(svc.listCommissions).toHaveBeenCalledTimes(1);
  });
});

describe('DELETE /api/creative-commission/:id/runs/:runId', () => {
  it('removes the selected attempt only', async () => {
    svc.removeCommissionRun.mockResolvedValueOnce({ id: 'run-1', deleted: true });
    const res = await request(buildApp()).delete('/api/creative-commission/commission-1/runs/run-1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'run-1', deleted: true });
    expect(svc.removeCommissionRun).toHaveBeenCalledWith('commission-1', 'run-1');
    expect(svc.deleteCommission).not.toHaveBeenCalled();
  });
});
