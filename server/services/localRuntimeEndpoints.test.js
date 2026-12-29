import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probeOpenAiModels = vi.fn();
vi.mock('../lib/openAiModelsProbe.js', () => ({ probeOpenAiModels: (...args) => probeOpenAiModels(...args) }));
vi.mock('./provider/providers.js', () => ({ listProviders: vi.fn(async () => []) }));
vi.mock('./llamaServerManager.js', () => ({ getLlamaServerEndpoint: vi.fn(async () => 'http://127.0.0.1:9100/v1') }));
const mtplxDisk = vi.hoisted(() => ({
  resolveMtplxBinary: vi.fn(() => '/bin/mtplx'),
  describeMtplxRuntime: vi.fn(async () => ({ ready: true })),
  listMtplxCachedModels: vi.fn(async () => ({ models: [{ repo_id: 'cached' }], error: null })),
}));
vi.mock('./mtplxServerManager.js', () => ({ getMtplxServerEndpoint: vi.fn(async () => null) }));
vi.mock('../lib/mtplxRuntime.js', () => ({
  resolveMtplxBinary: mtplxDisk.resolveMtplxBinary, describeMtplxRuntime: mtplxDisk.describeMtplxRuntime,
}));
vi.mock('../lib/mtplxModels.js', () => ({ listMtplxCachedModels: mtplxDisk.listMtplxCachedModels }));
vi.mock('./slotstreamServerManager.js', () => ({ getSlotstreamServerEndpoint: vi.fn(async () => null) }));
const installed = vi.hoisted(() => ({
  readInstalledSplashVersion: vi.fn(),
  readPreparedSplashModels: vi.fn(),
  readMkserveInstall: vi.fn(),
  listSlotstreamCachedModels: vi.fn(),
}));
vi.mock('./splashManagedRuntime.js', () => ({
  readInstalledSplashVersion: installed.readInstalledSplashVersion,
  readPreparedSplashModels: installed.readPreparedSplashModels,
}));
vi.mock('./mkserveRuntimeInstall.js', async (importOriginal) => ({
  ...await importOriginal(), readMkserveInstall: installed.readMkserveInstall,
}));
vi.mock('../lib/slotstreamModels.js', () => ({ listSlotstreamCachedModels: installed.listSlotstreamCachedModels }));
vi.mock('./specDecodeModels.js', () => ({ getSpecDecodePresetStatus: vi.fn(async () => []) }));
vi.mock('./localLlm.js', () => ({ listManagedBackendModels: vi.fn() }));
vi.mock('./settings.js', () => ({ getSettings: vi.fn() }));
import { getSettings } from './settings.js';
import { listManagedBackendModels } from './localLlm.js';

import { listEndpointRuntimeModels, listRuntimeModels, runtimeApiKey } from './localRuntimeEndpoints.js';
import { listProviders } from './provider/providers.js';
import { ASSESSABLE_RUNTIMES, isEndpointRuntime } from '../lib/localProviderRuntime.js';

describe('listEndpointRuntimeModels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('the listing must only use the model probe'); }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns one labelled row per endpoint runtime, leaves the managed pair out, and only probes model lists', async () => {
    probeOpenAiModels.mockImplementation(async (endpoint) => (endpoint.includes(':9100')
      ? { reachable: true, models: ['dflash'], error: null }
      : { reachable: false, models: null, error: 'connection refused' }));

    const rows = await listEndpointRuntimeModels();

    expect(rows.map((r) => r.id)).toEqual(ASSESSABLE_RUNTIMES.filter(isEndpointRuntime));
    expect(rows.some((r) => r.id === 'ollama' || r.id === 'lmstudio')).toBe(false);
    const llama = rows.find((r) => r.id === 'llama');
    expect(llama).toMatchObject({ label: 'llama.cpp', models: [{ id: 'dflash' }], offline: false, error: null });
    const mtplx = rows.find((r) => r.id === 'mtplx');
    expect(mtplx).toMatchObject({ models: [], offline: true });
    expect(mtplx.error).toMatch(/not reachable/);
    expect(probeOpenAiModels).toHaveBeenCalledTimes(rows.length);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    // A stopped runtime never pays for the slow disk/status fallback.
    expect(mtplxDisk.listMtplxCachedModels).not.toHaveBeenCalled();
  });

  it('lists only the canonical Splash model but leaves a different runtime alone', async () => {
    const alias = 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M';
    probeOpenAiModels.mockResolvedValue({ reachable: true, models: [alias, 'inkling2-mini'], error: null });
    const rows = await listEndpointRuntimeModels();
    expect(rows.find(row => row.id === 'splash').models).toEqual([{ id: 'inkling2-mini' }]);
    expect(rows.find(row => row.id === 'llama').models).toEqual([{ id: alias }, { id: 'inkling2-mini' }]);
    probeOpenAiModels.mockResolvedValue({ reachable: true, models: [alias], error: null });
    expect((await listEndpointRuntimeModels()).find(row => row.id === 'splash').models).toEqual([{ id: alias }]);
  });

  it('reports a failing listing as an offline row instead of throwing', async () => {
    probeOpenAiModels.mockRejectedValue(new Error('probe exploded'));
    const rows = await listEndpointRuntimeModels();
    expect(rows.every((r) => r.offline && r.models.length === 0 && r.error === 'probe exploded')).toBe(true);
  });
});

