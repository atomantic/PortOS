import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import { cancelJevInstall, getJevStatus, installJev, stopJevSidecar } from '../../services/jev.js';
import { describeJevHeads, discardJevHead } from '../../services/jevHeads.js';
import { isJevTrainingRunning, trainScopeAdherenceHead } from '../../services/jevTraining.js';
import jevRoutes from './jevRoutes.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set;
// swallow it here so expected 4xx/5xx tests don't trip unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/settings.js', () => ({
  readSettingsStrict: vi.fn(),
  updateSettingsWith: vi.fn(),
}));

vi.mock('../../services/jev.js', () => ({
  cancelJevInstall: vi.fn(),
  decide: vi.fn(),
  getJevStatus: vi.fn(),
  installJev: vi.fn(),
  stopJevSidecar: vi.fn(),
}));

vi.mock('../../services/jevRouter.js', () => ({
  readJevDecisionStats: vi.fn(),
}));

vi.mock('../../services/jevHeads.js', () => ({
  describeJevHeads: vi.fn(),
  adoptJevHead: vi.fn(),
  discardJevHead: vi.fn(),
}));

vi.mock('../../services/jevTraining.js', () => ({
  isJevTrainingRunning: vi.fn(),
  trainScopeAdherenceHead: vi.fn(),
  cancelJevTraining: vi.fn(),
}));

const operator = { enabled: true, authenticated: true, method: 'session' };
const peer = { ...operator, method: 'peer' };

function makeApp(emit = vi.fn(), auth) {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo(emit));
  app.use((req, _res, next) => {
    req.portosAuthContext = auth;
    next();
  });
  app.use('/api/local-llm', jevRoutes);
  app.use(errorMiddleware);
  return { app, emit };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// An open status read must not let a non-operator caller make the server spawn a
// fresh Python probe per request (#24184); only the operator forces a live probe.
describe('GET /api/local-llm/jev/status', () => {
  it.each([
    ['an operator session', operator, false],
    ['a peer credential', peer, true],
    ['an unauthenticated caller', undefined, true],
  ])('reads the scorer status for %s', async (_label, auth, reuseProbe) => {
    const status = { ready: true, installed: true };
    getJevStatus.mockResolvedValueOnce(status);
    const res = await request(makeApp(vi.fn(), auth).app).get('/api/local-llm/jev/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
    expect(getJevStatus).toHaveBeenCalledExactlyOnceWith({ reuseProbe });
  });
});

describe('POST /api/local-llm/jev/install', () => {
  it('forwards progress events to operators with scope jev and returns 200 on success', async () => {
    const result = { ok: true, ready: true, version: '1.0.0' };
    installJev.mockImplementationOnce(async ({ onEvent }) => {
      onEvent({ event: 'start', message: 'Creating venv', stage: 'venv' });
      onEvent({ event: 'complete', message: 'Jev ready', stage: 'done' });
      return result;
    });

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/install');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'start',
      message: 'Creating venv',
      scope: 'jev',
      stage: 'venv',
    });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'complete',
      message: 'Jev ready',
      scope: 'jev',
      stage: 'done',
    });
  });

  it.each([
    [
      'jev-python-unavailable',
      'Install Python 3.11 or newer on this machine, restart PortOS if needed to detect it, then refresh Local Classifier status.',
    ],
    [
      'jev-runtime-install-failed',
      'Scorer package installation failed. Check internet access and Python compatibility, then retry from Models → Decision Classifiers → Local Classifier.',
    ],
    [
      'jev-model-download-failed',
      'The pinned Local Classifier model snapshot could not be downloaded. Check internet access and free disk space, then retry.',
    ],
  ])('translates %s into an actionable 502 and emits operator error progress', async (code, expectedMessage) => {
    installJev.mockResolvedValueOnce({ ok: false, code });

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/install');

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: expectedMessage, code });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'error',
      message: expectedMessage,
      scope: 'jev',
      stage: undefined,
    });
  });

  it('appends diagnostic message and action and preserves diagnostic stage on 502', async () => {
    installJev.mockResolvedValueOnce({
      ok: false,
      code: 'jev-model-download-failed',
      diagnostic: {
        stage: 'download',
        message: 'Disk full.',
        action: 'Free 2 GB and retry.',
      },
    });

    const expectedMessage = 'The pinned Local Classifier model snapshot could not be downloaded. Check internet access and free disk space, then retry. Disk full. Free 2 GB and retry.';
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/install');

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: expectedMessage, code: 'jev-model-download-failed' });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'error',
      message: expectedMessage,
      scope: 'jev',
      stage: 'download',
    });
  });

  it.each([
    ['unrecognized code', { ok: false, code: 'jev-custom-failure' }, 'jev-custom-failure'],
    ['missing code', { ok: false }, 'jev-install-failed'],
    ['null result', null, 'jev-install-failed'],
  ])('falls back to raw/default code for %s with 502 and operator error progress', async (_label, outcome, expectedCode) => {
    installJev.mockResolvedValueOnce(outcome);

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/install');

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: expectedCode, code: expectedCode });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'error',
      message: expectedCode,
      scope: 'jev',
      stage: undefined,
    });
  });
});

