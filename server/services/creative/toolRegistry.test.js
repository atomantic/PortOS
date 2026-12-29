import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { z } from '../../lib/schema/index.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-tool-registry-') }));
afterAll(cleanupTempDataRoots);

// Mock the voice registry so hydration + the hydrateFrom guard resolve without
// pulling the heavy voice/tool graph into this unit test.
vi.mock('../voice/tools.js', () => ({
  getToolMetadata: vi.fn((id) =>
    id === 'catalog_lookup'
      ? {
          id: 'catalog_lookup',
          description: 'VOICE catalog search description',
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        }
      : null),
  // Resolved specs carry the spec-build-time widening (custom catalog types in
  // the `type` enum) that the static metadata above lacks — hydration reads this.
  getToolSpecs: vi.fn(() => [
    {
      type: 'function',
      function: {
        name: 'catalog_lookup',
        description: 'VOICE catalog search description',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            type: { type: 'string', enum: ['character', 'wardrobe', 'faction'] },
          },
          required: ['query'],
        },
      },
    },
  ]),
  dispatchTool: vi.fn(async () => ({ summary: 'voice catalog result', results: [] })),
}));

// Mock the autonomy config + budget/usage services so gating is deterministic.
vi.mock('../cos/cosState.js', () => ({ loadState: vi.fn(async () => ({ config: {} })) }));
vi.mock('../domainUsage.js', () => ({
  getDomainBudgetStatus: vi.fn(async () => ({ withinBudget: true, exceeded: null })),
  recordDomainUsage: vi.fn(async () => {}),
}));

// Mock every wrapped entry point — keeps the real services (and their heavy
// import side effects) out, and makes each tool's execute an observable spy.
vi.mock('../universeBuilder.js', () => ({
  createUniverse: vi.fn(async () => ({ id: 'u1' })),
  needsEntryIdPersist: vi.fn(async () => false),
  updateUniverse: vi.fn(async () => ({})),
}));
vi.mock('../universeBuilderExpand.js', () => ({ expandWorldTemplate: vi.fn(async () => ({ logline: 'x' })) }));
vi.mock('../universeBuilderRender.js', () => ({ renderUniverseJobs: vi.fn(async () => ({ jobs: [] })) }));
vi.mock('../storyBuilder.js', () => ({
  createStorySession: vi.fn(async () => ({ id: 's1' })),
  generateStep: vi.fn(async () => ({ runId: 'r1' })),
  generateIssuesFromArc: vi.fn(async () => ({ createdIssues: [] })),
}));
vi.mock('../writersRoom/local.js', () => ({ createWork: vi.fn(async () => ({ id: 'w1' })) }));
vi.mock('../writersRoom/evaluator.js', () => ({ runAnalysis: vi.fn(async () => ({ status: 'succeeded' })) }));
vi.mock('../pipeline/series.js', () => ({ createSeries: vi.fn(async () => ({ id: 'ser1' })) }));
vi.mock('../pipeline/seriesGenerate.js', () => ({ generateSeriesConcept: vi.fn(async () => ({ name: 'C' })) }));
vi.mock('../pipeline/textStages.js', () => ({ generateStage: vi.fn(async () => ({ stage: 'st' })) }));
vi.mock('../pipeline/seriesAutopilot/orchestrator.js', () => ({ startSeriesAutopilot: vi.fn(async () => ({ runId: 'ap1' })) }));
vi.mock('../pipeline/visualStages.js', () => ({
  renderComicCover: vi.fn(async () => ({ jobId: 'cov1', variant: 'proof' })),
  renderComicBackCover: vi.fn(async () => ({ jobId: 'bcov1', variant: 'proof' })),
  renderVolumeCover: vi.fn(async () => ({ jobId: 'vcov1', variant: 'proof' })),
  renderVolumeBackCover: vi.fn(async () => ({ jobId: 'vbcov1', variant: 'proof' })),
  renderComicPage: vi.fn(async () => ({ jobId: 'pg1', variant: 'proof', pageIndex: 0 })),
  refineComicPageRender: vi.fn(async () => ({ jobId: 'pgr1', variant: 'proof', pageIndex: 0 })),
}));
vi.mock('../mediaJobQueue/index.js', () => ({ enqueueJob: vi.fn(() => ({ jobId: 'mj1' })) }));
// media_enqueueVideoJob reconciles render geometry against the project's locked
// preset via a dynamic import of the CD project store — mock it so the video
// preset-enforcement path is observable without a DB.
vi.mock('../creativeDirector/local.js', () => ({ getProject: vi.fn(async () => null) }));
// The render-backend pin ladder in tools/media.js reads the INSTALL's settings.
// Unmocked, that is the developer's own `data/settings.json`: on a machine with
// a cloud video backend pinned for the creative agent, the enqueue resolves to
// that backend and correctly strips the local-only render knobs — so these
// assertions passed on CI and on an unconfigured checkout, and failed on a
// configured one. The pin is a fixture here, per test, not ambient state.
vi.mock('../settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../catalog/catalogDB.js', () => ({ listIngredients: vi.fn(async () => ({ items: [] })) }));
vi.mock('../creativeDirector/autoCast.js', () => ({ suggestCastForBrief: vi.fn(async () => []) }));

