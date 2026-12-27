import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { applyMeasuredFit, enrichCatalogWithVariants, searchHuggingFaceModels } from '../../services/huggingFaceCatalog.js';
import { getMeasuredFits } from '../../services/localModelAssessmentStore.js';
import { listModels } from '../../services/localLlm.js';
import { checkConversationalGemmaAccess } from '../../services/voice/conversationalGemmaAccess.js';
import {
  cancelConversationalGemmaSetup,
  getConversationalGemmaSetupStatus,
  startConversationalGemmaSetup,
} from '../../services/voice/conversationalGemmaSetup.js';
import { listUserModels } from '../../services/audioModels.js';
import catalogRoutes from './catalogRoutes.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set;
// swallow it here so expected 4xx/5xx tests don't trip unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/huggingFaceCatalog.js', () => ({
  searchHuggingFaceModels: vi.fn(),
  enrichCatalogWithVariants: vi.fn(),
  applyMeasuredFit: vi.fn(),
}));
vi.mock('../../services/localModelAssessmentStore.js', () => ({ getMeasuredFits: vi.fn() }));
vi.mock('../../services/localLlm.js', () => ({
  getBackend: vi.fn(),
  listModels: vi.fn(),
  listVisionModels: vi.fn(),
  listVisionDisabledProviderIds: vi.fn(),
  listToolUseModels: vi.fn(),
  listContextPlans: vi.fn(),
}));
vi.mock('../../services/voice/conversationalGemmaAccess.js', () => ({ checkConversationalGemmaAccess: vi.fn() }));
vi.mock('../../services/voice/conversationalGemmaSetup.js', () => ({
  cancelConversationalGemmaSetup: vi.fn(),
  getConversationalGemmaSetupStatus: vi.fn(),
  startConversationalGemmaSetup: vi.fn(),
}));
vi.mock('../../services/audioModels.js', () => ({ listUserModels: vi.fn() }));
vi.mock('../../services/pipeline/musicGen.js', () => ({ ENGINES: { 'example-engine-a': {}, 'example-engine-b': {} } }));

function makeApp({ auth = { enabled: false }, remoteAddress = '127.0.0.1' } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (remoteAddress) Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
    req.portosAuthContext = auth;
    next();
  });
  app.use('/api/local-llm', catalogRoutes);
  app.use(errorMiddleware);
  return app;
}

beforeEach(() => {
  vi.resetAllMocks();
  listModels.mockResolvedValue([]);
  getMeasuredFits.mockResolvedValue({});
  searchHuggingFaceModels.mockResolvedValue([]);
});

describe('Conversational Gemma routes', () => {
  it('probes Hugging Face access only from the explicit POST and returns the verdict', async () => {
    checkConversationalGemmaAccess.mockResolvedValueOnce({ status: 'ready' });
    const res = await request(makeApp()).post('/api/local-llm/conversational-gemma/access').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
    expect(checkConversationalGemmaAccess).toHaveBeenCalledOnce();
  });

  it('reports an unreachable Hugging Face as a 502 with its stable code', async () => {
    checkConversationalGemmaAccess.mockRejectedValueOnce(new ServerError('Could not verify access.', { status: 502, code: 'HF_ACCESS_CHECK_UNAVAILABLE' }));
    const res = await request(makeApp()).post('/api/local-llm/conversational-gemma/access').send({});
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: 'Could not verify access.', code: 'HF_ACCESS_CHECK_UNAVAILABLE' });
  });

  it('reads the machine-local setup status without starting or probing anything', async () => {
    const status = { state: 'idle', llamaServerInstalled: false };
    getConversationalGemmaSetupStatus.mockResolvedValueOnce(status);
    const res = await request(makeApp()).get('/api/local-llm/conversational-gemma/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
    expect(startConversationalGemmaSetup).not.toHaveBeenCalled();
    expect(checkConversationalGemmaAccess).not.toHaveBeenCalled();
  });

  it('starts the setup from the explicit POST and returns its snapshot', async () => {
    const snapshot = { state: 'running' };
    startConversationalGemmaSetup.mockResolvedValueOnce(snapshot);
    const res = await request(makeApp()).post('/api/local-llm/conversational-gemma/setup').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual(snapshot);
    expect(startConversationalGemmaSetup).toHaveBeenCalledOnce();
  });

  it('cancels the setup and returns the resulting snapshot', async () => {
    const snapshot = { state: 'cancelled' };
    cancelConversationalGemmaSetup.mockResolvedValueOnce(snapshot);
    const res = await request(makeApp()).post('/api/local-llm/conversational-gemma/cancel').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual(snapshot);
    expect(startConversationalGemmaSetup).not.toHaveBeenCalled();
  });

  it('surfaces a setup failure through the central error envelope', async () => {
    startConversationalGemmaSetup.mockRejectedValueOnce(new ServerError('Setup is already running.', { status: 409, code: 'SETUP_BUSY' }));
    const res = await request(makeApp()).post('/api/local-llm/conversational-gemma/setup').send({});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'Setup is already running.', code: 'SETUP_BUSY' });
  });
});

