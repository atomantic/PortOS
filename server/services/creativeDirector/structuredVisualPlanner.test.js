import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isStructuredVisualCommission } from '../../lib/creative/creativeCommissionSpec.js';

const mocks = vi.hoisted(() => ({
  current: null, run: vi.fn(), writer: vi.fn(), setPlan: vi.fn(), updateProject: vi.fn(), charge: vi.fn(), budget: vi.fn(), fit: vi.fn(),
  buildPrompt: vi.fn(), recordRun: vi.fn(), updateRun: vi.fn(), stopProvider: vi.fn(),
}));
vi.mock('./local.js', () => ({
  getProject: async () => structuredClone(mocks.current),
  recordRun: mocks.recordRun, setPlan: mocks.setPlan, updateRun: mocks.updateRun, updateProject: mocks.updateProject,
}));
vi.mock('../creativeSketches/sketchWriter.js', () => ({ resolveSketchWriter: mocks.writer }));
vi.mock('../creativeDirectorPrompts.js', () => ({ buildVisualCommissionPlanPrompt: mocks.buildPrompt }));
vi.mock('../runner.js', () => ({ stopRun: mocks.stopProvider }));
vi.mock('../promptRunner.js', () => ({ runPromptThroughProvider: mocks.run }));
vi.mock('../promptRunner/windowCheck.js', () => ({ assertTextFitsKnownWindow: mocks.fit }));
vi.mock('../digitalTwin/digital-twin-context.js', () => ({ getActiveTwinBriefing: async () => 'Creative preference fixture' }));
vi.mock('../domainUsage.js', () => ({ getDomainBudgetStatus: mocks.budget, recordDomainUsage: mocks.charge }));
vi.mock('../../lib/lateBoundServices.js', () => ({ loadLateBoundService: async () => ({ getCommissionPlanError: () => null }) }));

const { cancelVisualPlannerRuns, trackVisualPlanner } = await import('./visualPlannerRuns.js');
const { parseVisualCommissionPlan, runStructuredVisualPlanner, resolveVisualCommissionWriter } = await import('./structuredVisualPlanner.js');
const project = (ability = 'image', generation = {}) => ({
  id: 'cd-test', commissionId: 'commission-test', status: 'planning', updatedAt: 'revision-a', runs: [],
  directive: { goal: 'A glass garden', constraints: { targetAbility: ability, generation: { imageCount: 2, durationMode: 'manual', ...generation } } },
});
const image = (prompt = 'A lit garden') => ({ toolName: 'media_enqueueImageJob', params: { prompt } });
const video = (params = {}) => ({ toolName: 'media_enqueueVideoJob', params: { prompt: 'A boat drifts', ...params } });
const reply = (...renders) => JSON.stringify({ renders });
const api = { id: 'fixture-api', type: 'api', endpoint: 'https://api.example.test/v1' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.current = project();
  mocks.writer.mockResolvedValue({ provider: api, model: 'test' });
  mocks.budget.mockResolvedValue({ withinBudget: true });
  mocks.buildPrompt.mockResolvedValue({ prompt: 'Render only JSON', supportsNegativePrompt: true });
  mocks.run.mockResolvedValue({ text: reply(image(), image('A second garden')) });
  mocks.recordRun.mockImplementation(async (_id, run) => mocks.current.runs.push(run));
  mocks.setPlan.mockImplementation(async (_id, plan) => { mocks.current.plan = plan; mocks.current.status = 'rendering'; });
  mocks.updateRun.mockImplementation(async (_id, runId, patch) => { Object.assign(mocks.current.runs.find(run => run.runId === runId), patch); });
  mocks.updateProject.mockImplementation(async (_id, patch) => { Object.assign(mocks.current, patch); });
});