import { loadState } from '../cos/cosState.js';
import { dispatchTool as dispatchVoiceTool } from '../voice/tools.js';
import { getDomainBudgetStatus, recordDomainUsage } from '../domainUsage.js';
import { createSeries } from '../pipeline/series.js';
import { generateStage } from '../pipeline/textStages.js';
import { startSeriesAutopilot } from '../pipeline/seriesAutopilot/orchestrator.js';
import { renderComicCover, renderVolumeCover, renderComicPage, refineComicPageRender } from '../pipeline/visualStages.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { getProject } from '../creativeDirector/local.js';
import { getSettings } from '../settings.js';
import {
  CREATIVE_TOOLS,
  getToolSpecs,
  getCreativeToolMetadata,
  filterDestructive,
  getCommissionPlanError,
  isToolAllowedForTargetAbility,
  assertCreativeToolIntegrity,
  getProjectBudgetStatus,
  dispatchCreativeTool,
} from './toolRegistry.js';
import { appendCreativeLedgerEntry } from './creativeRunLedger.js';

const setMode = (mode) => loadState.mockResolvedValue({ config: { domainAutonomy: { cos: mode } } });

beforeEach(() => {
  vi.clearAllMocks();
  loadState.mockResolvedValue({ config: {} });
  getDomainBudgetStatus.mockResolvedValue({ withinBudget: true, exceeded: null });
});

