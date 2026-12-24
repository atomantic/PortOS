import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { activeRenderSummarySchema } from '../lib/systemHealthValidation.js';
import { request } from '../lib/testHelper.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';

const deps = vi.hoisted(() => ({ loaded: vi.fn(), loadedError: vi.fn(), runs: vi.fn(), count: vi.fn(), runnerAgents: vi.fn(), jobs: vi.fn() }));
// Activity collects 3D model jobs from the database; answer that there are none.
vi.mock('../lib/db.js', async (load) => (await import('../lib/mockPathsDataRoot.js')).mockEmptyDatabase(await load()));
vi.mock('../lib/cudaCapability.js', () => ({ getCudaCapability: async () => ({ status: 'absent', gpus: [] }) }));
vi.mock('../services/mediaJobQueue/index.js', () => ({ listJobs: deps.jobs, getRunningJob: () => null, getQueueCapacity: () => ({ byKind: {} }) }));
vi.mock('../services/imageTo3d/models.js', () => ({ listGeneratingModelSummaries: async () => [], getActiveModelOperationCount: () => 0 }));
vi.mock('../services/persistent/persistentMindSupervisor.js', () => ({ isPersistentMindTurnRunning: () => false }));
vi.mock('../services/cos/cosRunnerClient.js', () => ({ getActiveAgentsFromRunner: deps.runnerAgents }));
vi.mock('../services/ollamaManager.js', () => ({ getLoadedModels: deps.loaded, getLastLoadedModelsError: deps.loadedError }));
vi.mock('../services/cos/cosStatusRead.js', () => ({}));
vi.mock('../services/cos/cosTaskStore.js', () => ({ getPendingTaskIds: async () => [] }));
vi.mock('../services/cos/cosAgentLifecycle.js', () => ({ getAgents: async () => [] }));
vi.mock('../services/cos/cosState.js', () => ({ readPersistentMindStateForSafetyCheck: async () => ({ trusted: true }) }));
vi.mock('../services/appOperations.js', () => ({ listActiveAppOperations: () => [] }));
vi.mock('../services/updateChecker.js', () => ({ isUpdateInProgress: () => false }));
vi.mock('../services/runner.js', () => ({ getActiveRunCount: deps.count, getActiveRunSummaries: deps.runs }));
vi.mock('../services/backup.js', () => ({ isBackupInProgress: () => false }));

