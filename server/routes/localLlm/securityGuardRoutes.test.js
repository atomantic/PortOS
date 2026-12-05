import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import {
  cancelModelAbuseGuardCandidateInstall,
  getModelAbuseGuardCandidateStatus,
  installModelAbuseGuardCandidate,
  removeModelAbuseGuardCandidate,
} from '../../services/modelAbuseGuardCandidate.js';
import { readModelAbuseGuardShadowStats } from '../../services/modelAbuseGuardShadow.js';
import { installModelAbuseGuard, runModelAbuseScan } from '../../services/modelAbuseGuard.js';
import securityGuardRoutes from './securityGuardRoutes.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set;
// swallow it here so expected 4xx/5xx tests don't trip unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/modelAbuseGuard.js', () => ({
  getModelAbuseGuardStatus: vi.fn(),
  installModelAbuseGuard: vi.fn(),
  cancelModelAbuseGuardInstall: vi.fn(),
  runModelAbuseScan: vi.fn(),
}));
vi.mock('../../services/modelAbuseGuardCandidate.js', () => ({
  getModelAbuseGuardCandidateStatus: vi.fn(),
  installModelAbuseGuardCandidate: vi.fn(),
  cancelModelAbuseGuardCandidateInstall: vi.fn(),
  removeModelAbuseGuardCandidate: vi.fn(),
}));
vi.mock('../../services/modelAbuseGuardShadow.js', () => ({ readModelAbuseGuardShadowStats: vi.fn() }));

function makeApp(emit = vi.fn()) {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo(emit));
  app.use('/api/local-llm', securityGuardRoutes);
  app.use(errorMiddleware);
  return { app, emit };
}

const absent = { id: 'prompt-injection-guard-base', ready: false, installing: false, setupState: 'not-installed' };
const agreement = { sources: [], totals: { compared: 0, agreementRate: null } };

beforeEach(() => {
  vi.clearAllMocks();
  getModelAbuseGuardCandidateStatus.mockResolvedValue(absent);
  readModelAbuseGuardShadowStats.mockResolvedValue(agreement);
});