describe('registry shape', () => {
  it('registers the seven-domain tool inventory with unique names', () => {
    const names = CREATIVE_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const prefix of ['universe_', 'storyBuilder_', 'writersRoom_', 'pipeline_', 'media_', 'catalog_', 'cd_']) {
      expect(names.some((n) => n.startsWith(prefix))).toBe(true);
    }
  });

  it('every tool carries schema + execute + a valid cost class', () => {
    for (const t of CREATIVE_TOOLS) {
      expect(typeof t.execute).toBe('function');
      expect(typeof t.schema.parse).toBe('function');
      expect(['free', 'llm', 'render']).toContain(t.costClass);
    }
  });

  it('every registered tool name is function-calling-safe (no dots)', () => {
    for (const name of CREATIVE_TOOLS.map((tool) => tool.name)) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
  });

  it('getToolSpecs returns OpenAI function specs suitable for a prompt', () => {
    const specs = getToolSpecs();
    expect(specs.length).toBe(CREATIVE_TOOLS.length);
    for (const s of specs) {
      expect(s.type).toBe('function');
      expect(typeof s.function.name).toBe('string');
      expect(s.function.parameters.type).toBe('object');
    }
  });

  it('limits a commission planner to tools for the selected UI output type', () => {
    expect(getToolSpecs({ targetAbility: 'video' }).map((s) => s.function.name))
      .toEqual(['media_enqueueVideoJob']);
    expect(getToolSpecs({ targetAbility: 'image' }).map((s) => s.function.name))
      .toEqual(['media_enqueueImageJob']);
    expect(getToolSpecs({ targetAbility: 'music' }).map((s) => s.function.name))
      .toEqual(['media_enqueueAudioJob']);
    expect(getToolSpecs({ targetAbility: 'music-video' }).map((s) => s.function.name).sort())
      .toEqual(['media_enqueueAudioJob', 'media_enqueueVideoJob']);
    expect(getToolSpecs({ targetAbility: 'series' }).every((s) =>
      s.function.name.startsWith('pipeline_') || s.function.name.startsWith('universe_'))).toBe(true);
  });

  it('counts the exact reference steps only on a server-planned production', () => {
    const production = { subjects: [{ sheet: true }], openingFrame: true };
    const directive = { constraints: { targetAbility: 'video' } };
    const sheet = { stepId: 'sheet-1', toolName: 'media_enqueueImageJob' };
    const opening = { stepId: 'opening-frame', toolName: 'media_enqueueImageJob', dependsOn: ['sheet-1'] };
    const clip = { toolName: 'media_enqueueVideoJob', dependsOn: ['sheet-1', 'opening-frame'] };
    const plan = { steps: [sheet, opening, clip] };
    expect(getCommissionPlanError(plan, directive, production)).toBeNull();
    expect(getCommissionPlanError(plan, directive)).toMatch(/not allowed/);
    expect(getCommissionPlanError({ steps: [opening, sheet, clip] }, directive, production)).toMatch(/required commission reference/);
    expect(getCommissionPlanError({ steps: [sheet, opening, { ...clip, dependsOn: [] }] }, directive, production)).toMatch(/must wait/);
  });

  it('validates a commission plan against its selected lane and artifact count', () => {
    const directive = { constraints: { targetAbility: 'image', generation: { imageCount: 2 } } };
    expect(getCommissionPlanError({ steps: [
      { toolName: 'media_enqueueImageJob' },
      { toolName: 'media_enqueueImageJob' },
    ] }, directive)).toBeNull();
    expect(getCommissionPlanError({ steps: [{ toolName: 'media_enqueueVideoJob' }] }, directive))
      .toMatch(/not allowed/);
    expect(getCommissionPlanError({ steps: [{ toolName: 'media_enqueueImageJob' }] }, directive))
      .toMatch(/exactly 2/);
    // A picture could never reach the video, so a plan that makes one is refused.
    expect(getCommissionPlanError({ steps: [
      { toolName: 'media_enqueueAudioJob' }, { toolName: 'media_enqueueImageJob' }, { toolName: 'media_enqueueVideoJob' },
    ] }, { constraints: { targetAbility: 'music-video' } })).toBe('Tool "media_enqueueImageJob" is not allowed for commission type music-video');
    expect(isToolAllowedForTargetAbility('pipeline_createSeries', 'series')).toBe(true);
    expect(isToolAllowedForTargetAbility('media_enqueueVideoJob', 'series')).toBe(false);
  });

  it('rejects an unadvertised commission tool again at dispatch', async () => {
    await expect(dispatchCreativeTool(
      'media_enqueueVideoJob', { params: { prompt: 'p' } }, { targetAbility: 'image' },
    )).rejects.toThrow(/not allowed for commission type image/);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('hydrates catalog_searchIngredients from the voice tool\'s RESOLVED spec (custom types survive)', () => {
    const meta = getCreativeToolMetadata('catalog_searchIngredients');
    expect(meta.description).toBe('VOICE catalog search description');
    expect(meta.parameters.required).toEqual(['query']);
    // The widened enum (custom catalog types) from the resolved spec must survive,
    // not the static built-in-only metadata.
    expect(meta.parameters.properties.type.enum).toEqual(['character', 'wardrobe', 'faction']);
  });
});

describe('assertCreativeToolIntegrity', () => {
  const ok = { name: 'a_x', costClass: 'free', schema: z.object({}), execute: () => {} };

  it('accepts a valid tool set', () => {
    expect(() => assertCreativeToolIntegrity([ok])).not.toThrow();
  });
  it('throws on a duplicate name', () => {
    expect(() => assertCreativeToolIntegrity([ok, { ...ok }])).toThrow(/duplicate tool name/);
  });
  it('throws on a function-calling-unsafe (dotted) name', () => {
    expect(() => assertCreativeToolIntegrity([{ ...ok, name: 'a.x' }])).toThrow(/function-calling-safe/);
  });
  it('throws on a missing execute', () => {
    expect(() => assertCreativeToolIntegrity([{ ...ok, execute: undefined }])).toThrow(/missing execute/);
  });
  it('throws on a missing Zod schema', () => {
    expect(() => assertCreativeToolIntegrity([{ ...ok, schema: undefined }])).toThrow(/missing a Zod schema/);
  });
  it('throws on an invalid cost class', () => {
    expect(() => assertCreativeToolIntegrity([{ ...ok, costClass: 'bogus' }])).toThrow(/invalid costClass/);
  });
  it('throws when hydrateFrom names an unknown voice tool', () => {
    expect(() => assertCreativeToolIntegrity([{ ...ok, hydrateFrom: 'nope' }], () => null)).toThrow(/hydrateFrom/);
  });
});

describe('filterDestructive', () => {
  it('excludes destructive tools by default and includes them on request', () => {
    const tools = [{ name: 'a' }, { name: 'b', destructive: true }];
    expect(filterDestructive(tools, false).map((t) => t.name)).toEqual(['a']);
    expect(filterDestructive(tools, true).map((t) => t.name)).toEqual(['a', 'b']);
  });
});

describe('dispatch gating per mode', () => {
  it('off → rejects without executing or charging', async () => {
    setMode('off');
    const out = await dispatchCreativeTool('pipeline_createSeries', { name: 'S' });
    expect(out).toMatchObject({ ok: false, rejected: true, reason: 'autonomy-off', mode: 'off' });
    expect(createSeries).not.toHaveBeenCalled();
    expect(recordDomainUsage).not.toHaveBeenCalled();
  });

  it('creates a series with the commission episode count over the planner\'s own number', async () => {
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S', issueCountTarget: 12 }, { episodeCount: 3 });
    expect(createSeries).toHaveBeenLastCalledWith({ name: 'S', issueCountTarget: 3 });
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, {});
    expect(createSeries).toHaveBeenLastCalledWith({ name: 'S' });
  });

  it('offers the planner a place for the commission style, and hands it to the new series', async () => {
    const spec = getToolSpecs({ targetAbility: 'series' }).find((tool) => tool.function.name === 'pipeline_createSeries');
    expect(spec.function.parameters.properties).toHaveProperty('styleNotes');
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S', styleNotes: 'Ink wash, muted colors.' });
    expect(createSeries).toHaveBeenLastCalledWith({ name: 'S', styleNotes: 'Ink wash, muted colors.' });
  });

  it('dry-run → returns a plan frame with no side effects', async () => {
    setMode('dry-run');
    const out = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' });
    expect(out).toMatchObject({ ok: true, planned: true, mode: 'dry-run', tool: 'pipeline_generateStage', costClass: 'llm' });
    expect(out.args).toMatchObject({ issueId: 'i1', stageId: 'st1' });
    expect(generateStage).not.toHaveBeenCalled();
    expect(recordDomainUsage).not.toHaveBeenCalled();
  });

  it('execute → runs the wrapped entry point and returns its result', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool('pipeline_createSeries', { name: 'S' });
    expect(out).toMatchObject({ ok: true, mode: 'execute', tool: 'pipeline_createSeries' });
    expect(out.result).toEqual({ id: 'ser1' });
    expect(createSeries).toHaveBeenCalledWith({ name: 'S' });
  });

  it('creative mode mirrors cos but an explicit creative override wins', async () => {
    loadState.mockResolvedValue({ config: { domainAutonomy: { cos: 'off', creative: 'execute' } } });
    const out = await dispatchCreativeTool('pipeline_createSeries', { name: 'S' });
    expect(out.ok).toBe(true);
    expect(createSeries).toHaveBeenCalled();
  });

  it('rejects an unknown tool', async () => {
    await expect(dispatchCreativeTool('nope.doThing', {})).rejects.toThrow(/Unknown creative tool/);
  });

  it('throws on invalid args (Zod) before any gating', async () => {
    setMode('execute');
    await expect(dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1' })).rejects.toBeInstanceOf(z.ZodError);
    expect(generateStage).not.toHaveBeenCalled();
  });
});

