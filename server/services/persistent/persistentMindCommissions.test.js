import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadState: vi.fn(),
  getDomainBudgetStatus: vi.fn(),
  createCommission: vi.fn(),
  updateCommission: vi.fn(),
  deleteCommission: vi.fn(),
  getCommission: vi.fn(),
  listCommissionSummariesPage: vi.fn(),
  runCommissionNow: vi.fn(),
  describeLocalWriter: vi.fn(),
  getProviderById: vi.fn(),
  getSettings: vi.fn(),
  resolveVideoMode: vi.fn(),
  getImageModels: vi.fn(),
  getVideoModels: vi.fn(),
}));

vi.mock('../cos/cosState.js', () => ({ loadState: mocks.loadState }));
vi.mock('../domainUsage.js', () => ({ getDomainBudgetStatus: mocks.getDomainBudgetStatus }));
vi.mock('../creativeCommissions/store.js', () => ({
  createCommission: mocks.createCommission,
  updateCommission: mocks.updateCommission,
  deleteCommission: mocks.deleteCommission,
  getCommission: mocks.getCommission,
  listCommissionSummariesPage: mocks.listCommissionSummariesPage,
}));
vi.mock('../creativeCommissions/scheduler.js', () => ({ runCommissionNow: mocks.runCommissionNow }));
vi.mock('../creativeSketches/sketchWriter.js', () => ({ describeLocalWriter: mocks.describeLocalWriter }));
vi.mock('../provider/providers.js', () => ({ getProviderById: mocks.getProviderById }));
vi.mock('../settings.js', () => ({ getSettings: mocks.getSettings }));
vi.mock('../videoGen/modes.js', () => ({ resolveVideoMode: mocks.resolveVideoMode }));
vi.mock('../../lib/mediaModels.js', () => ({
  getImageModels: mocks.getImageModels,
  getVideoModels: mocks.getVideoModels,
}));

import {
  createMindCommission,
  deleteMindCommission,
  listMindCommissions,
  readMindCommission,
  readMindCommissionOptions,
  runMindCommission,
  updateMindCommission,
} from './persistentMindCommissions.js';