describe('shadow guard candidate routes (#21704)', () => {
  it('reads the install state and the agreement counts without installing or scoring', async () => {
    const { app } = makeApp();
    const status = await request(app).get('/api/local-llm/security-guard/candidate/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual(absent);
    const counts = await request(app).get('/api/local-llm/security-guard/candidate/agreement');
    expect(counts.status).toBe(200);
    expect(counts.body).toEqual(agreement);
    expect(installModelAbuseGuardCandidate).not.toHaveBeenCalled();
    expect(runModelAbuseScan).not.toHaveBeenCalled();
  });

  it('installs only from its own explicit request, with progress under its own scope', async () => {
    const result = { ...absent, ok: true, ready: true, setupState: 'ready' };
    installModelAbuseGuardCandidate.mockImplementationOnce(async ({ onEvent }) => {
      onEvent({ event: 'stage', message: 'Downloading the pinned model files…', stage: 'model' });
      return result;
    });
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/security-guard/candidate/install').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
    expect(installModelAbuseGuardCandidate).toHaveBeenCalledExactlyOnceWith({ onEvent: expect.any(Function) });
    expect(emit).toHaveBeenCalledExactlyOnceWith('localLlm:progress', {
      event: 'stage', message: 'Downloading the pinned model files…', scope: 'security-guard-candidate', stage: 'model',
    });
    expect(installModelAbuseGuard).not.toHaveBeenCalled();
  });

  it('does not install the candidate from any Prompt Guard route, a status read, a cancel or a remove', async () => {
    const { app } = makeApp();
    installModelAbuseGuard.mockResolvedValue({ ok: true });
    runModelAbuseScan.mockResolvedValue({ ok: true, safe: true, code: 'security-guard-passed', layers: {} });
    removeModelAbuseGuardCandidate.mockResolvedValue({ ok: true, ...absent });
    for (const [method, path, body] of [
      ['post', '/api/local-llm/security-guard/install', {}],
      ['post', '/api/local-llm/security-guard/install/cancel', {}],
      ['post', '/api/local-llm/security-guard/scan', { content: 'Synthetic text.' }],
      ['get', '/api/local-llm/security-guard/candidate/status'],
      ['get', '/api/local-llm/security-guard/candidate/agreement'],
      ['post', '/api/local-llm/security-guard/candidate/install/cancel', {}],
      ['delete', '/api/local-llm/security-guard/candidate'],
      // Not routes: nothing promotes, selects or enables the candidate.
      ['post', '/api/local-llm/security-guard/candidate', { install: true }],
      ['put', '/api/local-llm/security-guard/candidate', { acting: true }],
      ['post', '/api/local-llm/security-guard/candidate/promote', {}],
      ['post', '/api/local-llm/security-guard/candidate/scan', { content: 'Synthetic text.' }],
    ]) {
      const call = request(app)[method](path);
      await (body ? call.send(body) : call);
    }
    expect(installModelAbuseGuardCandidate).not.toHaveBeenCalled();
  });

  it.each([
    ['guard-candidate-python-unavailable', 502, 'Install Python 3.11 or newer on this machine, restart PortOS if needed to detect it, then retry.'],
    ['guard-candidate-runtime-install-failed', 502, 'Classifier package installation failed. Check internet access and Python compatibility, then retry.'],
    ['guard-candidate-model-download-failed', 502, 'The candidate model download failed. Check internet access and free disk space, then retry.'],
    ['guard-candidate-model-hash-mismatch', 502, 'A downloaded model file did not match its pinned SHA-256 and was deleted. Retry the install.'],
    ['guard-candidate-self-test-failed', 502, 'The candidate could not complete its local verification. Retry the install.'],
    ['guard-candidate-install-cancelled', 409, 'The candidate install was cancelled.'],
    ['guard-candidate-unavailable', 503, "This server does not own the install's local runtimes."],
    ['guard-candidate-install-failed', 502, 'The candidate install failed.'],
    [undefined, 502, 'The candidate install failed.'],
  ])('reports %s as an actionable failure and tells operators', async (code, status, message) => {
    installModelAbuseGuardCandidate.mockResolvedValueOnce({ ok: false, code });
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/security-guard/candidate/install').send({});
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ error: message, code: code ?? 'guard-candidate-install-failed' });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', { event: 'error', message, scope: 'security-guard-candidate', stage: undefined });
  });

  it('adds the failed stage and its repair action to an install failure', async () => {
    installModelAbuseGuardCandidate.mockResolvedValueOnce({
      ok: false, code: 'guard-candidate-runtime-install-failed',
      diagnostic: { stage: 'packages', message: 'A package index was unreachable.', action: 'Check the network and retry.' },
    });
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/security-guard/candidate/install').send({});
    const message = 'Classifier package installation failed. Check internet access and Python compatibility, then retry. A package index was unreachable. Check the network and retry.';
    expect(res.body).toMatchObject({ error: message });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', { event: 'error', message, scope: 'security-guard-candidate', stage: 'packages' });
  });

  it('cancels a running install and says whether there was one', async () => {
    cancelModelAbuseGuardCandidateInstall.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const { app } = makeApp();
    expect((await request(app).post('/api/local-llm/security-guard/candidate/install/cancel').send({})).body).toEqual({ cancelled: true });
    expect((await request(app).post('/api/local-llm/security-guard/candidate/install/cancel').send({})).body).toEqual({ cancelled: false });
  });

  it('removes the candidate, and refuses while it is being installed', async () => {
    removeModelAbuseGuardCandidate.mockResolvedValueOnce({ ok: true, ...absent });
    const { app } = makeApp();
    const removed = await request(app).delete('/api/local-llm/security-guard/candidate');
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true, ...absent });
    removeModelAbuseGuardCandidate.mockResolvedValueOnce({ ok: false, code: 'guard-candidate-busy' });
    const busy = await request(app).delete('/api/local-llm/security-guard/candidate');
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ code: 'guard-candidate-busy', error: 'The candidate is being installed. Cancel the install before removing it.' });
  });
});