describe('budget charging', () => {
  it('charges one action for an llm tool on execute', async () => {
    setMode('execute');
    await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' });
    expect(recordDomainUsage).toHaveBeenCalledWith('cos', { actions: 1 });
    expect(generateStage).toHaveBeenCalled();
  });

  it('charges for a render (media) tool on execute', async () => {
    setMode('execute');
    await dispatchCreativeTool('media_enqueueImageJob', { params: { prompt: 'p' } }, { projectId: 'p1' });
    expect(recordDomainUsage).toHaveBeenCalledWith('cos', { actions: 1 });
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'image', params: { prompt: 'p' }, owner: 'creative-director:p1' });
  });

  it('forces a video render onto the project LOCKED aspect preset, dropping the planner-guessed aspectRatio', async () => {
    setMode('execute');
    // Project is locked to 9:16; the planner (wrongly) emitted a 16:9 string and
    // no width/height — the exact shape that produced a 768×512 landscape render.
    getProject.mockResolvedValueOnce({
      id: 'p1', aspectRatio: '9:16', quality: 'high', targetDurationSeconds: 10,
    });
    await dispatchCreativeTool(
      'media_enqueueVideoJob',
      { params: { prompt: 'a surreal hallway', aspectRatio: '16:9', durationSeconds: 6 } },
      { projectId: 'p1' },
    );
    const enqueued = enqueueJob.mock.calls.at(-1)[0];
    expect(enqueued.kind).toBe('video');
    // 9:16 preset → 432×768 (portrait), NOT the worker's 768×512 default.
    expect(enqueued.params.width).toBe(432);
    expect(enqueued.params.height).toBe(768);
    // The worker-ignored aspectRatio key is stripped so it can't mislead.
    expect(enqueued.params).not.toHaveProperty('aspectRatio');
    // Creative content the planner owns is preserved.
    expect(enqueued.params.prompt).toBe('a surreal hallway');
    // A shorter per-beat duration wins for numFrames. The exact count follows the default model's frame grid.
    expect(enqueued.params.numFrames / enqueued.params.fps).toBeCloseTo(6, 0);
    expect(enqueued.params.fps).toBe(30); // high quality
  });

  it('leaves video params untouched when there is no owning project (bare enqueue)', async () => {
    setMode('execute');
    // No projectId → the preset reconciliation short-circuits before any project read.
    await dispatchCreativeTool('media_enqueueVideoJob', { params: { prompt: 'p', width: 640 } }, {});
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'video', params: { prompt: 'p', width: 640 }, owner: 'creative' });
  });

  it('routes onto a pinned cloud video backend, dropping the local-only render knobs', async () => {
    setMode('execute');
    // The install pins a metered backend for the creative agent. Its renderer
    // owns the model namespace, so mlx_video's numFrames/fps/steps/guidance are
    // meaningless there and must not ride along — only the geometry and the
    // creative content do. This is the path an unmocked settings read was
    // silently exercising on a configured install.
    getSettings.mockResolvedValueOnce({
      renderDefaults: { 'creative-agent': { videoMode: 'reactor' } },
      videoGen: { reactor: { apiKey: 'test-key' } },
    });
    await dispatchCreativeTool(
      'media_enqueueVideoJob',
      { params: { prompt: 'p', width: 640, numFrames: 184, fps: 30, steps: 30, guidanceScale: 3.5 } },
      {},
    );
    const enqueued = enqueueJob.mock.calls.at(-1)[0];
    expect(enqueued.params.mode).toBe('reactor');
    expect(enqueued.params.prompt).toBe('p');
    expect(enqueued.params.width).toBe(640);
    for (const knob of ['numFrames', 'fps', 'steps', 'guidanceScale']) {
      expect(enqueued.params).not.toHaveProperty(knob);
    }
  });

  it('tags a planner-enqueued audio job with creativeDirectorMusicBed so the durable hook files it onto the project (#2772)', async () => {
    setMode('execute');
    await dispatchCreativeTool(
      'media_enqueueAudioJob',
      { params: { prompt: 'a mournful synth score', engine: 'musicgen' } },
      { projectId: 'p1' },
    );
    const enqueued = enqueueJob.mock.calls.at(-1)[0];
    expect(enqueued.kind).toBe('audio');
    // Without this tag, project.musicBed stays null and the run has no surfaced output.
    expect(enqueued.params.creativeDirectorMusicBed).toEqual({ projectId: 'p1' });
    // Creative params the planner owns are preserved.
    expect(enqueued.params.prompt).toBe('a mournful synth score');
    expect(enqueued.owner).toBe('creative-director:p1');
  });

  it('leaves audio params untagged when there is no owning project (bare enqueue)', async () => {
    setMode('execute');
    await dispatchCreativeTool('media_enqueueAudioJob', { params: { prompt: 'p' } }, {});
    const enqueued = enqueueJob.mock.calls.at(-1)[0];
    expect(enqueued.kind).toBe('audio');
    expect(enqueued.params).not.toHaveProperty('creativeDirectorMusicBed');
  });

  it('preserves an explicit creativeDirectorMusicBed tag the caller already set', async () => {
    setMode('execute');
    await dispatchCreativeTool(
      'media_enqueueAudioJob',
      { params: { prompt: 'p', creativeDirectorMusicBed: { projectId: 'explicit' } } },
      { projectId: 'p1' },
    );
    const enqueued = enqueueJob.mock.calls.at(-1)[0];
    expect(enqueued.params.creativeDirectorMusicBed).toEqual({ projectId: 'explicit' });
  });

  it('does not charge a free tool', async () => {
    setMode('execute');
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S' });
    expect(recordDomainUsage).not.toHaveBeenCalled();
  });

  it('catalog.searchIngredients delegates to the voice catalog_lookup tool (honors the hydrated contract)', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool('catalog_searchIngredients', { query: 'noir' }, { some: 'ctx' });
    expect(dispatchVoiceTool).toHaveBeenCalledWith('catalog_lookup', { query: 'noir' }, { some: 'ctx' });
    expect(out.ok).toBe(true);
    expect(recordDomainUsage).not.toHaveBeenCalled(); // free tool
  });

  it('rejects when the budget is exhausted, without executing', async () => {
    setMode('execute');
    getDomainBudgetStatus.mockResolvedValue({ withinBudget: false, exceeded: 'actions' });
    const out = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' });
    expect(out).toMatchObject({ ok: false, rejected: true, reason: 'budget', exceeded: 'actions' });
    expect(generateStage).not.toHaveBeenCalled();
    expect(recordDomainUsage).not.toHaveBeenCalled();
  });

  it('does NOT charge a self-budgeting tool (Series Autopilot charges its own steps)', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool('pipeline_startSeriesAutopilot', { seriesId: 'ser1' });
    expect(out.ok).toBe(true);
    expect(startSeriesAutopilot).toHaveBeenCalled();
    expect(getDomainBudgetStatus).not.toHaveBeenCalled();
    expect(recordDomainUsage).not.toHaveBeenCalled();
  });

  // `unlockForRun` clears locks the user set BY HAND. It is per-run-only and
  // unticked on every render precisely so a human arms it each time — an LLM
  // agent picking it out of this tool's free-form `options` passthrough would
  // be exactly the unattended lock-clearing the option is designed to prevent.
  it('strips unlockForRun from the autopilot options an agent passes, keeping the rest', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool('pipeline_startSeriesAutopilot', {
      seriesId: 'ser1',
      options: { unlockForRun: true, includeVisual: true },
    });
    expect(out.ok).toBe(true);
    expect(startSeriesAutopilot).toHaveBeenCalledWith('ser1', { includeVisual: true });
  });

  // #2220 — the cover-render tools wrap the shared render+persist service so an
  // orchestrated cover completes like a user-driven one; they charge as renders.
  it('dispatches pipeline_renderComicCover through the shared render service and charges one render action', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool('pipeline_renderComicCover', { issueId: 'i1', coverScript: 'c' });
    expect(out).toMatchObject({ ok: true, tool: 'pipeline_renderComicCover', longRunning: true });
    expect(renderComicCover).toHaveBeenCalledWith('i1', { coverScript: 'c' });
    expect(recordDomainUsage).toHaveBeenCalledWith('cos', { actions: 1 });
  });

  it('dispatches pipeline_renderVolumeCover with seriesId + seasonId split from options', async () => {
    setMode('execute');
    await dispatchCreativeTool('pipeline_renderVolumeCover', { seriesId: 'ser1', seasonId: 'sea1', target: 'final' });
    expect(renderVolumeCover).toHaveBeenCalledWith('ser1', 'sea1', { target: 'final' });
  });

  it('rejects a cover-render tool call missing its required id via the Zod gate', async () => {
    setMode('execute');
    await expect(dispatchCreativeTool('pipeline_renderComicCover', {})).rejects.toBeInstanceOf(z.ZodError);
    expect(renderComicCover).not.toHaveBeenCalled();
  });

  // #2241 — the page-render + refine-render tools wrap the shared enqueue+persist
  // service (renderComicPage / refineComicPageRender) so an orchestrated page
  // completes like a user-driven one; they charge as renders.
  it('dispatches pipeline_renderComicPage through the shared render+persist service and charges one render action', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool('pipeline_renderComicPage', { issueId: 'i1', pageIndex: 2, target: 'final' });
    expect(out).toMatchObject({ ok: true, tool: 'pipeline_renderComicPage', longRunning: true });
    expect(renderComicPage).toHaveBeenCalledWith('i1', { pageIndex: 2, target: 'final' });
    expect(recordDomainUsage).toHaveBeenCalledWith('cos', { actions: 1 });
  });

  it('dispatches pipeline_refineComicPageRender with issueId split from the refine options', async () => {
    setMode('execute');
    await dispatchCreativeTool('pipeline_refineComicPageRender', { issueId: 'i1', pageIndex: 0, instruction: 'warm the light' });
    expect(refineComicPageRender).toHaveBeenCalledWith('i1', { pageIndex: 0, instruction: 'warm the light' });
  });

  it('rejects a page-render tool call missing pageIndex via the Zod gate', async () => {
    setMode('execute');
    await expect(dispatchCreativeTool('pipeline_renderComicPage', { issueId: 'i1' })).rejects.toBeInstanceOf(z.ZodError);
    expect(renderComicPage).not.toHaveBeenCalled();
  });

  it('rejects a refine-render tool call missing its instruction via the Zod gate', async () => {
    setMode('execute');
    await expect(dispatchCreativeTool('pipeline_refineComicPageRender', { issueId: 'i1', pageIndex: 0 })).rejects.toBeInstanceOf(z.ZodError);
    expect(refineComicPageRender).not.toHaveBeenCalled();
  });
});