describe('POST /api/local-llm/jev/install/cancel and /jev/unload', () => {
  it('cancels an active jev install', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/install/cancel');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cancelled: true });
    expect(cancelJevInstall).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('reports stopJevSidecar()=%s from /jev/unload', async (stopped) => {
    stopJevSidecar.mockReturnValueOnce(stopped);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/unload');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ unloaded: stopped });
    expect(stopJevSidecar).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/local-llm/jev/heads', () => {
  it('merges described head state with the live training flag', async () => {
    describeJevHeads.mockResolvedValueOnce({ decisions: { 'scope-adherence': { adopted: null, candidate: null } } });
    isJevTrainingRunning.mockReturnValueOnce(true);

    const { app } = makeApp();
    const res = await request(app).get('/api/local-llm/jev/heads');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      decisions: { 'scope-adherence': { adopted: null, candidate: null } },
      training: true,
    });
  });
});

describe('POST /api/local-llm/jev/heads/train', () => {
  it.each([
    ['unknown architecture', { architecture: 'transformer' }],
    ['disallowed extra field', { architecture: 'linear', repoPath: '/tmp/other' }],
  ])('rejects %s with 400 before invoking the trainer', async (_label, payload) => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/train').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(trainScopeAdherenceHead).not.toHaveBeenCalled();
  });

  it('forwards validated architecture and returns 200 on success', async () => {
    const outcome = { ok: true, decisionId: 'scope-adherence', architecture: 'mlp1' };
    trainScopeAdherenceHead.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/train').send({ architecture: 'mlp1' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(trainScopeAdherenceHead).toHaveBeenCalledExactlyOnceWith({ architecture: 'mlp1' });
  });

  it('returns 200 without mapping to 502 when training was cancelled', async () => {
    const outcome = { ok: false, cancelled: true, code: 'jev-head-training-cancelled' };
    trainScopeAdherenceHead.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/train').send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(trainScopeAdherenceHead).toHaveBeenCalledExactlyOnceWith({ architecture: undefined });
  });

  it.each([
    ['known refusal', { ok: false, code: 'jev-head-runtime-unavailable' }, 503, 'jev-head-runtime-unavailable', /must be installed and ready/],
    ['missing code fallback', { ok: false }, 502, 'jev-head-training-failed', /^Training a project head failed\.$/],
  ])('maps a non-cancelled failure (%s)', async (_label, outcome, status, code, message) => {
    trainScopeAdherenceHead.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/train').send({ architecture: 'linear' });

    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ error: expect.stringMatching(message), code });
  });
});

describe('POST /api/local-llm/jev/heads/discard', () => {
  const decisionId = 'scope-adherence';

  it('discards the candidate head when adopted is omitted', async () => {
    const outcome = { discarded: true, decisionId, candidate: true };
    discardJevHead.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/discard').send({ decisionId });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(discardJevHead).toHaveBeenCalledExactlyOnceWith(decisionId, { candidate: true });
  });

  it('discards the candidate head when adopted is false', async () => {
    const outcome = { discarded: true, decisionId, candidate: true };
    discardJevHead.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/discard').send({ decisionId, adopted: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(discardJevHead).toHaveBeenCalledExactlyOnceWith(decisionId, { candidate: true });
  });

  it('rolls back the adopted production head (candidate: false) only when adopted is true', async () => {
    const outcome = { discarded: true, decisionId, candidate: false };
    discardJevHead.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/discard').send({ decisionId, adopted: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(discardJevHead).toHaveBeenCalledExactlyOnceWith(decisionId, { candidate: false });
  });

  it.each([
    ['missing decisionId', {}],
    ['unknown decisionId', { decisionId: 'unknown-decision' }],
    ['non-boolean adopted', { decisionId, adopted: 'true' }],
    ['unexpected extra field', { decisionId, candidate: false }],
  ])('rejects %s with 400 before invoking the head store', async (_label, payload) => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/jev/heads/discard').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(discardJevHead).not.toHaveBeenCalled();
  });
});
