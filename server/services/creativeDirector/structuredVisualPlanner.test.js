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

vi.mock('../creativeCommissions/projectControl.js', () => ({ commissionDesignPin: async () => ({ providerId: 'designer' }) }));

describe('commission subject design', () => {
  const production = {
    openingFrame: true,
    subjects: [
      { source: 'existing', type: 'character', name: 'Finch', ingredientId: 'cat-chr-fixed', sheet: true },
      { source: 'new', type: 'character', direction: 'A rival', sheet: true },
      { source: 'temporary', type: 'place' },
    ],
  };
  const designs = [{ slot: 2, name: 'Hawthorn', description: 'Red coat' }, { slot: 3, name: 'Spire', description: 'Glass lighthouse' }];
  const render = JSON.stringify({ openingPrompt: 'They wait on the pier.', renders: [video()] });
  beforeEach(() => {
    mocks.current = { ...project('video'), commissionProduction: structuredClone(production) };
  });

  it('uses the design pin once, then locks slots and reference dependencies without letting the writer choose what is saved', async () => {
    mocks.writer.mockImplementation(async pin => ({ provider: api, model: pin.providerId }));
    mocks.run.mockResolvedValueOnce({ text: JSON.stringify({ designs }) }).mockResolvedValueOnce({ text: render });
    expect(await runStructuredVisualPlanner(mocks.current, { providerId: 'planner' })).toBe(true);
    expect(mocks.run.mock.calls.map(([call]) => call.model)).toEqual(['designer', 'planner']);
    expect(mocks.charge).toHaveBeenCalledTimes(2);
    expect(mocks.run.mock.calls[0][0].prompt).toContain('A rival');
    const [, plan, { designedSubjects }] = mocks.setPlan.mock.calls[0];
    expect(designedSubjects[0]).toEqual(production.subjects[0]);
    expect(designedSubjects[1]).toMatchObject({ name: 'Hawthorn', ingredientId: expect.stringMatching(/^cat-chr-/) });
    expect(designedSubjects[2].ingredientId).toBeUndefined();
    expect(plan.steps.map(s => [s.stepId, s.dependsOn])).toEqual([
      ['sheet-1', []], ['sheet-2', []], ['opening-frame', ['sheet-1', 'sheet-2']], ['render-1', ['sheet-1', 'sheet-2', 'opening-frame']],
    ]);
    expect(plan.steps[1].args.params.prompt).toContain('Red coat');
    expect(plan.steps[2].args.params.prompt).toBe('They wait on the pier.');
    expect(plan.steps[3].toolName).toBe('media_enqueueVideoJob');
  });

  it.each([[{ ...designs[0], ingredientId: 'forged' }, designs[1]], [designs[1], designs[0]], [designs[1]]])('refuses invented keys, reordered or missing slots', async (...invalid) => {
    mocks.run.mockResolvedValueOnce({ text: JSON.stringify({ designs: invalid }) });
    expect(await runStructuredVisualPlanner(mocks.current, {})).toBe(false);
    expect(mocks.setPlan).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it('takes a design of any length into the plan and its reference sheet', async () => {
    const description = 'Brass buttons down a long red coat. '.repeat(100).trim();
    mocks.run.mockResolvedValueOnce({ text: JSON.stringify({ designs: [{ ...designs[0], description }, designs[1]] }) }).mockResolvedValueOnce({ text: render });
    expect(await runStructuredVisualPlanner(mocks.current, {})).toBe(true);
    const [, plan, { designedSubjects }] = mocks.setPlan.mock.calls[0];
    expect(designedSubjects[1].description).toBe(description);
    expect(plan.steps[1].args.params.prompt).toContain(description);
  });

  it('tells the designer what a sheet renderer with a prompt limit leaves, and saves no plan with a prompt over it', async () => {
    mocks.current.commissionProduction.references = { mode: 'higgsfield', modelId: 'z-image/turbo' };
    const reply = description => ({ text: JSON.stringify({ designs: [{ ...designs[0], description }, designs[1]] }) });
    mocks.run.mockResolvedValueOnce(reply('Red coat. '.repeat(80))).mockResolvedValueOnce({ text: render });
    expect(await runStructuredVisualPlanner(mocks.current, {})).toBe(false);
    const [, max, room] = mocks.run.mock.calls[0][0].prompt.match(/at most (\d+) characters, which leaves (\d+)/);
    expect(max).toBe('800');
    expect(mocks.current.failureReason).toMatch(/The prompt for sheet-2 is \d+ characters\. Z-Image Turbo takes at most 800\./);
    expect(mocks.setPlan).not.toHaveBeenCalled();

    mocks.current.status = 'planning';
    mocks.run.mockResolvedValueOnce(reply('x'.repeat(room - designs[0].name.length))).mockResolvedValueOnce({ text: render });
    expect(await runStructuredVisualPlanner(mocks.current, {})).toBe(true);
    expect(mocks.setPlan.mock.calls[0][1].steps[1].args.params.prompt).toHaveLength(800);
  });

  it('counts existing subjects, the opening frame and a folded negative prompt against the picked image model', () => {
    const zImage = { mode: 'higgsfield', modelId: 'z-image/turbo' };
    const cast = { openingFrame: true, references: zImage, subjects: [{ ...production.subjects[0], description: 'Red coat' }] };
    const clip = { ...project('video'), commissionProduction: cast };
    const plan = openingPrompt => JSON.stringify({ openingPrompt, renders: [video()] });
    expect(() => parseVisualCommissionPlan(plan('x'.repeat(801)), clip)).toThrow('opening-frame');
    cast.subjects[0].description = 'x'.repeat(800);
    expect(() => parseVisualCommissionPlan(plan('The pier.'), clip)).toThrow('sheet-1');
    clip.plan = { steps: [{ stepId: 'sheet-1', toolName: 'media_enqueueImageJob', status: 'done', args: { params: { prompt: 'x'.repeat(900) } }, dependsOn: [] }] };
    expect(parseVisualCommissionPlan(plan('x'.repeat(800)), clip).steps).toHaveLength(3);
    const still = { ...project('image', { imageCount: 1 }), renderBackend: { image: zImage } };
    const render = negativePrompt => reply({ ...image('x'.repeat(790)), params: { prompt: 'x'.repeat(790), negativePrompt } });
    expect(() => parseVisualCommissionPlan(render('blurred'), still)).toThrow('with its negative prompt');
    expect(parseVisualCommissionPlan(render(''), still).steps).toHaveLength(1);
  });

  it('says in plain words what was wrong with a reply', async () => {
    mocks.run.mockResolvedValueOnce({ text: JSON.stringify({ designs: [{ ...designs[0], description: '' }, designs[1]] }) });
    expect(await runStructuredVisualPlanner(mocks.current, {})).toBe(false);
    expect(mocks.current.failureReason).toContain('designs.0.description: ');
    expect(mocks.current.failureReason).not.toContain('"code"');
  });

  it('requires the project draft and accepts only prose, leaving film markers to the server', async () => {
    mocks.current.commissionProduction = { destination: 'film', subjects: [] };
    const projectText = 'A ship sails.';
    const plan = draft => JSON.stringify({ projectText: draft, renders: [video()] });
    for (const value of [undefined, '[[TAKE forged.mp4]]']) expect(() => parseVisualCommissionPlan(plan(value), mocks.current)).toThrow();
    mocks.run.mockResolvedValueOnce({ text: plan(projectText) });
    expect(await runStructuredVisualPlanner(mocks.current, {})).toBe(true);
    expect(mocks.setPlan.mock.calls[0][2].projectText).toBe(projectText);
    expect(mocks.buildPrompt.mock.calls[0][0].commissionProduction.destination).toBe('film');
  });

  it('keeps finished sheets separate from the requested final image count on replan', () => {
    const p = { ...project('image', { imageCount: 1 }), commissionProduction: { subjects: [production.subjects[0]] } };
    const plan = parseVisualCommissionPlan(reply(image()), p);
    const done = { ...plan.steps[0], status: 'done', result: { jobId: 'portrait' } };
    p.plan = { steps: [done, { ...plan.steps[1], status: 'failed' }] };
    const retry = parseVisualCommissionPlan(reply(image('Retry')), p);
    expect(retry.steps[0]).toEqual(done);
    expect(retry.steps[1]).toMatchObject({ stepId: 'render-1', dependsOn: ['sheet-1'], args: { params: { prompt: 'Retry' } } });
  });
});