describe('wrapped-service self-rejection', () => {
  it('surfaces a tool that returns { rejected: true } as a rejected dispatch, not executed', async () => {
    setMode('execute');
    startSeriesAutopilot.mockResolvedValueOnce({ rejected: true, mode: 'off' });
    const appendLedger = vi.fn(async () => {});
    const out = await dispatchCreativeTool('pipeline_startSeriesAutopilot', { seriesId: 'ser1' }, { appendLedger });
    expect(out).toMatchObject({ ok: false, rejected: true });
    expect(out.result).toEqual({ rejected: true, mode: 'off' });
    expect(appendLedger.mock.calls[0][0].outcome).toBe('rejected');
  });

  it('refunds the charged action when a non-selfBudgeted llm tool self-rejects', async () => {
    setMode('execute');
    // generateStage is COST_LLM and NOT selfBudgeted, so dispatch charges before
    // execute; a self-reject must refund so a no-op doesn't burn budget.
    generateStage.mockResolvedValueOnce({ rejected: true, reason: 'inner-gate' });
    const out = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' });
    expect(out).toMatchObject({ ok: false, rejected: true, reason: 'inner-gate' });
    expect(recordDomainUsage).toHaveBeenCalledWith('cos', { actions: 1 });
    expect(recordDomainUsage).toHaveBeenCalledWith('cos', { actions: -1 });
  });
});

