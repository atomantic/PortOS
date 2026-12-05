import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js';
import { isInstanceFeatureEnabled } from '../../services/instanceFeatures.js';
import { getJevStatus } from '../../services/jev.js';
import { getLayaStatus } from '../../services/layaMlx.js';
import { readSettingsStrict, updateSettingsWith } from '../../services/settings.js';
import decisionClassifierRoutes from './decisionClassifierRoutes.js';

// asyncHandler emits to errorEvents on every route failure; swallow it so the
// expected 400 below does not trip Node's unhandled 'error' event.
errorEvents.on('error', () => {});

vi.mock('../../lib/systemCapabilities.js', async (importOriginal) => ({ ...await importOriginal(), detectSystemCapabilities: vi.fn() }));
vi.mock('../../services/instanceFeatures.js', () => ({ isInstanceFeatureEnabled: vi.fn() }));
vi.mock('../../services/jev.js', () => ({ getJevStatus: vi.fn() }));
vi.mock('../../services/layaMlx.js', () => ({ getLayaStatus: vi.fn() }));
vi.mock('../../services/settings.js', () => ({ readSettingsStrict: vi.fn(), updateSettingsWith: vi.fn() }));

const makeApp = () => {
  const app = express();
  app.use(express.json());
  // Mounting under routes/localLlm.js is proven by lib/apiRouteParity.test.js, which resolves the client wrapper to this route.
  app.use('/api/local-llm', decisionClassifierRoutes);
  app.use(errorMiddleware);
  return app;
};
const read = (query = '') => request(makeApp()).get(`/api/local-llm/decision-classifiers${query}`);

const appleSilicon = (totalMemoryGb) => ({ platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb, cuda: { status: 'absent', gpus: [], maxVramGb: null } });

beforeEach(() => {
  vi.clearAllMocks();
  detectSystemCapabilities.mockResolvedValue(appleSilicon(64));
  isInstanceFeatureEnabled.mockResolvedValue(false);
  getJevStatus.mockResolvedValue({ ready: true, setupState: 'ready', runtimeIssue: null, port: 5566, expectedPackages: ['torch==0.0.0'] });
  getLayaStatus.mockResolvedValue({ supported: true, ready: false, installing: false, installError: null, repository: 'example/repository' });
  readSettingsStrict.mockResolvedValue({ corrupt: false, settings: {} });
});

