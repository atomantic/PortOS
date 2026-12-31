/**
 * The report against the real Ollama and LM Studio services, with only HTTP
 * stubbed: which requests reach each daemon, and what a failed one reads as.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

vi.mock('../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()),
  dirSize: vi.fn(async () => 100),
}));
vi.mock('./modelDeduplication.js', () => ({ scanModelDuplicates: vi.fn(async () => ({ items: [] })) }));
vi.mock('../lib/db.js', () => ({ query: vi.fn(async () => ({ rows: [{ bytes: '1' }] })) }));
vi.mock('./dataManager.js', () => ({ getDataOverview: vi.fn(async () => ({ totalSize: 1, categories: [] })) }));
vi.mock('./mediaModelStorage.js', () => ({
  listHfModelStorage: vi.fn(async () => ({ totalBytes: 0, models: [] })),
  listLoraStorage: vi.fn(async () => ({ totalBytes: 0, loras: [] })),
}));
vi.mock('./modelStoreStorage.js', () => ({ listModelStore: vi.fn(async () => ({ totalBytes: 0, items: [] })) }));
vi.mock('./ollamaDiskImport.js', () => ({ listStoredModels: vi.fn(async () => []) }));
vi.mock('./mediaJobQueue/index.js', () => ({ getQueueCapacity: vi.fn(() => ({ totals: { queued: 0, running: 0 }, byKind: {} })) }));
vi.mock('./cos/cosTaskStore.js', () => ({ getAllTasks: vi.fn(async () => ({})) }));
vi.mock('./cos/cos.js', () => ({ getStatus: vi.fn(async () => ({})) }));
vi.mock('./cos/cosAgentLifecycle.js', () => ({ getAgents: vi.fn(async () => []) }));
vi.mock('./settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('./modelManifest.js', () => ({ getModelManifest: vi.fn(), reconcileModelManifest: vi.fn(async () => null) }));

let modelsDir;
let report;
let fileUtils;
let requests;
let daemons;

const json = (body) => Response.json(body);
const failed = () => new Response('', { status: 500 });

const RESPONSES = {
  '/api/version': () => json({ version: '1' }),
  '/api/tags': (state) => state === 'list-fails' ? failed() : json({ models: [{ name: 'example:latest', size: 100 }] }),
  '/api/ps': (state) => state === 'list-fails' ? failed() : json({ models: [{ name: 'example:latest', size_vram: 80 }] }),
  '/v1/models': () => json({ data: [{ id: 'example/model' }] }),
  '/api/v0/models': (state) => state === 'list-fails' ? failed() : json({ data: [
    { id: 'example/model', state: 'loaded' },
    { id: 'example/idle', state: 'not-loaded' },
  ] }),
};
const OLLAMA_PATHS = ['/api/version', '/api/tags', '/api/ps', '/api/show'];

const sent = (backend) => requests.filter((url) => OLLAMA_PATHS.includes(url) === (backend === 'ollama'));
const errorsFor = (result, backend) => result.sourceErrors.filter((id) => id.startsWith(`${backend}-`)).sort();

beforeAll(async () => {
  modelsDir = await mkdtemp(path.join(os.tmpdir(), 'portos-probe-models-'));
  await mkdir(path.join(modelsDir, 'example', 'model'), { recursive: true });
});
afterAll(() => rm(modelsDir, { recursive: true, force: true }));

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('LM_STUDIO_MODELS_DIR', modelsDir);
  requests = [];
  daemons = { ollama: 'up', lmstudio: 'up' };
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    const state = daemons[OLLAMA_PATHS.includes(pathname) ? 'ollama' : 'lmstudio'];
    if (state === 'down') throw new Error('ECONNREFUSED');
    return RESPONSES[pathname]?.(state) ?? failed();
  }));
  fileUtils = await import('../lib/fileUtils.js');
  fileUtils.dirSize.mockClear();
  ({ buildSystemResourceReport: report } = await import('./systemResources.js'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('system resource report daemon requests', () => {
  it('asks each healthy daemon once and sizes LM Studio from the model listing', async () => {
    const result = await report();

    expect(sent('ollama').sort()).toEqual(['/api/ps', '/api/tags', '/api/version']);
    expect(sent('lmstudio')).toEqual(['/v1/models', '/api/v0/models']);
    expect(errorsFor(result, 'ollama')).toEqual([]);
    expect(errorsFor(result, 'lmstudio')).toEqual([]);
    expect(result.models.loaded.map((model) => model.id).sort()).toEqual(['lmstudio:example/model', 'ollama:example:latest']);
    expect(result.storageAreas.find((area) => area.id === 'lmstudio')).toMatchObject({ sizeBytes: 100, status: 'ready' });
    expect(fileUtils.dirSize.mock.calls.map(([dir]) => dir)).not.toContain(modelsDir);
  });

  it('sends a stopped daemon one request and reports it as unreadable, not empty', async () => {
    daemons = { ollama: 'down', lmstudio: 'down' };
    const result = await report();

    expect(sent('ollama')).toEqual(['/api/version']);
    expect(sent('lmstudio')).toEqual(['/v1/models']);
    expect(errorsFor(result, 'ollama')).toEqual(['ollama-backend', 'ollama-residency']);
    expect(errorsFor(result, 'lmstudio')).toEqual(['lmstudio-backend', 'lmstudio-residency']);
    expect(result.models.downloaded.find((model) => model.id === 'lmstudio:example/model'))
      .toMatchObject({ residencyUnknown: true });
  });

  it('keeps failed model lists distinct from empty ones', async () => {
    daemons = { ollama: 'list-fails', lmstudio: 'list-fails' };
    const result = await report();

    expect(errorsFor(result, 'ollama')).toEqual(['ollama-residency']);
    // The compatibility list still answers residency for an older LM Studio.
    expect(errorsFor(result, 'lmstudio')).toEqual(['lmstudio-catalog']);
    expect(result.models.loaded.map((model) => model.id)).toEqual(['lmstudio:example/model']);
  });

  it('refreshes the LM Studio loaded-model cache from the list it read', async () => {
    const lmStudio = await import('./lmStudioManager.js');
    await report();
    requests = [];

    expect((await lmStudio.getLoadedModels()).map((model) => model.id)).toEqual(['example/model']);
    expect(requests).toEqual([]);
  });

  it('walks the LM Studio root only when the listing fails', async () => {
    fileUtils.dirSize.mockImplementation(async (dir) => {
      if (dir === path.join(modelsDir, 'example', 'model')) throw new Error('unreadable');
      return 100;
    });
    const result = await report();

    expect(result.sourceErrors).toContain('lmstudio-inventory');
    expect(fileUtils.dirSize.mock.calls.map(([dir]) => dir)).toContain(modelsDir);
    expect(result.storageAreas.find((area) => area.id === 'lmstudio')).toMatchObject({ sizeBytes: 100, status: 'ready' });
    fileUtils.dirSize.mockImplementation(async () => 100);
  });
});