describe('run ledger append', () => {
  it('appends an executed entry with tool, digest, outcome and timing', async () => {
    setMode('execute');
    const appendLedger = vi.fn(async () => {});
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, { projectId: 'p1', appendLedger });
    expect(appendLedger).toHaveBeenCalledTimes(1);
    const entry = appendLedger.mock.calls[0][0];
    expect(entry).toMatchObject({ tool: 'pipeline_createSeries', outcome: 'executed' });
    expect(typeof entry.argsDigest).toBe('string');
    expect(typeof entry.timingMs).toBe('number');
  });

  it('records outcome=rejected when off', async () => {
    setMode('off');
    const appendLedger = vi.fn(async () => {});
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, { appendLedger });
    expect(appendLedger.mock.calls[0][0].outcome).toBe('rejected');
  });

  it('records outcome=planned in dry-run', async () => {
    setMode('dry-run');
    const appendLedger = vi.fn(async () => {});
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, { appendLedger });
    expect(appendLedger.mock.calls[0][0].outcome).toBe('planned');
  });

  it('records outcome=error and rethrows when the tool throws', async () => {
    setMode('execute');
    generateStage.mockRejectedValueOnce(new Error('boom'));
    const appendLedger = vi.fn(async () => {});
    await expect(
      dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' }, { appendLedger }),
    ).rejects.toThrow('boom');
    expect(appendLedger.mock.calls[0][0]).toMatchObject({ outcome: 'error', error: 'boom' });
  });

  it('a ledger sink failure never breaks the dispatch', async () => {
    setMode('execute');
    const appendLedger = vi.fn(async () => { throw new Error('disk full'); });
    const out = await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, { projectId: 'p1', appendLedger });
    expect(out.ok).toBe(true);
  });
});