const baseCommission = (overrides = {}) => ({
  id: 'commission-analog-1',
  name: 'Analog Documentary',
  enabled: true,
  targetAbility: 'video',
  brief: {
    intent: 'Non-explicit analog documentary clips inspired by classic 16mm observational cinema.',
    genre: 'documentary',
    category: null,
    styleSpec: '16mm film grain, handheld natural light',
    constraints: {},
    seedRefs: [],
  },
  schedule: {
    kind: 'DAILY',
    atLocalTime: '08:00',
    weekday: null,
    weekdaysOnly: false,
    cron: null,
    recurrence: null,
    timezone: null,
  },
  generation: {
    model: null,
    quality: 'standard',
    aspectRatio: '16:9',
    targetDurationSeconds: 10,
    durationMode: 'auto',
    videoMode: 'local',
    videoModelId: 'ltx-2-5',
  },
  assignment: { providerId: null, model: null },
  feedbackWindow: 5,
  runs: [],
  feedback: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('persistentMindCommissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadState.mockResolvedValue({
      config: {
        domainAutonomy: { creative: 'execute', cos: 'execute' },
        persistentMindCapabilities: { manageCreativeCommissions: true, taskModelAllowlist: [] },
        persistentMindWakeSignals: {},
      },
    });
    mocks.getDomainBudgetStatus.mockResolvedValue({ withinBudget: true, remaining: 10 });
    mocks.describeLocalWriter.mockResolvedValue({ provider: 'Ollama', model: 'qwen-local' });
    mocks.getProviderById.mockResolvedValue({ id: 'ollama', name: 'Ollama', enabled: true, type: 'api' });
    mocks.getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
    mocks.resolveVideoMode.mockImplementation((mode) => mode || 'local');
    mocks.getImageModels.mockReturnValue([{ id: 'qwen-image', name: 'Qwen Image' }]);
    mocks.getVideoModels.mockReturnValue([{ id: 'ltx-2-5', name: 'LTX 2.5' }]);
  });

  it('lists commission summaries with links and pagination metadata', async () => {
    mocks.listCommissionSummariesPage.mockResolvedValue({
      total: 1,
      items: [{ id: 'commission-analog-1', name: 'Analog Documentary', enabled: true, targetAbility: 'video' }],
    });

    const result = await listMindCommissions({ limit: 10, offset: 0 });
    expect(mocks.listCommissionSummariesPage).toHaveBeenCalledWith({ limit: 10, offset: 0 });
    expect(result).toMatchObject({
      total: 1,
      limit: 10,
      offset: 0,
      link: '/creative-commission',
      items: [{ id: 'commission-analog-1', link: '/creative-commission/commission-analog-1' }],
    });
  });

  it('reads one commission with bounded recent runs and feedback', async () => {
    const runs = Array.from({ length: 15 }, (_, index) => ({
      id: `run-${index}`,
      ranAt: `2026-01-01T00:${String(index).padStart(2, '0')}:00.000Z`,
      status: 'started',
      trigger: 'schedule',
      projectId: `proj-${index}`,
      promptUsed: 'x'.repeat(2000),
    }));
    const feedback = Array.from({ length: 12 }, (_, index) => ({
      id: `fb-${index}`,
      runId: `run-${index}`,
      rating: 'up',
      note: `note-${index}`,
      tags: ['grain'],
      at: `2026-01-01T01:${String(index).padStart(2, '0')}:00.000Z`,
    }));
    mocks.getCommission.mockResolvedValue(baseCommission({ runs, feedback }));

    const result = await readMindCommission({ id: 'commission-analog-1' });
    expect(result.runCount).toBe(15);
    expect(result.recentRuns).toHaveLength(10);
    expect(result.recentRuns[0].id).toBe('run-5');
    expect(result.recentRuns[0]).not.toHaveProperty('promptUsed');
    expect(result.feedbackCount).toBe(12);
    expect(result.recentFeedback).toHaveLength(10);
    expect(result.recentFeedback[0].id).toBe('fb-2');
    expect(result.link).toBe('/creative-commission/commission-analog-1');
  });

  it('reports allowed render modes, installed local models, writer readiness, and autonomy', async () => {
    const options = await readMindCommissionOptions();
    expect(options.allowedImageModes).toEqual(['local']);
    expect(options.allowedVideoModes).toEqual(['local']);
    expect(options.localImageModels).toEqual([{ id: 'qwen-image', name: 'Qwen Image' }]);
    expect(options.localVideoModels).toEqual([{ id: 'ltx-2-5', name: 'LTX 2.5' }]);
    expect(options.sketchWriter).toEqual({ provider: 'Ollama', model: 'qwen-local' });
    expect(options.autonomy).toEqual({
      creativeMode: 'execute',
      cosBudget: { withinBudget: true, remaining: 10 },
    });
    expect(options.boundaries).toEqual({
      autoRenderModePermitted: false,
      hostedMusicEnginesPermitted: false,
    });
  });

  it('creates a video commission and defaults omitted videoMode to local', async () => {
    mocks.createCommission.mockImplementation(async (input) => baseCommission({
      name: input.name,
      generation: { ...baseCommission().generation, ...input.generation },
    }));

    const result = await createMindCommission({
      name: 'Analog Documentary',
      targetAbility: 'video',
      brief: { intent: '16mm observational documentary clips' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      generation: { videoModelId: 'ltx-2-5', aspectRatio: '16:9' },
    });

    expect(mocks.createCommission).toHaveBeenCalledWith(expect.objectContaining({
      targetAbility: 'video',
      generation: expect.objectContaining({ videoMode: 'local', videoModelId: 'ltx-2-5' }),
    }));
    expect(result).toMatchObject({ ok: true, id: 'commission-analog-1', link: '/creative-commission/commission-analog-1' });
  });

  it('creates a sketchSet commission using local image and clip backends', async () => {
    mocks.createCommission.mockImplementation(async (input) => baseCommission({
      name: input.name,
      sketchSet: input.sketchSet,
    }));

    const result = await createMindCommission({
      name: 'Analog Documentary Sketches',
      brief: { intent: 'Observational analog film frames and short clips' },
      schedule: { kind: 'DAILY', atLocalTime: '09:00' },
      sketchSet: { counts: { image: 2, clip: 1, synth: 0, text: 0 }, imageMode: 'local', clipMode: 'local' },
    });

    expect(mocks.createCommission).toHaveBeenCalledWith(expect.objectContaining({
      sketchSet: expect.objectContaining({ imageMode: 'local', clipMode: 'local' }),
    }));
    expect(result.ok).toBe(true);
  });

  it('refuses auto and unapproved hosted/metered render backends on create', async () => {
    await expect(createMindCommission({
      name: 'Auto Video',
      targetAbility: 'video',
      brief: { intent: 'Test auto' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      generation: { videoMode: 'auto' },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED', status: 403 });

    await expect(createMindCommission({
      name: 'Metered Video',
      targetAbility: 'video',
      brief: { intent: 'Test fal' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      generation: { videoMode: 'fal' },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED', status: 403 });

    await expect(createMindCommission({
      name: 'Metered Sketch',
      brief: { intent: 'Test sketch fal' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      sketchSet: { counts: { image: 1 }, imageMode: 'fal', clipMode: 'local' },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED', status: 403 });

    await expect(createMindCommission({
      name: 'Hosted Music',
      targetAbility: 'music',
      brief: {
        intent: 'Ambient score',
        musicTaste: { musicEngineId: 'gemini-web' },
      },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED', status: 403 });

    expect(mocks.createCommission).not.toHaveBeenCalled();
  });

  it('permits a hosted backend only when explicitly set to allow in Mind Media Policy', async () => {
    mocks.loadState.mockResolvedValue({
      config: {
        persistentMindCapabilities: { manageCreativeCommissions: true },
        persistentMindWakeSignals: { mediaPolicy: { video: { fal: 'allow' } } },
      },
    });
    mocks.createCommission.mockResolvedValue(baseCommission({
      generation: { ...baseCommission().generation, videoMode: 'fal' },
    }));

    const result = await createMindCommission({
      name: 'Approved Hosted Video',
      targetAbility: 'video',
      brief: { intent: 'Approved backend' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      generation: { videoMode: 'fal' },
    });

    expect(result.ok).toBe(true);
    expect(mocks.createCommission).toHaveBeenCalled();
  });

  it('enforces taskModelAllowlist and provider readiness on assignment pins', async () => {
    mocks.loadState.mockResolvedValue({
      config: {
        persistentMindCapabilities: {
          manageCreativeCommissions: true,
          taskModelAllowlist: [{ providerId: 'ollama', model: 'qwen-local' }],
        },
        persistentMindWakeSignals: {},
      },
    });

    await expect(createMindCommission({
      name: 'Disallowed Model',
      targetAbility: 'video',
      brief: { intent: 'Test' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      assignment: { providerId: 'ollama', model: 'other-model' },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_ASSIGNMENT_DENIED', status: 403 });

    mocks.getProviderById.mockResolvedValueOnce({ id: 'ollama', enabled: false });
    await expect(createMindCommission({
      name: 'Disabled Provider',
      targetAbility: 'video',
      brief: { intent: 'Test' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      assignment: { providerId: 'ollama', model: 'qwen-local' },
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

    mocks.createCommission.mockResolvedValue(baseCommission({ assignment: { providerId: 'ollama', model: 'qwen-local' } }));
    const ok = await createMindCommission({
      name: 'Allowed Model',
      targetAbility: 'video',
      brief: { intent: 'Test' },
      schedule: { kind: 'DAILY', atLocalTime: '08:00' },
      assignment: { providerId: 'ollama', model: 'qwen-local' },
    });
    expect(ok.ok).toBe(true);
  });

  it('edits and pauses commissions while defaulting local mode on targetAbility switch', async () => {
    mocks.updateCommission.mockResolvedValue(baseCommission({ enabled: false }));
    const paused = await updateMindCommission({ id: 'commission-analog-1', enabled: false });
    expect(mocks.updateCommission).toHaveBeenCalledWith('commission-analog-1', { enabled: false });
    expect(paused.enabled).toBe(false);

    mocks.getCommission.mockResolvedValueOnce(baseCommission({ targetAbility: 'music' }));
    mocks.updateCommission.mockResolvedValueOnce(baseCommission({ targetAbility: 'image' }));
    await updateMindCommission({ id: 'commission-analog-1', targetAbility: 'image' });
    expect(mocks.updateCommission).toHaveBeenLastCalledWith('commission-analog-1', expect.objectContaining({
      targetAbility: 'image',
      generation: expect.objectContaining({ imageMode: 'local' }),
    }));

    await expect(updateMindCommission({
      id: 'commission-analog-1',
      generation: { videoMode: 'runway' },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED', status: 403 });
  });

  it('checks the separate designer and every reference renderer before unattended work', async () => {
    const production = { openingFrame: true, references: { mode: 'local' }, castSheets: { mode: 'runway' },
      subjects: [{ type: 'character', source: 'new', sheet: true }] };
    const id = 'commission-analog-1';
    mocks.getCommission.mockResolvedValueOnce(baseCommission({ brief: { production } }));
    await expect(runMindCommission({ id })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED' });
    await expect(updateMindCommission({ id, brief: { production } })).rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED' });
    await expect(updateMindCommission({ id, assignment: { design: { providerId: 'hosted', model: 'other' } } }, {
      capabilities: { taskModelAllowlist: [{ providerId: 'ollama', model: 'local' }] },
    })).rejects.toMatchObject({ code: 'MIND_COMMISSION_ASSIGNMENT_DENIED' });
    expect(mocks.runCommissionNow).not.toHaveBeenCalled();
    expect(mocks.updateCommission).not.toHaveBeenCalled();
  });

  it('runs a local commission via runCommissionNow and refuses unapproved effective backends', async () => {
    mocks.getCommission.mockResolvedValueOnce(baseCommission());
    mocks.runCommissionNow.mockResolvedValueOnce({
      status: 'started',
      projectId: 'proj-1',
      run: { id: 'run-1' },
    });

    const started = await runMindCommission({ id: 'commission-analog-1' });
    expect(mocks.runCommissionNow).toHaveBeenCalledWith('commission-analog-1');
    expect(started).toMatchObject({
      ok: true,
      id: 'commission-analog-1',
      status: 'started',
      projectId: 'proj-1',
      runId: 'run-1',
    });

    // Existing commission configured with 'auto' that resolves to a metered backend is refused
    mocks.getCommission.mockResolvedValueOnce(baseCommission({
      generation: { ...baseCommission().generation, videoMode: 'auto' },
    }));
    mocks.resolveVideoMode.mockReturnValueOnce('fal');

    await expect(runMindCommission({ id: 'commission-analog-1' }))
      .rejects.toMatchObject({ code: 'MIND_COMMISSION_BACKEND_DENIED', status: 403 });
    expect(mocks.runCommissionNow).toHaveBeenCalledTimes(1);
  });

  it('deletes a commission through the soft-delete store path', async () => {
    mocks.deleteCommission.mockResolvedValue({ id: 'commission-analog-1', deleted: true });
    const result = await deleteMindCommission({ id: 'commission-analog-1' });
    expect(mocks.deleteCommission).toHaveBeenCalledWith('commission-analog-1');
    expect(result).toEqual({ ok: true, id: 'commission-analog-1', deleted: true });
  });
});