let app;
let authContext;
describe('system activity routes', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    authContext = { enabled: false };
    deps.count.mockResolvedValue(1);
    deps.runs.mockResolvedValue([{ runId: 'run-1', providerId: 'ollama', model: 'example:7b', source: 'music-video-document', startedAt: '2026-01-01T00:00:00Z' }]);
    deps.loaded.mockResolvedValue([{ id: 'example:7b', name: 'example:7b', size: 1000, sizeVram: 1000, expiresAt: null }]);
    deps.loadedError.mockReturnValue(null);
    deps.runnerAgents.mockResolvedValue([]);
    deps.jobs.mockReturnValue([]);
    app = express();
    app.use((req, _res, next) => { req.portosAuthContext = authContext; next(); });
    const { default: routes } = await import('./systemActivity.js');
    app.use('/api/system', routes);
  });

  it('serves run metadata and cached Ollama residency through the activity route', async () => {
    const response = await request(app).get('/api/system/activity');
    expect(response.status).toBe(200);
    expect(response.body.llm).toEqual({ trusted: true, active: 1, directCallsTracked: true, runs: await deps.runs() });
    expect(response.body.observedWork.llm.active).toBe(1);
    expect(response.body.llm.runs[0]).not.toHaveProperty('prompt');
    expect(response.body.ollama).toMatchObject({ trusted: true, models: [{ name: 'example:7b' }] });
    expect(response.body.activity.idle).toBe(false);
    expect(response.body.update.handoffTracking).toBe(true);
    const { getSystemActivity } = await import('../services/activeProcessing.js');
    expect((await getSystemActivity()).update).not.toHaveProperty('handoffTracking');
    await request(app).get('/api/system/gpu-telemetry');
    expect(deps.loaded).toHaveBeenCalledTimes(1);
    expect(deps.loaded).toHaveBeenCalledWith({ timeout: 1500 });
  });

  it('gives concurrent render slots opaque identifiers that stay stable until the slot closes', async () => {
    const { trackedRenderMap } = await import('../services/renderActivity.js');
    const slots = trackedRenderMap('example-render', { link: () => '/example' });
    const first = 'first-local-slot';
    const second = 'second-local-slot';
    slots.set(first, {});
    slots.set(second, {});

    try {
      const readRenders = async () => {
        const response = await request(app).get('/api/system/activity');
        expect(response.status).toBe(200);
        const rows = response.body.renders.filter((row) => row.kind === 'example-render');
        expect(JSON.stringify(rows)).not.toContain('local-slot');
        return rows.map((row) => activeRenderSummarySchema.parse(row));
      };
      const [firstRow, secondRow] = await readRenders();
      expect(firstRow).toMatchObject({ id: expect.any(String), to: '/example' });
      expect(secondRow).toMatchObject({ id: expect.any(String), to: '/example' });
      expect(firstRow.id).not.toBe(secondRow.id);

      slots.delete(first);
      slots.set(second, {});
      expect(await readRenders()).toEqual([secondRow]);

      slots.delete(second);
      slots.set(second, {});
      const [replacement] = await readRenders();
      expect(replacement.id).not.toBe(secondRow.id);
    } finally {
      slots.delete(first);
      slots.delete(second);
    }
  });

  it('keeps the snapshot successful and active when Ollama is unreachable', async () => {
    deps.loaded.mockRejectedValue(new Error('daemon unavailable'));
    const response = await request(app).get('/api/system/activity');
    expect(response.status).toBe(200);
    expect(response.body.llm.active).toBe(1);
    expect(response.body.ollama).toEqual({ trusted: false, models: [] });
    expect(response.body.activity.idle).toBe(false);
  });

  it('does not confuse a failed residency read with an empty daemon', async () => {
    deps.loaded.mockResolvedValue([]);
    deps.loadedError.mockReturnValue('residency probe failed');
    const response = await request(app).get('/api/system/gpu-telemetry');
    expect(response.status).toBe(200);
    expect(response.body.ollama).toEqual({ trusted: false, models: [] });
  });

  it.each([['/activity', './systemActivity.js'], ['/processing', './systemHealth.js']])(
    'leaves the prompt of a taste-based track out of %s for another device (#26473)',
    async (path, module) => {
      deps.jobs.mockReturnValue([
        { id: 'track-taste', kind: 'audio', status: 'running', params: { prompt: 'Likes example-taste by Example Artist',
          provenance: { kind: 'creative-commission-music-taste', commissionId: 'commission-example', runId: 'run-example' } } },
        { id: 'track-plain', kind: 'audio', status: 'queued', params: { prompt: 'a plain example tune' } },
      ]);
      const { default: router } = await import(module);
      const { device } = await expectHostDetailsHidden(['/api/system', router], path, /example-taste|Example Artist/);
      expect(device.jobs).toMatchObject([
        { id: 'track-taste', status: 'running' }, { id: 'track-plain', params: { prompt: 'a plain example tune' } },
      ]);
    },
  );

  it('omits update ownership and skips the credentialed runner probe without host control', async () => {
    authContext = { enabled: true, authenticated: false };
    const response = await request(app).get('/api/system/activity');
    expect(response.status).toBe(200);
    expect(response.body.activity.idle).toBe(false);
    expect(response.body).not.toHaveProperty('observedWork');
    expect(response.body.update).not.toHaveProperty('handoffTracking');
    expect(deps.runnerAgents).not.toHaveBeenCalled();
  });
});