describe('model-list availability', () => {
  it('skips a disabled managed runtime without querying its daemon', async () => {
    getSettings.mockResolvedValue({ localLlm: { lmstudio: { disabled: true } } });
    listManagedBackendModels.mockClear();
    expect(await listRuntimeModels('lmstudio', { respectDisabled: true })).toEqual({ models: null, error: null, offline: true, inactive: true });
    expect(listManagedBackendModels).not.toHaveBeenCalled();
  });

  it('marks a stopped managed runtime inactive without suppressing HTTP listing failures', async () => {
    listManagedBackendModels.mockResolvedValueOnce({ models: [], error: 'fetch failed: ECONNREFUSED' });
    expect(await listRuntimeModels('ollama')).toMatchObject({ inactive: true, offline: true });
    listManagedBackendModels.mockResolvedValueOnce({ models: [], error: 'LM Studio API error: 401' });
    expect(await listRuntimeModels('lmstudio')).toEqual({ models: [], error: 'LM Studio API error: 401' });
  });

  it.each([
    [false, 'ECONNREFUSED', true],
    [false, 'timed out', false],
    [false, 'HTTP 500', false],
    [true, 'authentication required', false],
    [true, 'model listing was not readable', false],
  ])('distinguishes inactive runtimes from failures (reachable: %s, %s)', async (reachable, error, inactive) => {
    probeOpenAiModels.mockResolvedValue({ reachable, models: null, error });
    const result = await listRuntimeModels('llama');
    expect(Boolean(result.inactive)).toBe(inactive);
    expect(result.error).toContain(error);
  });
});

describe('durable models for stopped runtimes', () => {
  beforeEach(() => { probeOpenAiModels.mockResolvedValue({ reachable: false, models: null, error: 'ECONNREFUSED' }); });

  it.each([
    [['inkling2-mini', 'qwen4-35b-a3b']],
    [['qwen4-35b-a3b']],
    [[]],
  ])('shows only Splash models prepared for the installed release (%j)', async (prepared) => {
    installed.readInstalledSplashVersion.mockReset().mockResolvedValue('1.7.2');
    installed.readPreparedSplashModels.mockResolvedValue(prepared);
    expect(await listRuntimeModels('splash', { durable: false })).toMatchObject({ models: null, offline: true });
    expect(installed.readInstalledSplashVersion).not.toHaveBeenCalled();
    expect(await listRuntimeModels('splash')).toMatchObject({
      models: prepared.length ? prepared.map((id) => ({ id })) : null,
      offline: true,
    });
    expect(installed.readPreparedSplashModels).toHaveBeenCalledWith('1.7.2');
  });

  it.each([
    ['mkserve', installed.readMkserveInstall, { version: 'pinned' }, 'thinkingmachines/Inkling-2-Mini'],
    ['slotstream', installed.listSlotstreamCachedModels, { models: [{ id: 'example/checkpoint' }] }, 'example/checkpoint'],
  ])('shows installed %s models as offline and skips the fallback for live-only consumers', async (kind, readInstall, installation, id) => {
    readInstall.mockReset().mockResolvedValue(installation);
    expect(await listRuntimeModels(kind, { durable: false })).toMatchObject({ models: null, offline: true });
    expect(readInstall).not.toHaveBeenCalled();
    expect(await listRuntimeModels(kind)).toMatchObject({ models: [{ id }], offline: true });
  });

  it('reads MTPLX checkpoints from disk once the runtime is ready, without the status probes', async () => {
    mtplxDisk.describeMtplxRuntime.mockClear();
    expect(await listRuntimeModels('mtplx')).toMatchObject({ models: [{ id: 'cached' }], offline: true });
    expect(mtplxDisk.listMtplxCachedModels).toHaveBeenCalledTimes(1);
    expect(probeOpenAiModels).toHaveBeenCalledTimes(1);
  });

  it('never invokes the MTPLX wrapper before its runtime is ready', async () => {
    mtplxDisk.describeMtplxRuntime.mockResolvedValueOnce({ ready: false });
    expect(await listRuntimeModels('mtplx')).toMatchObject({ models: null, offline: true });
    expect(mtplxDisk.listMtplxCachedModels).not.toHaveBeenCalled();
  });

  it.each([
    ['mkserve', installed.readMkserveInstall, null],
    ['slotstream', installed.listSlotstreamCachedModels, { models: null }],
  ])('keeps an unavailable %s install or cache out of the offline catalog', async (kind, readInstall, installation) => {
    readInstall.mockResolvedValue(installation);
    expect(await listRuntimeModels(kind)).toMatchObject({ models: null, inactive: true });
  });
});

describe('runtimeApiKey', () => {
  it('uses only a local-instance provider key, never a remote fleet host key', async () => {
    listProviders.mockResolvedValueOnce([
      { id: 'fleet-vllm', vllmBacked: true, endpoint: 'http://peer.example.ts.net:5565/v1', apiKey: 'remote-key' },
      { id: 'local-vllm', vllmBacked: true, endpoint: 'http://127.0.0.1:18020/v1', apiKey: 'local-key' },
    ]);
    expect(await runtimeApiKey('vllm')).toBe('local-key');
  });

  it('returns the key of a local vllm provider with no explicit endpoint (default loopback)', async () => {
    listProviders.mockResolvedValueOnce([{ id: 'default-vllm', vllmBacked: true, apiKey: 'default-key' }]);
    expect(await runtimeApiKey('vllm')).toBe('default-key');
  });

  it('returns empty when only a remote fleet host carries a key', async () => {
    listProviders.mockResolvedValueOnce([
      { id: 'fleet-vllm', vllmBacked: true, endpoint: 'http://peer.example.ts.net:5565/v1', apiKey: 'remote-key' },
    ]);
    expect(await runtimeApiKey('vllm')).toBe('');
  });
});
