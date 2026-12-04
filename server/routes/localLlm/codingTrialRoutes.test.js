import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import { cancelCodingTrials, getCodingTrials, startCodingTrials } from '../../services/codingTrials.js';
import codingTrialRoutes from './codingTrialRoutes.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set;
// swallow it here so expected 4xx/5xx tests don't trip unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/codingTrials.js', () => ({
  getCodingTrials: vi.fn(),
  startCodingTrials: vi.fn(),
  cancelCodingTrials: vi.fn(),
}));

const RUN_ID = '11111111-1111-4111-8111-111111111111';

function makeApp(emit = vi.fn()) {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo(emit));
  app.use('/api/local-llm', codingTrialRoutes);
  app.use(errorMiddleware);
  return { app, emit };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/local-llm/coding-trials', () => {
  it('returns coding trial history, candidates, and active run snapshot', async () => {
    const payload = {
      runs: [{ id: RUN_ID, status: 'completed' }],
      candidates: [{ id: 'alpha-preset', label: 'Alpha' }, { id: 'beta-preset', label: 'Beta' }],
      unavailable: null,
      active: null,
      suiteVersion: 1,
      timeoutMs: 300000,
    };
    getCodingTrials.mockResolvedValueOnce(payload);

    const { app } = makeApp();
    const res = await request(app).get('/api/local-llm/coding-trials');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(payload);
    expect(getCodingTrials).toHaveBeenCalledTimes(1);
    expect(startCodingTrials).not.toHaveBeenCalled();
    expect(cancelCodingTrials).not.toHaveBeenCalled();
  });
});

describe('POST /api/local-llm/coding-trials', () => {
  it.each([
    ['missing presets', {}],
    ['fewer than two presets', { presets: ['alpha-preset'] }],
    ['duplicate presets', { presets: ['alpha-preset', 'alpha-preset'] }],
    ['more than eight presets', { presets: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }],
    ['invalid preset characters', { presets: ['alpha-preset', 'Bad_Preset_1'] }],
    ['unexpected extra field', { presets: ['alpha-preset', 'beta-preset'], extra: true }],
  ])('rejects %s with 400 before starting a run or emitting events', async (_label, payload) => {
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/coding-trials').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(startCodingTrials).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('localLlm:coding-trials:changed', expect.anything());
  });

  it('starts the coding trial suite with 202 and broadcasts localLlm:coding-trials:changed to operators', async () => {
    const run = { id: RUN_ID, status: 'running', presets: ['alpha-preset', 'beta-preset'] };
    const snapshot = { id: RUN_ID, status: 'running', current: 'alpha-preset' };
    startCodingTrials.mockImplementationOnce(async (_presets, onChange) => {
      onChange(snapshot);
      return run;
    });

    const { app, emit } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/coding-trials')
      .send({ presets: ['alpha-preset', 'beta-preset'], passes: 3 });

    expect(res.status).toBe(202);
    expect(res.body).toEqual(run);
    expect(startCodingTrials).toHaveBeenCalledExactlyOnceWith(
      ['alpha-preset', 'beta-preset'],
      expect.any(Function),
      { passes: 3 },
    );
    expect(emit).toHaveBeenCalledExactlyOnceWith('localLlm:coding-trials:changed', snapshot);
  });

  it('surfaces a busy-run conflict from the service as 409', async () => {
    startCodingTrials.mockRejectedValueOnce(
      new ServerError('A coding trial is already in progress.', { status: 409, code: 'CODING_TRIAL_BUSY' }),
    );

    const { app, emit } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/coding-trials')
      .send({ presets: ['alpha-preset', 'beta-preset'] });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'A coding trial is already in progress.',
      code: 'CODING_TRIAL_BUSY',
    });
    expect(emit).not.toHaveBeenCalledWith('localLlm:coding-trials:changed', expect.anything());
  });
});

describe('POST /api/local-llm/coding-trials/cancel', () => {
  it.each([
    ['missing id', {}],
    ['non-uuid id', { id: 'not-a-uuid' }],
    ['unexpected extra field', { id: RUN_ID, force: true }],
  ])('rejects %s with 400 before invoking cancelCodingTrials', async (_label, payload) => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/coding-trials/cancel').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(cancelCodingTrials).not.toHaveBeenCalled();
  });

  it('cancels the active coding trial and returns 200 with the updated snapshot', async () => {
    const cancelling = { id: RUN_ID, status: 'cancelling' };
    cancelCodingTrials.mockReturnValueOnce(cancelling);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/coding-trials/cancel').send({ id: RUN_ID });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(cancelling);
    expect(cancelCodingTrials).toHaveBeenCalledExactlyOnceWith(RUN_ID);
  });

  it('surfaces a not-running conflict from the service as 409', async () => {
    cancelCodingTrials.mockImplementationOnce(() => {
      throw new ServerError('This coding trial is no longer running.', { status: 409, code: 'CODING_TRIAL_NOT_RUNNING' });
    });

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/coding-trials/cancel').send({ id: RUN_ID });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'This coding trial is no longer running.',
      code: 'CODING_TRIAL_NOT_RUNNING',
    });
  });
});