describe('visual commission plan boundary', () => {
  it('uses the structured lane only for image/video commissions, never music or ordinary CD projects', () => {
    expect(isStructuredVisualCommission(project())).toBe(true);
    expect(isStructuredVisualCommission(project('video'))).toBe(true);
    for (const ability of ['music', 'music-video', 'series']) expect(isStructuredVisualCommission(project(ability))).toBe(false);
    expect(isStructuredVisualCommission({ ...project(), commissionId: null })).toBe(false);
    expect(isStructuredVisualCommission({ ...project(), workspace: 'video' })).toBe(false);
  });

  it('makes only the requested number of server-owned image steps', () => {
    const plan = parseVisualCommissionPlan(reply(image(), image('A different view')), project());
    expect(plan.steps).toEqual([
      { stepId: 'render-1', toolName: 'media_enqueueImageJob', args: { params: { prompt: 'A lit garden' } }, dependsOn: [] },
      { stepId: 'render-2', toolName: 'media_enqueueImageJob', args: { params: { prompt: 'A different view' } }, dependsOn: [] },
    ]);
    expect(() => parseVisualCommissionPlan(reply(image()), project())).toThrow();
    expect(() => parseVisualCommissionPlan(reply(image(), image(), image()), project())).toThrow();
  });

  it.each([
    { ...image(), status: 'done' },
    { ...image(), toolName: 'git_push' },
    { ...image(), params: { prompt: 'A garden', mode: 'fal' } },
    { ...image(), params: { prompt: 'A garden', referenceImagePaths: ['/private/secret'] } },
    { ...image(), params: { prompt: 'A garden', batchSize: 50 } },
    { ...image(), args: { command: 'false' } },
  ])('rejects unsupported output shape %j', (invalid) => {
    expect(() => parseVisualCommissionPlan(reply(invalid, image()), project())).toThrow();
  });

  it('allows just the creative duration for automatic video; preserves manual settings and rejects unsupported negative prompt', () => {
    expect(parseVisualCommissionPlan(reply(video()), project('video')).steps[0].args.params).toEqual({ prompt: 'A boat drifts' });
    expect(() => parseVisualCommissionPlan(reply(video({ durationSeconds: 20 })), project('video'))).toThrow();
    const auto = project('video', { durationMode: 'auto' });
    expect(parseVisualCommissionPlan(reply(video({ durationSeconds: 6 })), auto).steps[0].args.params.durationSeconds).toBe(6);
    expect(() => parseVisualCommissionPlan(reply(video({ durationSeconds: 6, negativePrompt: 'blur' })), auto, { supportsNegativePrompt: false })).toThrow();
    expect(() => parseVisualCommissionPlan(reply(video({ durationSeconds: 6, chunks: 3 })), auto)).toThrow();
  });

  it('retains completed renders and replans only the missing render with the prior ID', () => {
    const p = project();
    const done = { stepId: 'render-1', toolName: 'media_enqueueImageJob', args: { params: { prompt: 'First' } }, dependsOn: [], status: 'done', result: { jobId: 'existing' } };
    p.plan = { steps: [done, { stepId: 'render-2', toolName: 'media_enqueueImageJob', status: 'failed' }] };
    expect(parseVisualCommissionPlan(reply(image('Retry')), p).steps).toEqual([
      done, { stepId: 'render-2', toolName: 'media_enqueueImageJob', args: { params: { prompt: 'Retry' } }, dependsOn: [] },
    ]);
  });
});