describe('GET /api/local-llm/huggingface-search', () => {
  it('forwards the user-added audio repos of every engine for the audio category', async () => {
    listUserModels.mockImplementation(async (id) => (id === 'example-engine-a'
      ? [{ repo: 'example-org/audio-a' }]
      : [{ repo: 'example-org/audio-b1' }, { repo: 'example-org/audio-b2' }]));
    const models = [{ id: 'example-org/audio-a' }];
    searchHuggingFaceModels.mockResolvedValueOnce(models);
    getMeasuredFits.mockResolvedValueOnce({ 'example-org/audio-a': { fit: 'good' } });

    const res = await request(makeApp()).get('/api/local-llm/huggingface-search?backend=ollama&category=audio&q=music&limit=5');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ backend: 'ollama', source: 'huggingface', models });
    expect(listUserModels.mock.calls.map(([id]) => id)).toEqual(['example-engine-a', 'example-engine-b']);
    expect(searchHuggingFaceModels).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backend: 'ollama', query: 'music', category: 'audio', limit: 5,
      installedAudioRepos: ['example-org/audio-a', 'example-org/audio-b1', 'example-org/audio-b2'],
    }));
    expect(applyMeasuredFit).toHaveBeenCalledExactlyOnceWith(models, { backend: 'ollama', measured: { 'example-org/audio-a': { fit: 'good' } } });
  });

  it('skips the audio registry for other categories', async () => {
    const res = await request(makeApp()).get('/api/local-llm/huggingface-search?backend=ollama&category=coding');
    expect(res.status).toBe(200);
    expect(listUserModels).not.toHaveBeenCalled();
    expect(searchHuggingFaceModels).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ category: 'coding', installedAudioRepos: [] }));
  });

  it('still answers, with no measured evidence, when the measured-fit read fails', async () => {
    const models = [{ id: 'example-org/example-model' }];
    searchHuggingFaceModels.mockResolvedValueOnce(models);
    getMeasuredFits.mockRejectedValueOnce(new Error('store unreadable'));

    const res = await request(makeApp()).get('/api/local-llm/huggingface-search?backend=ollama&q=example');

    expect(res.status).toBe(200);
    expect(res.body.models).toEqual(models);
    expect(applyMeasuredFit).toHaveBeenCalledExactlyOnceWith(models, { backend: 'ollama', measured: {} });
  });
});

describe('GET /api/local-llm/catalog host control', () => {
  it('keeps plain GET /api/local-llm/catalog open for non-host-control callers', async () => {
    const app = makeApp({ auth: { enabled: false }, remoteAddress: '192.0.2.10' });
    const res = await request(app).get('/api/local-llm/catalog?backend=ollama');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.models)).toBe(true);
    expect(enrichCatalogWithVariants).not.toHaveBeenCalled();
  });

  it.each(['1', 'true'])('refuses GET /api/local-llm/catalog?variants=%s for remote password-free callers with 403', async (variants) => {
    const app = makeApp({ auth: { enabled: false }, remoteAddress: '192.0.2.10' });
    const res = await request(app).get(`/api/local-llm/catalog?backend=ollama&variants=${variants}`);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(enrichCatalogWithVariants).not.toHaveBeenCalled();
    expect(listModels).not.toHaveBeenCalled();
  });

  it('refuses GET /api/local-llm/catalog?variants=1 for peer callers with 403', async () => {
    const app = makeApp({ auth: { enabled: true, authenticated: true, method: 'peer' }, remoteAddress: '192.0.2.10' });
    const res = await request(app).get('/api/local-llm/catalog?backend=ollama&variants=1');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(enrichCatalogWithVariants).not.toHaveBeenCalled();
  });

  it('allows GET /api/local-llm/catalog?variants=1 for local and authenticated operator callers', async () => {
    const localRes = await request(makeApp({ auth: { enabled: false }, remoteAddress: '127.0.0.1' }))
      .get('/api/local-llm/catalog?backend=ollama&variants=1');
    expect(localRes.status).toBe(200);
    expect(enrichCatalogWithVariants).toHaveBeenCalledTimes(1);

    const operatorRes = await request(makeApp({ auth: { enabled: true, authenticated: true, method: 'session' }, remoteAddress: '192.0.2.10' }))
      .get('/api/local-llm/catalog?backend=ollama&variants=true');
    expect(operatorRes.status).toBe(200);
    expect(enrichCatalogWithVariants).toHaveBeenCalledTimes(2);
  });

  it('omits reference-only entries by default and includes them when includeReferences=1 is passed', async () => {
    const app = makeApp();
    const defaultRes = await request(app).get('/api/local-llm/catalog?backend=ollama');
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body.models.some((m) => m.key === 'orcarouter-inkling-2-mini-abliterated')).toBe(false);
    expect(defaultRes.body.models.find((m) => m.key === 'gemma3-4b-it')?.gated).toBe(false);

    const withRefsRes = await request(app).get('/api/local-llm/catalog?backend=ollama&includeReferences=1');
    expect(withRefsRes.status).toBe(200);
    expect(withRefsRes.body.models.find((m) => m.key === 'orcarouter-inkling-2-mini-abliterated')).toMatchObject({
      installable: false,
      gated: true,
    });
  });
});