describe('GET /api/local-llm/decision-classifiers', () => {
  it('returns the feature state, this machine’s recommendation and each engine with its reduced status', async () => {
    // Turned off by the operator: an engine being ready does not make a classifier available.
    const res = await read();
    expect(res.status).toBe(200);
    expect(isInstanceFeatureEnabled).toHaveBeenCalledWith('decision-classifiers');
    expect(getJevStatus).toHaveBeenCalledExactlyOnceWith({ reuseProbe: true });
    expect(getLayaStatus).toHaveBeenCalledTimes(1);
    expect(res.body.feature).toEqual({ id: 'decision-classifiers', enabled: false });
    expect(res.body.availability).toEqual({
      enabled: false, pin: 'auto', engines: { jev: 'ready', 'laya-mlx': 'not-installed' }, active: false,
      profiles: {
        accurate: { available: false, measureOnly: false, engine: null, code: 'classifiers-disabled' },
        fast: { available: false, measureOnly: false, engine: null, code: 'classifiers-disabled' },
      },
      summary: { state: 'ready', engines: ['jev'] },
    });
    expect(res.body.recommendation).toMatchObject({
      machine: expect.stringContaining('64 GB RAM'),
      primary: 'jev',
      companion: 'laya-mlx',
      reason: expect.any(String),
      engines: [
        { id: 'jev', supported: true, recommended: true, reason: expect.any(String) },
        { id: 'laya-mlx', supported: true, recommended: true, reason: expect.any(String) },
      ],
    });
    expect(res.body.engines).toEqual([
      expect.objectContaining({ id: 'jev', role: 'accurate', managePath: '/models/decision-classifiers/jev', status: { supported: true, ready: true, setupState: 'ready', issue: null } }),
      expect.objectContaining({ id: 'laya-mlx', role: 'fast', managePath: '/models/decision-classifiers/laya-mlx', status: { supported: true, ready: false, setupState: 'not-installed', issue: null } }),
    ]);
    // The reduction is the contract: no port, package list or repository leaks from the raw status reads.
    expect(JSON.stringify(res.body)).not.toMatch(/5566|torch==|example\/repository/);
  });

  it('reports an enabled feature and recommends no engine on a host that fits neither', async () => {
    isInstanceFeatureEnabled.mockResolvedValue(true);
    detectSystemCapabilities.mockResolvedValue({ platform: 'linux', arch: 'x64', appleSilicon: false, totalMemoryGb: 16, cuda: { status: 'absent', gpus: [], maxVramGb: null } });
    getLayaStatus.mockResolvedValue({ supported: false, ready: false });
    const res = await read();
    expect(res.body.feature.enabled).toBe(true);
    expect(res.body.recommendation).toMatchObject({ primary: null, companion: null, reason: expect.stringContaining('chat provider') });
    expect(res.body.engines[1].status).toMatchObject({ supported: false, setupState: 'unsupported' });
  });

  it('carries a broken Jev runtime’s repair message', async () => {
    const runtimeIssue = { code: 'package-version-mismatch', message: 'Installed scorer package versions do not match the pinned runtime.', action: 'Repair jev to install the expected versions.' };
    getJevStatus.mockResolvedValue({ ready: false, setupState: 'incomplete', runtimeIssue });
    const res = await read();
    expect(res.body.engines[0].status).toEqual({ supported: true, ready: false, setupState: 'incomplete', issue: runtimeIssue });
  });

  it('carries the availability built from the same status reads, naming the missing condition for each state', async () => {
    isInstanceFeatureEnabled.mockResolvedValue(true);
    const jev = { ready: { ready: true, setupState: 'ready' }, 'not-installed': { ready: false, setupState: 'not-installed' }, 'needs-repair': { ready: false, setupState: 'incomplete' } };
    const laya = (ready, installing = false) => ({ supported: true, ready, installing, installError: null });
    const availability = async (jevStatus, layaStatus, pin) => {
      getJevStatus.mockResolvedValue(jevStatus);
      getLayaStatus.mockResolvedValue(layaStatus);
      readSettingsStrict.mockResolvedValue({ corrupt: false, settings: pin ? { decisionClassifiers: { engine: pin } } : {} });
      return (await read()).body.availability;
    };

    expect(await availability(jev.ready, laya(false))).toMatchObject({
      enabled: true, engines: { jev: 'ready', 'laya-mlx': 'not-installed' }, active: true,
      profiles: { accurate: { available: true, engine: 'jev', code: null }, fast: { available: true, engine: 'jev', code: null } },
      summary: { state: 'ready', engines: ['jev'] },
    });
    expect(await availability(jev['not-installed'], laya(false))).toMatchObject({
      active: false, profiles: { accurate: { available: false, code: 'classifiers-not-installed' } }, summary: { state: 'not-installed', engines: [] },
    });
    expect(await availability(jev['needs-repair'], laya(false))).toMatchObject({
      engines: { jev: 'needs-repair' }, active: false,
      profiles: { accurate: { available: false, code: 'classifiers-not-ready' } }, summary: { state: 'needs-repair', engines: ['jev'] },
    });
    expect(await availability(jev['not-installed'], laya(false, true))).toMatchObject({
      engines: { 'laya-mlx': 'installing' }, active: false,
      profiles: { fast: { available: false, code: 'classifiers-not-ready' } }, summary: { state: 'installing', engines: ['laya-mlx'] },
    });
    // Only Laya-MLX ready: the shipped decisions are compared in shadow and never answered.
    expect(await availability(jev['not-installed'], laya(true))).toMatchObject({
      active: true,
      profiles: { accurate: { available: false, measureOnly: true, engine: 'laya-mlx', code: 'classifiers-not-installed' }, fast: { available: true, engine: 'laya-mlx' } },
      summary: { state: 'measure-only', engines: ['laya-mlx'] },
    });
    expect(await availability(jev.ready, laya(true), 'laya-mlx')).toMatchObject({ pin: 'laya-mlx', summary: { state: 'measure-only', engines: ['laya-mlx'] } });
    // Each response read each engine's status exactly once: the availability reused those reads.
    expect(getJevStatus).toHaveBeenCalledTimes(6);
    expect(getLayaStatus).toHaveBeenCalledTimes(6);
  });

  it('keeps the other engine and the recommendation when one status read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getLayaStatus.mockRejectedValue(new Error('marker unreadable'));
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.body.engines[0].status.setupState).toBe('ready');
    expect(res.body.engines[1].status).toEqual({ supported: null, ready: false, setupState: 'unknown', issue: { code: 'status-unavailable', message: 'Status could not be read.', action: null } });
    expect(res.body.availability.engines).toEqual({ jev: 'ready', 'laya-mlx': 'needs-repair' });
    expect(res.body.recommendation.primary).toBe('jev');
  });

  it('refuses query parameters', async () => {
    const res = await read('?install=1');
    expect(res.status).toBe(400);
    expect(getJevStatus).not.toHaveBeenCalled();
  });
});

