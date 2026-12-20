import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import { deleteModel, installBackend, installModel } from '../../services/localLlm.js';
import { applyLocalPersistentMindSetup } from '../../services/localPersistentMindSetup.js';
import { resetProviderReadinessCache } from '../../services/provider/providerReadiness.js';
import backendRoutes from './backendRoutes.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set;
// swallow it here so expected 4xx/5xx tests don't trip unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/runtimeUpdateEvents.js', () => ({
  runtimeUpdateEvents: { emit: vi.fn() },
}));

vi.mock('../../services/localModelObservations.js', () => ({
  loadedObservation: { read: vi.fn() },
}));

vi.mock('../../services/modelScan.js', () => ({
  scanInBackground: vi.fn(),
}));

vi.mock('../../services/slotstreamModelManager.js', () => ({
  previewSlotstreamDownload: vi.fn(),
}));

vi.mock('../../services/mtplxModelManager.js', () => ({
  previewMtplxPull: vi.fn(),
}));

vi.mock('../../services/specDecodeModels.js', () => ({
  previewSpecDecodeDownload: vi.fn(),
}));

vi.mock('../../services/provider/providerReadiness.js', () => ({
  resetProviderReadinessCache: vi.fn(),
}));

vi.mock('../../services/localLlm.js', () => ({
  getStatus: vi.fn(),
  listActiveInstalls: vi.fn(),
  installModel: vi.fn(),
  cancelModelInstall: vi.fn(),
  previewInstallModel: vi.fn(),
  deleteModel: vi.fn(),
  switchBackend: vi.fn(),
  migrateBackend: vi.fn(),
  installBackend: vi.fn(),
  upgradeBackend: vi.fn(),
  controlOllamaServer: vi.fn(),
  describeInstallProgress: vi.fn(),
}));

vi.mock('../../services/localPersistentMindSetup.js', () => ({
  describeLocalPersistentMindSetup: vi.fn(),
  applyLocalPersistentMindSetup: vi.fn(),
}));

vi.mock('../../services/ollamaManager.js', () => ({
  unloadModel: vi.fn(),
}));

vi.mock('../../services/lmStudioManager.js', () => ({
  controlLmStudioServer: vi.fn(),
}));

function makeApp(emit = vi.fn()) {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo(emit));
  app.use('/api/local-llm', backendRoutes);
  app.use(errorMiddleware);
  return { app, emit };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/local-llm/persistent-mind-setup/apply', () => {
  it.each([
    ['unsupported providerId', { providerId: 'lmstudio' }],
    ['non-boolean setMindProfile', { setMindProfile: 'yes' }],
    ['unexpected extra field', { providerId: 'ollama', extra: true }],
  ])('rejects %s with 400 before applying setup or triggering side effects', async (_label, payload) => {
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/persistent-mind-setup/apply').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(applyLocalPersistentMindSetup).not.toHaveBeenCalled();
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('providers:changed');
  });

  it('applies setup, resets provider readiness cache, and broadcasts providers:changed to operators on 200', async () => {
    const outcome = { success: true, providerId: 'ollama', modelId: 'example-model:latest' };
    applyLocalPersistentMindSetup.mockResolvedValueOnce(outcome);

    const { app, emit } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/persistent-mind-setup/apply')
      .send({ providerId: 'ollama', setMindProfile: true, modelId: '  example-model:latest  ' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(applyLocalPersistentMindSetup).toHaveBeenCalledExactlyOnceWith({
      providerId: 'ollama',
      setMindProfile: true,
      modelId: 'example-model:latest',
    });
    expect(resetProviderReadinessCache).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledExactlyOnceWith('providers:changed');
  });

  it('returns 400 with context.applicable=true when setup fails on an applicable host without triggering success side effects', async () => {
    applyLocalPersistentMindSetup.mockResolvedValueOnce({
      success: false,
      error: 'No compatible model installed yet',
      status: { applicable: true },
    });

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/persistent-mind-setup/apply').send({});

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: 'No compatible model installed yet',
      code: 'BAD_REQUEST',
      context: { applicable: true },
    });
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('providers:changed');
  });

  it.each([
    ['explicitly false', { success: false, status: { applicable: false } }],
    ['missing status', { success: false }],
    ['non-boolean truthy value', { success: false, status: { applicable: 'yes' } }],
  ])('returns 400 with context.applicable=false and default error message when %s', async (_label, outcome) => {
    applyLocalPersistentMindSetup.mockResolvedValueOnce(outcome);

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/persistent-mind-setup/apply').send({});

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: 'Could not apply local Persistent Mind setup',
      code: 'BAD_REQUEST',
      context: { applicable: false },
    });
    expect(resetProviderReadinessCache).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('providers:changed');
  });
});

