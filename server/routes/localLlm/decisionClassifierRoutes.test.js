import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js';
import { isInstanceFeatureEnabled } from '../../services/instanceFeatures.js';
import { getJevStatus } from '../../services/jev.js';
import { getLayaStatus } from '../../services/layaMlx.js';
import decisionClassifierRoutes from './decisionClassifierRoutes.js';

// asyncHandler emits to errorEvents on every route failure; swallow it so the
// expected 400 below does not trip Node's unhandled 'error' event.
errorEvents.on('error', () => {});

vi.mock('../../lib/systemCapabilities.js', async (importOriginal) => ({ ...await importOriginal(), detectSystemCapabilities: vi.fn() }));
vi.mock('../../services/instanceFeatures.js', () => ({ isInstanceFeatureEnabled: vi.fn() }));
vi.mock('../../services/jev.js', () => ({ getJevStatus: vi.fn() }));
vi.mock('../../services/layaMlx.js', () => ({ getLayaStatus: vi.fn() }));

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
});

describe('GET /api/local-llm/decision-classifiers', () => {
  it('returns the feature state, this machine’s recommendation and each engine with its reduced status', async () => {
    const res = await read();
    expect(res.status).toBe(200);
    expect(isInstanceFeatureEnabled).toHaveBeenCalledWith('decision-classifiers');
    expect(getJevStatus).toHaveBeenCalledWith({ reuseProbe: true });
    expect(res.body.feature).toEqual({ id: 'decision-classifiers', enabled: false });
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

  it('keeps the other engine and the recommendation when one status read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getLayaStatus.mockRejectedValue(new Error('marker unreadable'));
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.body.engines[0].status.setupState).toBe('ready');
    expect(res.body.engines[1].status).toEqual({ supported: null, ready: false, setupState: 'unknown', issue: { code: 'status-unavailable', message: 'Status could not be read.', action: null } });
    expect(res.body.recommendation.primary).toBe('jev');
  });

  it('refuses query parameters', async () => {
    const res = await read('?install=1');
    expect(res.status).toBe(400);
    expect(getJevStatus).not.toHaveBeenCalled();
  });
});