const route = '/api/local-llm/decision-classifiers/engine';
const choices = ['auto', 'jev', 'laya-mlx'];


describe('GET /api/local-llm/decision-classifiers/engine', () => {
  it('reports auto on an install that never set the pin', async () => {
    const res = await request(makeApp()).get(route);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engine: 'auto', choices });
  });

  it('reports the stored pin, and auto for a stored value that is not an engine', async () => {
    readSettingsStrict.mockResolvedValueOnce({ corrupt: false, settings: { decisionClassifiers: { engine: 'laya-mlx' } } });
    expect((await request(makeApp()).get(route)).body).toEqual({ engine: 'laya-mlx', choices });
    readSettingsStrict.mockResolvedValueOnce({ corrupt: false, settings: { decisionClassifiers: { engine: 'gpt' } } });
    expect((await request(makeApp()).get(route)).body).toEqual({ engine: 'auto', choices });
  });

  it('refuses to present unreadable settings as the default', async () => {
    readSettingsStrict.mockResolvedValueOnce({ corrupt: true, settings: {} });
    const res = await request(makeApp()).get(route);
    expect(res.status).toBe(503);
    expect(res.body.engine).toBeUndefined();
  });
});

describe('PUT /api/local-llm/decision-classifiers/engine', () => {
  it.each(choices)('stores %s through the serialized settings writer, keeping the rest of the settings', async (engine) => {
    const current = { theme: 'dark', decisionClassifiers: { engine: 'jev', kept: true } };
    updateSettingsWith.mockImplementationOnce(async (updater) => updater(current));
    const res = await request(makeApp()).put(route).send({ engine });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ engine, choices });
    const [updater, options] = updateSettingsWith.mock.calls[0];
    expect(options).toEqual({ actor: 'user' });
    expect(updater(current)).toEqual({ theme: 'dark', decisionClassifiers: { engine, kept: true } });
    // A first write has no slice to spread.
    expect(updater({})).toEqual({ decisionClassifiers: { engine } });
  });

  it.each([
    ['an engine nobody ships', { engine: 'gpt' }],
    ['a missing engine', {}],
    ['an extra field', { engine: 'jev', minMargin: 0 }],
  ])('rejects %s without writing', async (_label, body) => {
    const res = await request(makeApp()).put(route).send(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(updateSettingsWith).not.toHaveBeenCalled();
  });
});