describe('POST /api/local-llm/install', () => {
  const payload = { backend: 'ollama', modelId: 'example-model:7b' };
  const scope = { scope: 'model-install', backend: 'ollama', modelId: 'example-model:7b' };

  it('forwards a structured failure code on 502 and ends operator progress with an error frame', async () => {
    installModel.mockResolvedValueOnce({ success: false, error: 'This model needs a newer Ollama.', code: 'OLLAMA_OUTDATED' });

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install').send(payload);

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: 'This model needs a newer Ollama.',
      code: 'OLLAMA_OUTDATED',
      context: { modelId: 'example-model:7b' },
    });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', { event: 'error', message: 'This model needs a newer Ollama.', ...scope });
  });

  it('answers a soft failure without a code as a generic 502', async () => {
    installModel.mockResolvedValueOnce({ success: false });

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install').send(payload);

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: 'Install failed', code: 'BAD_GATEWAY', context: { modelId: 'example-model:7b' } });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', { event: 'error', message: 'Install failed', ...scope });
  });

  it('ends the progress banner with an error frame when the install rejects', async () => {
    installModel.mockRejectedValueOnce(new Error('pull stream dropped'));

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install').send(payload);

    expect(res.status).toBe(500);
    const frames = emit.mock.calls.filter(([event]) => event === 'localLlm:progress').map(([, frame]) => frame);
    expect(frames).toEqual([
      expect.objectContaining({ event: 'start', ...scope }),
      { event: 'error', message: 'Install failed: pull stream dropped', ...scope },
    ]);
  });
});

describe('POST /api/local-llm/delete', () => {
  it.each([
    ['unknown backend', { backend: 'llama', modelId: 'example:7b' }],
    ['missing modelId', { backend: 'ollama' }],
    ['leading-dash modelId', { backend: 'lmstudio', modelId: '--all' }],
    ['control-char modelId', { backend: 'ollama', modelId: 'example\n7b' }],
  ])('rejects %s with 400 before calling deleteModel', async (_label, payload) => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/delete').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(deleteModel).not.toHaveBeenCalled();
  });

  it('deletes the requested model and returns 200 with success payload', async () => {
    deleteModel.mockResolvedValueOnce({ success: true, backend: 'ollama', modelId: 'example:7b' });

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/delete')
      .send({ backend: 'ollama', modelId: 'example:7b' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, backend: 'ollama', modelId: 'example:7b' });
    expect(deleteModel).toHaveBeenCalledExactlyOnceWith('ollama', 'example:7b');
  });

  it.each([
    ['explicit error', { success: false, error: 'Model is busy' }, 'Model is busy'],
    ['fallback error', { success: false }, 'Delete failed'],
  ])('maps deleteModel failure (%s) to 502 with modelId context', async (_label, outcome, expectedError) => {
    deleteModel.mockResolvedValueOnce(outcome);

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/delete')
      .send({ backend: 'lmstudio', modelId: 'example-org/model@Q4_K_M' });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: expectedError,
      code: 'BAD_GATEWAY',
      context: { modelId: 'example-org/model@Q4_K_M' },
    });
  });
});

describe('POST /api/local-llm/install-backend', () => {
  it.each([
    ['missing backend', {}],
    ['unsupported backend', { backend: 'llama' }],
  ])('rejects %s with 400 without calling installBackend or emitting progress', async (_label, payload) => {
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install-backend').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(installBackend).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('localLlm:progress', expect.anything());
  });

  it('streams progress frames and emits a complete frame for Ollama without note on 200', async () => {
    const outcome = { success: true, backend: 'ollama' };
    installBackend.mockImplementationOnce(async (_backend, onProgress) => {
      onProgress({ event: 'start', message: 'Downloading Ollama…' });
      return outcome;
    });

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install-backend').send({ backend: 'ollama' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(installBackend).toHaveBeenCalledExactlyOnceWith('ollama', expect.any(Function));
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'start',
      message: 'Downloading Ollama…',
    });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'complete',
      message: 'Ollama installed',
    });
  });

  it('includes backend display name and note in complete frame for LM Studio on 200', async () => {
    const outcome = { success: true, backend: 'lmstudio', note: 'Launch app once to finish setup' };
    installBackend.mockResolvedValueOnce(outcome);

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install-backend').send({ backend: 'lmstudio' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'complete',
      message: 'LM Studio installed — Launch app once to finish setup',
    });
  });

  it.each([
    ['explicit error', { success: false, error: 'Homebrew exited 1' }, 'Homebrew exited 1'],
    ['fallback error', { success: false }, 'Install failed'],
  ])('emits an error frame and responds 502 with backend context on soft failure (%s)', async (_label, outcome, expectedError) => {
    installBackend.mockResolvedValueOnce(outcome);

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install-backend').send({ backend: 'ollama' });

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: expectedError,
      code: 'BAD_GATEWAY',
      context: { backend: 'ollama' },
    });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'error',
      message: expectedError,
    });
  });

  it('emits an error progress frame and surfaces 500 when installBackend rejects', async () => {
    installBackend.mockRejectedValueOnce(new Error('spawn EACCES'));

    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/install-backend').send({ backend: 'lmstudio' });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      error: 'spawn EACCES',
      code: 'INTERNAL_ERROR',
    });
    expect(emit).toHaveBeenCalledWith('localLlm:progress', {
      event: 'error',
      message: 'Install failed: spawn EACCES',
    });
  });
});