describe('structured planner dispatch', () => {
  it('uses one pinned tool-free completion with no fallback and commits only validated data', async () => {
    expect(await runStructuredVisualPlanner(project(), { providerId: api.id })).toBe(true);
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: api, model: 'test', toolFree: true, allowFallback: false, source: 'creative-visual-commission-plan',
      prompt: 'Render only JSON\n\nCreative preference fixture',
    }));
    expect(mocks.charge).toHaveBeenCalledOnce();
    expect(mocks.setPlan).toHaveBeenCalledExactlyOnceWith('cd-test', expect.objectContaining({ steps: expect.any(Array) }),
      { expectedPlanningRunId: expect.any(String), expectedUpdatedAt: 'revision-a' });
    expect(mocks.current.runs[0].status).toBe('completed');
  });

  it('rejects a TUI instead of falling back or starting a CoS agent', async () => {
    mocks.writer.mockResolvedValueOnce({ provider: { type: 'tui', id: 'unsafe' }, model: 'test' });
    await expect(resolveVisualCommissionWriter({ providerId: 'unsafe' })).rejects.toMatchObject({ code: 'COMMISSION_VISUAL_WRITER' });
  });

  it('rejects invalid model output without writing a plan', async () => {
    mocks.run.mockResolvedValueOnce({ text: reply({ ...image(), params: { prompt: 'test', mode: 'fal' } }, image()) });
    expect(await runStructuredVisualPlanner(project(), {})).toBe(false);
    expect(mocks.setPlan).not.toHaveBeenCalled();
    expect(mocks.current.status).toBe('paused');
    expect(mocks.current.runs[0].status).toBe('failed');
  });

  it('pauses the project even when failure settlement rejects', async () => {
    mocks.run.mockRejectedValueOnce(new Error('provider unavailable'));
    mocks.updateRun.mockRejectedValueOnce(new Error('settlement unavailable'));
    expect(await runStructuredVisualPlanner(project(), {})).toBe(false);
    expect(mocks.current.status).toBe('paused');
    expect(mocks.setPlan).not.toHaveBeenCalled();
  });

  it.each([
    ['api', api],
    ['headless Splash', { id: 'fixture-splash', type: 'cli', command: 'claude', splashBacked: true, args: ['--print'] }],
  ])('cancels the exact live %s provider and releases its slot without dispatching a render', async (_name, provider) => {
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const other = trackVisualPlanner('cd-other', 'other-plan');
    other.onRunCreated('other-provider');
    other.admit();
    mocks.writer.mockResolvedValueOnce({ provider, model: 'test' });
    mocks.run.mockImplementationOnce(async ({ onRunCreated, beforeExecute }) => {
      onRunCreated('owned-provider');
      await beforeExecute();
      started.resolve();
      return pending.promise;
    });
    mocks.stopProvider.mockImplementationOnce(async (id) => {
      expect(id).toBe('owned-provider');
      pending.reject(new Error('Stopped'));
      return true;
    });
    const planning = runStructuredVisualPlanner(project(), {});
    try {
      await started.promise;
      mocks.current.status = 'paused';
      await cancelVisualPlannerRuns('cd-test');
      expect(await planning).toBe(false);
      expect(mocks.stopProvider).toHaveBeenCalledExactlyOnceWith('owned-provider');
      expect(mocks.setPlan).not.toHaveBeenCalled();
      expect(other.canceled).toBe(false);
    } finally { other.settle(); }
  });

  it('refuses a stopped call if the provider registers only after Stop', async () => {
    const waiting = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    mocks.stopProvider.mockResolvedValueOnce(false);
    mocks.run.mockImplementationOnce(async ({ onRunCreated, beforeExecute }) => {
      waiting.resolve();
      await proceed.promise;
      onRunCreated('late-provider');
      await beforeExecute();
      return { text: reply(image(), image()) };
    });
    const planning = runStructuredVisualPlanner(project(), {});
    await waiting.promise;
    mocks.current.status = 'paused';
    await cancelVisualPlannerRuns('cd-test');
    proceed.resolve();
    expect(await planning).toBe(false);
    expect(mocks.setPlan).not.toHaveBeenCalled();
  });

  it('does not submit a late response after Stop', async () => {
    // The real store also verifies this at the atomic setPlan boundary.
    mocks.run.mockImplementationOnce(async () => {
      mocks.current.status = 'paused';
      mocks.current.runs[0].status = 'failed';
      return { text: reply(image(), image()) };
    });
    expect(await runStructuredVisualPlanner(project(), {})).toBe(false);
    expect(mocks.setPlan).not.toHaveBeenCalled();
    expect(mocks.updateProject).not.toHaveBeenCalled();
    expect(mocks.current.status).toBe('paused');
  });
});