describe('per-project directive budgetCap enforcement', () => {
  it('budgetCap = 0 blocks budgeted tools immediately without executing or charging cos', async () => {
    setMode('execute');
    const out = await dispatchCreativeTool(
      'pipeline_generateStage',
      { issueId: 'i1', stageId: 'st1' },
      { projectId: 'cap-zero', budgetCap: 0 },
    );
    expect(out).toEqual({
      ok: false,
      rejected: true,
      reason: 'project-budget',
      exceeded: 'actions',
      budgetCap: 0,
      used: 0,
      mode: 'execute',
      tool: 'pipeline_generateStage',
    });
    expect(generateStage).not.toHaveBeenCalled();
    expect(recordDomainUsage).not.toHaveBeenCalled();
    expect(getDomainBudgetStatus).not.toHaveBeenCalled();
  });

  it('budgetCap = 0 leaves free and self-budgeted tools unaffected', async () => {
    setMode('execute');
    const freeOut = await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, { projectId: 'cap-zero-free', budgetCap: 0 });
    expect(freeOut.ok).toBe(true);
    expect(createSeries).toHaveBeenCalled();

    const autopilotOut = await dispatchCreativeTool('pipeline_startSeriesAutopilot', { seriesId: 'ser1' }, { projectId: 'cap-zero-free', budgetCap: 0 });
    expect(autopilotOut.ok).toBe(true);
    expect(startSeriesAutopilot).toHaveBeenCalled();
  });

  it('enforces budgetCap < global cos cap by counting same-UTC-day executed budgeted entries', async () => {
    setMode('execute');
    getDomainBudgetStatus.mockResolvedValue({ withinBudget: true, exceeded: null });

    // Free and self-budgeted executions must not consume the project's budgetCap=2.
    await dispatchCreativeTool('pipeline_createSeries', { name: 'S' }, { projectId: 'cap-two', budgetCap: 2 });
    await dispatchCreativeTool('pipeline_startSeriesAutopilot', { seriesId: 'ser1' }, { projectId: 'cap-two', budgetCap: 2 });

    const first = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' }, { projectId: 'cap-two', budgetCap: 2 });
    const second = await dispatchCreativeTool('media_enqueueImageJob', { params: { prompt: 'p' } }, { projectId: 'cap-two', budgetCap: 2 });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(recordDomainUsage).toHaveBeenCalledTimes(2);

    const third = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st2' }, { projectId: 'cap-two', budgetCap: 2 });
    expect(third).toEqual({
      ok: false,
      rejected: true,
      reason: 'project-budget',
      exceeded: 'actions',
      budgetCap: 2,
      used: 2,
      mode: 'execute',
      tool: 'pipeline_generateStage',
    });
    expect(generateStage).toHaveBeenCalledTimes(1);
    expect(recordDomainUsage).toHaveBeenCalledTimes(2);
    expect(await getProjectBudgetStatus('cap-two', 2)).toEqual({
      withinBudget: false,
      exceeded: 'actions',
      budgetCap: 2,
      used: 2,
    });
  });

  it('defers solely to global cos budget when budgetCap is null', async () => {
    setMode('execute');
    await appendCreativeLedgerEntry('cap-null', { tool: 'pipeline_generateStage', costClass: 'llm', outcome: 'executed' });
    getDomainBudgetStatus.mockResolvedValueOnce({ withinBudget: true, exceeded: null });
    const okOut = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' }, { projectId: 'cap-null', budgetCap: null });
    expect(okOut.ok).toBe(true);

    getDomainBudgetStatus.mockResolvedValueOnce({ withinBudget: false, exceeded: 'actions' });
    const blockedOut = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st2' }, { projectId: 'cap-null', budgetCap: null });
    expect(blockedOut).toMatchObject({ ok: false, rejected: true, reason: 'budget', exceeded: 'actions' });
  });

  it('still honors the global cos budget when it is stricter than budgetCap', async () => {
    setMode('execute');
    getDomainBudgetStatus.mockResolvedValue({ withinBudget: false, exceeded: 'actions' });
    const out = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' }, { projectId: 'cap-high', budgetCap: 50 });
    expect(out).toMatchObject({ ok: false, rejected: true, reason: 'budget', exceeded: 'actions' });
    expect(generateStage).not.toHaveBeenCalled();
  });

  it('resets the project daily action count at UTC midnight rollover', async () => {
    setMode('execute');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-23T23:59:59.000Z'));
      const first = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st1' }, { projectId: 'cap-rollover', budgetCap: 1 });
      expect(first.ok).toBe(true);

      vi.setSystemTime(new Date('2026-11-23T23:59:59.500Z'));
      const sameDayBlocked = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st2' }, { projectId: 'cap-rollover', budgetCap: 1 });
      expect(sameDayBlocked).toMatchObject({ ok: false, rejected: true, reason: 'project-budget', budgetCap: 1, used: 1 });

      vi.setSystemTime(new Date('2026-11-24T00:00:00.000Z'));
      const nextDayAllowed = await dispatchCreativeTool('pipeline_generateStage', { issueId: 'i1', stageId: 'st2' }, { projectId: 'cap-rollover', budgetCap: 1 });
      expect(nextDayAllowed.ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
