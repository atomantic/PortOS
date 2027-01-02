/**
 * World Builder roles and review / improve runs through the real router,
 * orchestrator and prompts. Doubled: the row store, providers, the prompt
 * runner, catalog reads and the map queue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { resolveCliEffort } from '../../lib/provider/providerModels.js';

// `merged` maps a catalog item merged away to the one it was merged into; `active` is the active provider's id.
const world = vi.hoisted(() => ({ rows: new Map(), providers: {}, active: 'api', items: {}, merged: {}, media: {}, prompt: null, queued: [], failMutate: 0, created: [], holdMutate: null, paused: {} }));

vi.mock('../../services/modelStore.js', async () => {
  const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
  const live = (id) => {
    const row = world.rows.get(id);
    return row && !row.deleted ? structuredClone(row) : null;
  };
  return {
    createJsonRowStore: ({ deriveStatus }) => ({
      mutateModel: async (id, mutate) => {
        // A slow write, held until the test releases it.
        if (world.holdMutate) await world.holdMutate.wait(mutate);
        // A write that fails after earlier steps succeeded (a lost connection, a crash).
        if (world.failMutate > 0) { world.failMutate -= 1; throw new Error('Database unavailable'); }
        const current = live(id);
        if (!current) throw new Refusal('World Project not found', { status: 404, code: 'NOT_FOUND' });
        const pending = mutate(current);
        const next = pending instanceof Promise ? await pending : pending;
        world.rows.set(id, { ...next, status: deriveStatus(next) });
        return structuredClone(world.rows.get(id));
      },
      listModels: async () => [],
      getModel: async (id) => live(id),
      insertRecord: async (record) => { world.rows.set(record.id, structuredClone(record)); return record; },
      deleteModel: async (id) => { world.rows.set(id, { ...world.rows.get(id), deleted: true }); return { ok: true }; },
    }),
  };
});
vi.mock('../../services/provider/providers.js', () => ({
  getAllProviders: vi.fn(async () => ({ activeProvider: world.active, providers: Object.values(world.providers) })),
  getProviderById: vi.fn(async (id) => world.providers[id] ?? null),
}));
// `paused` maps a provider to the status PortOS keeps while it is paused after an error.
vi.mock('../../services/provider/providerStatus.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { providerStatusEvents: new EventEmitter(), getProviderStatus: (id) => world.paused[id] ?? { available: true } };
});
vi.mock('../../services/settings.js', () => ({ getSettings: vi.fn(async () => ({ imageGen: { gemini: { enabled: true } } })) }));
vi.mock('../../services/promptRunner.js', () => ({
  runPromptThroughProvider: vi.fn(async (args) => world.prompt(args)), resolveEffectiveModel: (provider, model) => model || provider.defaultModel || null,
}));
const makeRecord = async (input) => {
  world.created.push(input);
  world.items[input.id] = { id: input.id, type: input.type, name: input.name, payload: input.payload };
  return world.items[input.id];
};
vi.mock('../../services/catalogDB/ingredients.js', () => ({
  updateIngredientPayloadKeys: async (id, update) => {
    const ingredient = world.items[id];
    Object.assign(ingredient.payload, update(ingredient.payload));
    return { ingredient };
  },
  getIngredient: vi.fn(async (id) => world.items[world.merged[id] ?? id] ?? null), createIngredient: vi.fn(async (input) => makeRecord(input)),
  getIngredientIdentityIds: vi.fn(async (id) => [id, ...Object.keys(world.merged).filter((from) => world.merged[from] === id)]),
}));
vi.mock('../../services/catalog/catalogPrimitives.js', () => ({
  createOwnedPrimitive: vi.fn(async (input, universeId, operationKey) => makeRecord({ ...input, universeId, operationKey })),
  withUserCreatedLock: (input) => input,
}));
vi.mock('../../services/embeddings.js', () => ({ embedIngredient: vi.fn(async () => ({})) }));
vi.mock('../../services/catalogDB/media.js', () => ({ listMediaForIngredient: vi.fn(async (id) => world.media[id] ?? []) }));
vi.mock('../../services/mediaJobQueue/index.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { mediaJobEvents: new EventEmitter(), getJob: vi.fn(), cancelJob: vi.fn(async () => true) };
});
vi.mock('../../services/catalog/catalogImageAttachHook.js', () => ({ catalogImagesSettled: vi.fn(async () => {}) }));
vi.mock('../../services/catalog/catalogSurfaceMaps.js', () => ({
  generateCatalogSurfaceMap: vi.fn(async (id, body) => { world.queued.push({ id, ...body }); return { jobId: 'job' }; }),
  generateCatalogView: vi.fn(async (id, body) => { world.queued.push({ id, view: true, ...body }); return { jobId: 'job' }; }),
}));
vi.mock('../../lib/pathSafety.js', async (original) => ({ ...await original(), resolveImageInputPath: (key) => (key ? `/example/images/${key}` : null) }));
vi.mock('../../services/codeAnimation/execution.js', () => ({ getCodeAnimationExecution: vi.fn(async () => ({
  executionMode: 'trusted-local', lanes: { blender: { ready: true } }, probe: { tools: { blender: { version: '5.3.0' } } },
})) }));

// Blender model doubles: a build settles on the next tick with the report the test queues.
const blender = vi.hoisted(() => ({ models: new Map(), kept: new Map(), reports: [], uploads: [], asset: null, toolReady: true, holdStart: null, onStart: null, renders: true, holdBuild: false, srcHash: 'src-1' }));
// The hash of a model's source as it is now (a rig refuses source that is not the published build's).
vi.mock('../../services/blenderWorkspace/treeHash.js', async (original) => ({ ...await original(), hashSourceEntries: vi.fn(async () => ({ tree: blender.hashOf?.() ?? blender.srcHash })) }));
vi.mock('../../services/blenderWorkspace/sourceTree.js', async (original) => ({ ...await original(), walkSourceTree: vi.fn(async () => []) }));
vi.mock('../../services/blenderModels/store.js', async () => {
  const { modelLifecycleEvents } = await import('../../services/modelLifecycleEvents.js');
  return {
    BLENDER_MODEL_CHANGED: 'blender-model:changed',
    getModel: vi.fn(async (id) => JSON.parse(JSON.stringify(blender.models.get(id) ?? null))),
    announceBlenderModel: (id) => modelLifecycleEvents.emit('blender-model:changed', { id }),
  };
});
vi.mock('../../services/blenderModels/driver.js', async () => {
  const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
  return { requireBlenderModelTool: vi.fn(async () => {
    if (!blender.toolReady) throw new Refusal('Needs Trusted local Blender', { status: 409, code: 'BLENDER_NOT_TRUSTED_LOCAL' });
    return { version: '5.3.0' };
  }) };
});
vi.mock('../../services/blenderModels/models.js', () => ({
  requireBlenderModel: vi.fn(async (id) => {
    if (!blender.models.has(id)) throw Object.assign(new Error('not found'), { status: 404 });
    return blender.models.get(id);
  }),
  createBlenderModel: vi.fn(async ({ name }) => {
    const id = `bmodel-0000000${blender.models.size}-0000-4000-8000-000000000000`;
    blender.models.set(id, { id, name, builds: [], files: {}, publishedBuildId: null });
    return { id };
  }),
  writeBlenderModelFile: vi.fn(async (id, path, content) => { blender.models.get(id).files[path] = content; }),
  readBlenderModelFile: vi.fn(async (id, path) => ({ path, content: blender.models.get(id).files[path] })),
  publishBlenderModelBuild: vi.fn(async (id, buildId) => { blender.models.get(id).publishedBuildId = buildId; }),
  getBlenderModelBuildFile: vi.fn(async (id, buildId) => ({ absolute: blender.asset.absolute, buildId })),
}));
vi.mock('../../services/blenderModels/replacedSource.js', () => ({
  keepReplacedSource: vi.fn(async (id, kept) => { blender.kept.set(id, kept); }),
  dropReplacedSource: vi.fn(async (id) => { blender.kept.delete(id); }),
}));
vi.mock('../../services/blenderModels/build.js', async () => {
  const { modelLifecycleEvents } = await import('../../services/modelLifecycleEvents.js');
  return {
    startBlenderModelBuild: vi.fn(async (id) => {
      if (blender.holdStart) await blender.holdStart;
      const model = blender.models.get(id);
      const build = { id: `build-2026122${model.builds.length}T000000Z-0000000${model.builds.length}`, status: 'running', publishable: false, error: null };
      model.builds.push(build);
      const report = blender.reports.shift();
      blender.onStart?.();
      build.finish = () => {
        if (build.status !== 'running') return;
        Object.assign(build, { status: 'complete', publishable: report.publishable });
        build.report = report;
        modelLifecycleEvents.emit('blender-model:changed', { id });
      };
      if (!blender.holdBuild) setImmediate(build.finish);
      return { job: {}, build: { ...build } };
    }),
    cancelBlenderModelBuild: vi.fn((id, buildId) => {
      const build = blender.models.get(id)?.builds.find((b) => b.id === buildId);
      if (build?.status !== 'running') return false;
      build.status = 'canceled';
      modelLifecycleEvents.emit('blender-model:changed', { id });
      return true;
    }),
  };
});
vi.mock('../../services/blenderModels/review.js', async () => {
  const { ServerError: Refusal } = await import('../../lib/errorHandler.js');
  const actionsOf = (id, buildId) => blender.models.get(id).builds.find((b) => b.id === buildId)?.report?.checks?.motion?.actions?.map((action) => action.id) ?? [];
  return {
    ACTION_SHEET: 'sheet-actions.jpg',
    presentBlenderModelReviews: async (model) => [{ buildId: model.publishedBuildId, renderedAt: 'today', views: ['front', 'three-quarter'], actions: actionsOf(model.id, model.publishedBuildId) }],
    readActionSheet: async (id, buildId) => (actionsOf(id, buildId).length ? { absolute: `/example/renders/${buildId}/sheet-actions.jpg`, actions: actionsOf(id, buildId) } : null),
    readBuildReport: vi.fn(async (id, buildId) => blender.models.get(id).builds.find((b) => b.id === buildId).report),
    resolveBlenderModelReviewFile: vi.fn(async (id, buildId, name) => {
      if (!blender.renders) throw new Refusal('That review file is not on this machine', { status: 404, code: 'NOT_FOUND' });
      return { absolute: `/example/renders/${buildId}/${name}`, type: 'image/png' };
    }),
  };
});
vi.mock('../../services/blenderModels/jobs.js', () => ({ blenderModelJobsSettled: vi.fn(async () => {}) }));
vi.mock('../../services/catalog/catalogMedia.js', () => ({
  uploadIngredientMediaFile: vi.fn(async (input) => { blender.uploads.push(input); return { mediaKey: 'models/lamp.glb' }; }),
}));

vi.mock('../../services/worldBuilder/sceneAssembly.js', async (original) => ({ ...await original(), showModelInScene: vi.fn(async () => {}) }));

const { default: routes } = await import('./projects.js');
const { runPromptThroughProvider } = await import('../../services/promptRunner.js');
const { showModelInScene } = await import('../../services/worldBuilder/sceneAssembly.js');
const { __testing } = await import('../../services/worldBuilder/orchestrator.js');

const app = express();
app.use(express.json());
app.use('/api/world-builder', routes);
app.use(errorMiddleware);

const BASE = '/api/world-builder/projects';
const ID = 'world-1';
const lamp = { type: 'concept', catalogId: 'lamp' };
const project = () => world.rows.get(ID);
const lastRun = () => project().runs.at(-1);
// The first run loads and transforms its whole module graph, seconds on a cold or busy machine. The bound only ends a wait that never comes true.
const until = (check) => vi.waitFor(check, { timeout: 20_000, interval: 10 });
const settled = () => until(() => expect(__testing.controllers.size).toBe(0));
const review = { verdict: 'needs-work', findings: [
  { severity: 'minor', target: 'front view', summary: 'Slight crop.', suggestedFix: '' },
  { severity: 'blocker', target: 'side normal map', summary: 'Shows the photo, not normals.', suggestedFix: 'Make a new one.' },
] };

beforeEach(() => {
  vi.clearAllMocks();
  world.queued = [];
  world.failMutate = 0;
  world.holdMutate = null;
  world.created = [];
  world.merged = {};
  world.paused = {};
  world.active = 'api';
  world.providers = {
    local: { id: 'local', name: 'LM Studio', type: 'api', endpoint: 'http://localhost:1234/v1', enabled: true, defaultModel: 'example-small' },
    api: { id: 'api', name: 'Example API', type: 'api', enabled: true, defaultModel: 'example-vision' },
    codex: { id: 'codex', name: 'Codex', type: 'cli', command: 'codex', harnessId: 'codex', enabled: true, defaultModel: 'gpt-5.5' },
    claude: { id: 'claude', name: 'Claude Code', type: 'cli', command: 'claude', enabled: true, defaultModel: 'example-model' },
    // Runs without host tools but cannot look at images: it can do some of the jobs.
    pi: { id: 'pi', name: 'Pi', type: 'cli', command: 'pi', enabled: true, defaultModel: 'example-model' },
    tui: { id: 'tui', name: 'Claude Code TUI', type: 'tui', command: 'claude', enabled: true, defaultModel: 'example-model' },
    opencode: { id: 'opencode', name: 'OpenCode', type: 'cli', command: 'opencode', enabled: true, defaultModel: 'example-local' },
    off: { id: 'off', name: 'Off', type: 'api', enabled: false },
  };
  world.items = { lamp: { id: 'lamp', name: 'Desk lamp', type: 'object', payload: { dimensions: { heightM: 0.5 } } } };
  world.media = { lamp: [
    { mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } },
    { mediaKey: 'side.png', kind: 'reference', library: { view: { slot: 'side' } } },
    { mediaKey: 'n1.png', kind: 'reference', role: 'map:normals', library: { derivedFrom: { mediaKey: 'side.png' }, map: { type: 'normals', source: { mode: 'codex' }, check: { ok: true, reasons: [] } } } },
  ] };
  world.prompt = async () => ({ text: JSON.stringify(review) });
  world.rows.clear();
  world.rows.set(ID, {
    id: ID, schemaVersion: 2, name: 'Study', description: '', depthProvider: 'gemini', status: 'idle',
    style: { universeId: null, moodBoardId: null, styleSnapshot: null },
    concepts: [{ catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null }],
    assets: [], scenes: [], roles: {}, runs: [], shots: [], deleted: false,
  });
});

describe('World Builder roles', () => {
  it('stores what will run: effort clamped to the model, cleared where there is none, and a role cleared by null', async () => {
    const res = await request(app).put(`${BASE}/${ID}/roles`).send({
      reviewer: { providerId: 'codex', model: 'gpt-5.5', effort: 'max' },
      editor: { providerId: 'api', effort: 'high' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.roles.reviewer).toEqual({ providerId: 'codex', model: 'gpt-5.5', effort: resolveCliEffort('max', world.providers.codex, 'gpt-5.5') });
    expect(res.body.roles.editor).toEqual({ providerId: 'api', model: null, effort: null });
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ editor: null })).body.roles).not.toHaveProperty('editor');
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ reviewer: { providerId: 'off' } })).body.code).toBe('PROVIDER_UNAVAILABLE');
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ producer: { providerId: 'api' } })).status).toBe(400);
  });
});

describe('World Builder role capability (real provider checks, no doubles)', () => {
  it('refuses a reviewer that cannot see images tool-free and an editor that cannot run without host tools', async () => {
    const tuiReviewer = await request(app).put(`${BASE}/${ID}/roles`).send({ reviewer: { providerId: 'tui' } });
    expect(tuiReviewer.status).toBe(400);
    expect(tuiReviewer.body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ editor: { providerId: 'opencode' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    // The director reads the person's instruction and answers shots and lights as data, so it runs without host tools.
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ director: { providerId: 'opencode' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    // The animator reads the person's brief and answers beats as data, so it runs without host tools.
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ animator: { providerId: 'opencode' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    // The rigger rigs the model from its views, so it must see them without host tools too.
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ rigger: { providerId: 'tui' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    // The assembler lays the scene out from the environment's images, so it must see them without host tools.
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ assembler: { providerId: 'tui' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    // The modeler writes the script from the images, so it must see them without host tools.
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ modeler: { providerId: 'tui' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    expect((await request(app).put(`${BASE}/${ID}/roles`).send({ reviewer: { providerId: 'codex' } })).status).toBe(200);

    // A per-run override is held to the same rule before anything is composed or recorded.
    const composed = await request(app).post(`${BASE}/${ID}/runs/compose`).send({ kind: 'review', target: lamp, agent: { providerId: 'tui' } });
    expect(composed.body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp, agent: { providerId: 'opencode' } });
    expect(started.body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    expect(project().runs).toEqual([]);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('refuses a model that is known to be text-only for a job that looks at pictures, and lets it do the others', async () => {
    world.providers.api.models = [{ id: 'example-text', capabilities: ['completion'] }, { id: 'example-vision', capabilities: ['completion', 'vision'] }];
    const compose = (body) => request(app).post(`${BASE}/${ID}/runs/compose`).send(body);
    const review = { kind: 'review', target: lamp };
    expect((await compose({ ...review, agent: { providerId: 'api', model: 'example-text' } })).body).toMatchObject({ code: 'PROVIDER_ROLE_UNSUPPORTED',
      error: 'example-text, the model Example API would run, cannot look at pictures, and "Checking" has to. Choose another model for it.' });
    expect((await compose(review)).status).toBe(200);
    // The provider's own model counts the same when none is picked.
    world.providers.api.defaultModel = 'example-text';
    expect((await compose(review)).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    expect((await compose({ kind: 'concept', brief: 'Who works the night desk?' })).status).toBe(200);
    // A model PortOS knows nothing about is allowed.
    world.providers.api.models = [];
    expect((await compose(review)).status).toBe(200);
  });
});

describe('who does a job', () => {
  const design = { kind: 'concept', brief: 'Who works the night desk?' };
  const compose = async (body) => (await request(app).post(`${BASE}/${ID}/runs/compose`).send(body)).body;
  const agentFor = async (body) => (await compose(body)).agent?.providerId;
  const turnOff = (...ids) => { for (const id of ids) world.providers[id].enabled = false; };

  it('refuses a job when the active provider cannot do it and nobody chose an AI, and never moves it to another one', async () => {
    world.active = 'tui';
    const refused = await request(app).post(`${BASE}/${ID}/runs`).send(design);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'PROVIDER_ROLE_UNSUPPORTED',
      error: 'Claude Code TUI, the active provider, cannot do "Ideas": it must run without host tools (an API provider, or a tool-free or read-only CLI).' });
    expect(project().runs).toEqual([]);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    turnOff('tui');
    expect(await compose(design)).toMatchObject({ error: 'No AI is chosen for "Ideas", and no provider is active.' });
  });

  it('uses the world\'s AI for every job it can do and the active provider for the rest, and a job\'s own AI before both', async () => {
    const saved = await request(app).patch(`${BASE}/${ID}`).send({ agent: { providerId: 'pi' } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await agentFor(design)).toBe('pi');
    expect(await agentFor({ kind: 'review', target: lamp })).toBe('api');
    await request(app).put(`${BASE}/${ID}/roles`).send({ concept: { providerId: 'codex' } });
    expect(await agentFor(design)).toBe('codex');
    // A choice is refused when it can no longer do its job, never swapped.
    turnOff('codex', 'pi');
    expect(await compose(design)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', error: 'Codex, the AI chosen for "Ideas", is switched off. Turn it on in AI Providers or choose another one.' });
    await request(app).put(`${BASE}/${ID}/roles`).send({ concept: null });
    expect(await compose(design)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', error: expect.stringContaining('Pi, the AI chosen for every job, is switched off') });
  });
});

describe('World Builder runs', () => {
  it('previews the exact review prompt, then runs it with the reviewer role, images attached and effort passed', async () => {
    await request(app).put(`${BASE}/${ID}/roles`).send({ reviewer: { providerId: 'codex', model: 'gpt-5.5', effort: 'high' } });
    const body = { kind: 'review', target: lamp };
    const preview = await request(app).post(`${BASE}/${ID}/runs/compose`).send(body);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.images.map((i) => i.mediaKey)).toEqual(['front.png', 'side.png', 'n1.png']);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();

    const started = await request(app).post(`${BASE}/${ID}/runs`).send(body);
    expect(started.body.runs.at(-1)).toMatchObject({ kind: 'review', status: 'running', target: lamp, prompt: preview.body.prompt });
    await settled();
    const args = runPromptThroughProvider.mock.calls[0][0];
    // Pinned to the recorded agent, with no host tools: no fallback tier may swap provider or model.
    expect(args).toMatchObject({ prompt: preview.body.prompt, model: 'gpt-5.5', effort: 'high', toolFree: true, allowFallback: false,
      screenshots: ['/example/images/front.png', '/example/images/side.png', '/example/images/n1.png'] });
    expect(lastRun()).toMatchObject({ status: 'complete', verdict: 'needs-work', findings: review.findings, finishedAt: expect.any(String) });
  });

  it('hands the review findings to the editor and queues only the maps it asks for, after its answer parses', async () => {
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await settled();
    const reviewId = lastRun().id;
    world.prompt = async () => ({ text: JSON.stringify({ actions: [
      { action: 'make-map', slot: 'side', type: 'normals', reason: 'Shows the photo' },
      { action: 'make-map', slot: 'back', type: 'depth', reason: 'No back view' },
      { action: 'make-view', slot: 'back', reason: 'No back view' },
      { action: 'make-map', slot: 'sheet', type: 'depth', reason: 'No sheet depth' },
    ] }) });
    const override = { providerId: 'api', model: 'other-model' };
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'improve', target: lamp, parentRunId: reviewId, agent: override });
    await settled();
    const editorPrompt = runPromptThroughProvider.mock.calls[1][0];
    expect(editorPrompt).toMatchObject({ model: 'other-model', toolFree: true, allowFallback: false });
    expect(editorPrompt.screenshots).toEqual([]);
    // Most severe first.
    expect(editorPrompt.prompt.indexOf('[blocker] side normal map')).toBeLessThan(editorPrompt.prompt.indexOf('[minor] front view'));
    expect(world.queued).toEqual([
      { id: 'lamp', mediaKey: 'side.png', kind: 'reference', type: 'normals', mode: 'gemini' },
      { id: 'lamp', view: true, slot: 'back', mode: 'gemini' },
    ]);
    expect(lastRun()).toMatchObject({ kind: 'improve', status: 'complete', parentRunId: reviewId, agent: { providerId: 'api', model: 'other-model', effort: null } });
    // A reference sheet can get maps once one is chosen; this item has none, so that map is skipped.
    expect(lastRun().actions.map((a) => a.outcome)).toEqual(['queued', 'skipped', 'queued', 'skipped']);
    expect(editorPrompt.prompt).toContain('"slot":"front"|"side"|"back"|"sheet"');
  });

  it('records a malformed answer as failed and changes nothing', async () => {
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await settled();
    const reviewId = lastRun().id;
    world.prompt = async () => ({ text: 'Sure, I will make some maps.' });
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'improve', target: lamp, parentRunId: reviewId });
    await settled();
    expect(lastRun()).toMatchObject({ status: 'failed', error: expect.stringContaining('expected format') });
    expect(world.queued).toEqual([]);
  });

  it('stops an answer that takes too long the way Stop does, so its provider is not paused for the others', async () => {
    const clock = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
    let release;
    runPromptThroughProvider.mockImplementationOnce(async () => new Promise((resolve) => { release = resolve; }));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await until(() => expect(runPromptThroughProvider).toHaveBeenCalled());
    // The runner's own timeout pauses the provider, so it comes after this clock.
    const [{ timeout: runnerLimit }] = runPromptThroughProvider.mock.calls[0];
    expect(runnerLimit).toBeGreaterThan(timeout.mock.calls[0][0]);
    clock.abort();
    release({ text: JSON.stringify(review) });
    await settled();
    timeout.mockRestore();
    expect(lastRun()).toMatchObject({ status: 'failed', error: 'Example API took longer than 15 minutes for one answer. A lower effort is faster.' });
  });

  it('waits out a short pause of the AI, can be stopped meanwhile, and lets a long pause refuse the run', async () => {
    const { providerStatusEvents } = await import('../../services/provider/providerStatus.js');
    const pauseFor = (minutes) => { world.paused.api = { available: false, estimatedRecovery: new Date(Date.now() + minutes * 60_000).toISOString() }; };
    const waiting = () => until(() => expect(providerStatusEvents.listenerCount('status:changed')).toBe(1));
    const start = () => request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    pauseFor(15);
    await start();
    await waiting();
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    world.paused = {};
    providerStatusEvents.emit('status:changed', { providerId: 'api' });
    await settled();
    expect(lastRun()).toMatchObject({ status: 'complete' });

    runPromptThroughProvider.mockClear();
    pauseFor(15);
    await start();
    await waiting();
    await request(app).post(`${BASE}/${ID}/runs/${lastRun().id}/cancel`).send({});
    await settled();
    expect(lastRun()).toMatchObject({ status: 'canceled', error: null });
    expect(runPromptThroughProvider).not.toHaveBeenCalled();

    pauseFor(24 * 60);
    world.prompt = async () => { throw new Error('Provider api is unavailable (usage-limit) and fallback is disabled'); };
    await start();
    await settled();
    expect(lastRun()).toMatchObject({ status: 'failed', error: 'api is not available right now (usage limit). Choose another one or try again later.' });
    expect(providerStatusEvents.listenerCount('status:changed')).toBe(0);
  });

  it('cancels a run in flight and closes a run a restart cut off', async () => {
    let release;
    runPromptThroughProvider.mockImplementationOnce(async (args) => {
      await args.beforeExecute({});
      return new Promise((_resolve, reject) => { release = reject; });
    });
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await until(() => expect(runPromptThroughProvider).toHaveBeenCalled());
    const runId = lastRun().id;
    await request(app).post(`${BASE}/${ID}/runs/${runId}/cancel`).send({});
    release(new Error('aborted'));
    await settled();
    expect(lastRun()).toMatchObject({ status: 'canceled', error: null });

    world.rows.get(ID).runs.push({ ...lastRun(), id: 'run-orphan', status: 'running', finishedAt: null });
    expect((await request(app).get(`${BASE}/${ID}`)).body.runs.at(-1)).toMatchObject({ id: 'run-orphan', status: 'failed', error: expect.stringContaining('restarted') });
    await request(app).post(`${BASE}/${ID}/runs/run-orphan/cancel`).send({});
    expect(lastRun()).toMatchObject({ id: 'run-orphan', status: 'canceled' });
  });

  it('follows up any finished run with a new review, with another agent', async () => {
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await settled();
    const first = lastRun().id;
    await request(app).post(`${BASE}/${ID}/runs/${first}/review`).send({ agent: { providerId: 'codex', effort: 'low' } });
    await settled();
    expect(lastRun()).toMatchObject({ kind: 'review', parentRunId: first, status: 'complete', agent: { providerId: 'codex', effort: 'low' } });
  });

  it('refuses a run on an unlinked item, an improve without a finished review, and a concept with no views', async () => {
    const post = (body) => request(app).post(`${BASE}/${ID}/runs`).send(body);
    expect((await post({ kind: 'review', target: { type: 'concept', catalogId: 'other' } })).body.code).toBe('WORLD_CONCEPT_NOT_LINKED');
    expect((await post({ kind: 'improve', target: lamp })).status).toBe(400);
    expect((await post({ kind: 'improve', target: lamp, parentRunId: 'run-missing' })).body.code).toBe('WORLD_REVIEW_REQUIRED');
    world.media.lamp = [];
    expect((await post({ kind: 'review', target: lamp })).body.code).toBe('WORLD_CONCEPT_EMPTY');
    expect(project().runs).toEqual([]);
  });
});

describe('World Builder concept design (#25619)', () => {
  const proposals = { concepts: [
    { type: 'character', name: 'Night porter', description: 'Tall, grey wool coat, brass keys.', dimensions: { heightM: 1.85 } },
    { type: 'object', name: 'Key rack', description: 'Oak board with brass hooks.' },
  ] };

  it('designs subjects from the brief and the saved style copy, records them unsaved, then records the one saved', async () => {
    const row = project();
    world.rows.set(ID, { ...row, description: 'A hotel lobby', style: { universeId: 'u1', moodBoardId: null,
      styleSnapshot: { universe: { id: 'u1', name: 'Paper City', text: 'cut paper, warm lamps' }, moodBoard: null, capturedAt: '2026-01-01T00:00:00.000Z' } } });
    const body = { kind: 'concept', brief: 'Who works the night desk?', agent: { providerId: 'api' } };
    const preview = await request(app).post(`${BASE}/${ID}/runs/compose`).send(body);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.prompt).toMatch(/Brief: Who works the night desk\?/);
    expect(preview.body.prompt).toMatch(/Universe "Paper City": cut paper, warm lamps/);
    expect(preview.body.prompt).toMatch(/Already in this world: Desk lamp \(object\)/);
    expect(preview.body.images).toEqual([]);

    world.prompt = async () => ({ text: JSON.stringify(proposals) });
    const started = await request(app).post(`${BASE}/${ID}/runs`).send(body);
    expect(started.body.runs.at(-1)).toMatchObject({ kind: 'concept', status: 'running', target: null, brief: body.brief, prompt: preview.body.prompt });
    await settled();
    expect(runPromptThroughProvider.mock.calls[0][0]).toMatchObject({ toolFree: true, allowFallback: false, screenshots: [] });
    const run = lastRun();
    expect(run.status).toBe('complete');
    expect(run.proposals[0]).toMatchObject({ name: 'Night porter', catalogId: null, record: {
      type: 'character', name: 'Night porter', payload: { physicalDescription: 'Tall, grey wool coat, brass keys.', dimensions: { heightM: 1.85 } }, universeId: 'u1',
    } });
    expect(run.proposals[1].record.payload).toEqual({ description: 'Oak board with brass hooks.' });
    // The second proposal is saved outside any universe.
    world.rows.set(ID, { ...project(), runs: project().runs.map((r) => (r.id === run.id
      ? { ...r, proposals: r.proposals.map((p, i) => (i === 1 ? { ...p, record: { ...p.record, universeId: undefined } } : p)) } : r)) });

    // Saving creates the record in the world's universe, adds it and binds it, in one call.
    const save = (index) => request(app).post(`${BASE}/${ID}/runs/${run.id}/proposals/${index}/save`).send({});
    expect((await save(5)).status).toBe(404);
    world.failMutate = 1; // the record is created, then linking fails
    expect((await save(0)).status).toBe(500);
    expect(world.created).toHaveLength(1);
    const [made] = world.created;
    expect(made).toMatchObject({ type: 'character', name: 'Night porter', universeId: 'u1', id: expect.stringMatching(/^cat-[a-z]+-[0-9a-f-]{36}$/) });
    expect(made.operationKey).toBe(made.id.slice(-36));
    expect(lastRun().proposals[0].catalogId).toBeNull();
    // The retry resumes the same record instead of making another.
    const saved = await save(0);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(world.created).toHaveLength(1);
    expect(lastRun().proposals.map((p) => p.catalogId)).toEqual([made.id, null]);
    expect(project().concepts.filter((c) => c.catalogId === made.id)).toEqual([{ catalogId: made.id, type: 'character', approved: true, modelBuildId: null }]);
    // Saving again changes nothing.
    expect((await save(0)).status).toBe(200);
    expect(world.created).toHaveLength(1);
    expect(project().concepts.filter((c) => c.catalogId === made.id)).toHaveLength(1);
    // A record without a universe is created directly, with its own fixed id.
    expect((await save(1)).status).toBe(200);
    expect(world.created[1]).toMatchObject({ type: 'object', name: 'Key rack', id: expect.stringMatching(/^cat-/) });
    expect(world.created[1].universeId).toBeUndefined();
    // Merged into another item since: saving once more is still this proposal and adds no second concept.
    world.items.keys = { ...world.items[made.id], id: 'keys', name: 'Night porter, merged' };
    world.merged = { [made.id]: 'keys' };
    expect((await save(0)).status).toBe(200);
    expect(project().concepts.map((c) => c.catalogId)).toEqual(['lamp', made.id, world.created[1].id]);
    expect((await request(app).post(`${BASE}/${ID}/runs/${run.id}/review`).send({})).body.code).toBe('WORLD_RUN_NO_TARGET');
  });

  it('keeps the newest design runs with a proposal still to save when a world passes the runs it keeps', async () => {
    const done = (id, kind, extra) => ({ id, kind, status: 'complete', agent: null, startedAt: null, finishedAt: null, error: null, target: null, ...extra });
    const design = (id, catalogId) => done(id, 'concept', { proposals: [{ type: 'object', name: 'Bell', catalogId: 'lamp' }, { type: 'object', name: 'Key', catalogId }] });
    const unsaved = Array.from({ length: 21 }, (_, i) => design(`unsaved-${i}`, null));
    const others = Array.from({ length: 45 }, (_, i) => done(`review-${i}`, 'review'));
    world.rows.set(ID, { ...project(), runs: [...unsaved, design('saved', 'lamp'), ...others] });
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await settled();
    expect(project().runs.map((r) => r.id)).toEqual([...unsaved.slice(1), ...others.slice(-39)].map((r) => r.id).concat(lastRun().id));
  });

  it('refuses a designer that cannot run without host tools, an empty brief, and an answer that is not a design', async () => {
    expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'concept', brief: 'A lobby', agent: { providerId: 'tui' } })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'concept', brief: ' ' })).status).toBe(400);
    expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'concept', brief: 'A lobby', target: lamp })).status).toBe(400);
    world.prompt = async () => ({ text: JSON.stringify({ concepts: [{ type: 'vehicle', name: 'Car', description: 'Red' }] }) });
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'concept', brief: 'A lobby' });
    await settled();
    expect(lastRun()).toMatchObject({ kind: 'concept', status: 'failed' });
    expect(lastRun().proposals).toBeUndefined();
  });

  it('refuses to rebind a proposal that another save bound to a different item while this one ran', async () => {
    const runId = 'run-race';
    const proposal = { type: 'object', name: 'Bell', description: 'Brass desk bell.', record: { type: 'object', name: 'Bell', payload: { description: 'Brass desk bell.' }, tags: [] }, catalogId: null };
    world.items.other = { id: 'other', type: 'object', name: 'Other bell', payload: {} };
    world.rows.set(ID, { ...project(), runs: [{ id: runId, kind: 'concept', status: 'complete', agent: null, startedAt: null, finishedAt: null, error: null, target: null, proposals: [proposal] }] });
    // While this save creates its record, another save binds the proposal elsewhere.
    const { embedIngredient } = await import('../../services/embeddings.js');
    embedIngredient.mockImplementationOnce(async () => {
      world.rows.set(ID, { ...project(), runs: project().runs.map((r) => ({ ...r, proposals: [{ ...proposal, catalogId: 'other' }] })) });
      return {};
    });
    const res = await request(app).post(`${BASE}/${ID}/runs/${runId}/proposals/0/save`).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('WORLD_PROPOSAL_SAVED');
    expect(lastRun().proposals[0].catalogId).toBe('other');
  });
});

describe('World Builder asset build (#25620)', () => {
  const MODEL_PY = 'import bpy\n\ndef describe(ctx):\n    return {}\n\ndef build(ctx):\n    pass\n';
  // The reviewer passes unless a test queues its verdicts; every other prompt is the modeler's.
  const say = (modeler, reviews = []) => {
    world.prompt = async (args) => {
      if (args.source.endsWith('-review')) return { text: JSON.stringify(reviews.shift() ?? { verdict: 'pass', findings: [] }) };
      return typeof modeler === 'function' ? modeler(args) : modeler;
    };
  };
  const answer = (code, json) => ({ text: `Here it is.\n\n\`\`\`python\n${code}\`\`\`\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` });

  beforeEach(async () => {
    blender.models.clear();
    blender.kept.clear();
    blender.reports = [];
    blender.uploads = [];
    blender.toolReady = true;
    blender.holdStart = null;
    blender.onStart = null;
    blender.hashOf = null;
    blender.renders = true;
    blender.holdBuild = false;
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'world-build-'));
    blender.asset = { absolute: join(dir, 'model.glb') };
    await writeFile(blender.asset.absolute, Buffer.from('glb-bytes'));
    world.rows.get(ID).roles.modeler = { providerId: 'codex', model: 'gpt-5.5', effort: 'high' };
  });
  afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await rm(dirname(blender.asset.absolute), { recursive: true, force: true });
  });

  it('prepares from text, resumes after Stop, estimates size with the reviewer and reuses the published result', async () => {
    const { getJob, mediaJobEvents, cancelJob } = await import('../../services/mediaJobQueue/index.js');
    const { generateCatalogView, generateCatalogSurfaceMap } = await import('../../services/catalog/catalogSurfaceMaps.js');
    const { catalogImagesSettled } = await import('../../services/catalog/catalogImageAttachHook.js');
    const start = () => request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'prepare', target: lamp });
    world.media.lamp = [];
    world.items.lamp.payload = { description: 'A brass desk lamp.' };
    getJob.mockReturnValue(null);
    const first = await start();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await until(() => expect(mediaJobEvents.listenerCount('completed')).toBe(1));
    expect(generateCatalogView).toHaveBeenCalledWith('lamp', { slot: 'front', mode: 'gemini' }, { description: 'A brass desk lamp.' });
    expect((await start()).status).toBe(409);
    const edit = (dimensions) => request(app).patch(`${BASE}/${ID}/concepts/lamp/details`).send({ dimensions });
    expect((await edit({ heightM: 2 })).status).toBe(409);
    await request(app).post(`${BASE}/${ID}/runs/${lastRun().id}/cancel`).send({});
    await settled();
    expect(cancelJob).toHaveBeenCalledWith('job');
    expect(lastRun().status).toBe('canceled');
    expect(mediaJobEvents.listenerCount('completed')).toBe(0);
    world.media.lamp.push({ mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } });
    getJob.mockImplementation((id) => ({ id, status: 'completed', result: { filename: 'output.png' } }));
    catalogImagesSettled.mockImplementation(async () => {
      const { view, slot, type, mediaKey } = world.queued.at(-1);
      world.media.lamp.push(view
        ? { mediaKey: slot + '.png', kind: 'reference', library: { view: { slot } } }
        : { mediaKey: type + mediaKey, kind: 'reference', role: 'map:' + type, library: { derivedFrom: { mediaKey }, map: { check: { ok: true } } } });
    });
    const size = { widthM: 0.2, depthM: 0.3, heightM: 0.4 };
    say(({ source }) => source === 'world-builder-size' ? { text: JSON.stringify(size) } : answer(MODEL_PY, {}));
    blender.reports = [{ publishable: true, findings: [] }];
    const resumed = await request(app).post(`${BASE}/${ID}/runs/build-all`).send({ kind: 'prepare' });
    expect(resumed.body.buildAll).toEqual({ started: 1, skipped: [] });
    await settled();
    expect(lastRun()).toMatchObject({ kind: 'prepare', status: 'complete', publishedBuildId: expect.any(String) });
    expect(lastRun().preparedSteps.map((step) => step.kind)).toEqual(['view', 'view', ...Array(6).fill('map'), 'size']);
    expect(generateCatalogView.mock.calls.map(([, body]) => body.slot)).toEqual(['front', 'side', 'back']);
    expect(generateCatalogSurfaceMap).toHaveBeenCalledTimes(6);
    expect(runPromptThroughProvider.mock.calls[0][0]).toMatchObject({ source: 'world-builder-size', provider: { id: 'api' }, toolFree: true });
    const again = await start();
    expect(again.body.conceptItems[0].item).toMatchObject({ estimated: true, dimensions: size, path: { action: 'show' },
      model: { renders: { 'three-quarter': expect.stringContaining(lastRun().publishedBuildId) } } });
    expect(project().runs).toHaveLength(2);
    expect(blender.uploads).toHaveLength(1);
    const corrected = await edit({ heightM: 0.55 });
    expect(corrected.body.conceptItems[0].item).toMatchObject({ estimated: false, dimensions: { heightM: 0.55 } });
    expect(world.items.lamp.payload.description).toBe('A brass desk lamp.');
  });

  it('names the invalid field and never spends a call for missing input', async () => {
    const bad = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'prepare', target: { type: 'concept' } });
    expect(bad.status).toBe(400);
    expect(bad.body.context.details).toEqual([expect.objectContaining({ path: 'target.catalogId' })]);
    world.media.lamp = [];
    const empty = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'prepare', target: lamp });
    expect(empty.body.code).toBe('WORLD_CONCEPT_EMPTY');
    expect(project().runs).toEqual([]);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });

  it('gives the modeler a mismatched map only when the person chose it, with the verdict and the choice', async () => {
    const verdict = { status: 'mismatch', sourceKey: 'front.png', method: 'normalized-frame-v1' };
    const cropped = { mediaKey: 'cropped.png', kind: 'reference', role: 'map:normals', library: { derivedFrom: { mediaKey: 'front.png' },
      map: { type: 'normals', source: { mode: 'local-normals' }, check: { ok: true }, registration: { ...verdict, reasons: ['Cropped'] }, override: verdict } } };
    world.media.lamp.push(cropped);
    blender.reports = [{ publishable: true, findings: [] }];
    say(() => answer(MODEL_PY));
    const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    expect(started.body.runs.at(-1).images.map((i) => i.mediaKey)).toContain('cropped.png');
    await settled();
    expect(runPromptThroughProvider.mock.calls[0][0].prompt).toMatch(/registration mismatch, used by the person's explicit choice in spite of that verdict\)\. Advisory screen-space normals.* \[cropped\.png\]/);
  });

  it('shows the modeler every view and passing map, fixes a build with errors, then publishes and saves the model on the item', async () => {
    world.media.lamp.push({ mediaKey: 'bad.png', kind: 'reference', role: 'map:depth', library: { derivedFrom: { mediaKey: 'front.png' }, map: { type: 'depth', source: { mode: 'grok' }, check: { ok: false, reasons: ['flat'] } } } },
      { mediaKey: 'cropped.png', kind: 'reference', role: 'map:normals', library: { derivedFrom: { mediaKey: 'front.png' }, map: { type: 'normals', check: { ok: true }, registration: { status: 'mismatch', sourceKey: 'front.png', method: 'normalized-frame-v1', reasons: ['Cropped'] } } } },
      { mediaKey: 'rejected.png', kind: 'reference', role: 'map:mask', library: { derivedFrom: { mediaKey: 'front.png' }, map: { type: 'mask', check: { ok: true } }, review: { status: 'rejected' } } });
    blender.reports = [
      { publishable: false, findings: [{ severity: 'error', code: 'SIZE_MISMATCH', message: 'Height is 2.1 m, declared 0.5 m' }, { severity: 'note', code: 'INFO', message: 'fine' }] },
      { publishable: true, findings: [] },
    ];
    world.items.lamp.payload.description = 'Brass, with a cone shade.';
    project().style.styleSnapshot = { universe: null, moodBoard: { id: 'mb-1', name: 'Offices', text: 'brass and green baize' }, capturedAt: '2026-01-01T00:00:00.000Z' };
    const replies = [answer(MODEL_PY, { mapsUsed: { side: { normals: 'n1.png' } }, notes: 'Used the side normals.' }), answer(MODEL_PY.replace('pass', 'return None'), { notes: 'Fixed the height.' })];
    say(() => replies.shift());

    const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.runs.at(-1).images.map((i) => i.mediaKey)).toEqual(['front.png', 'side.png', 'n1.png']);
    await settled();

    const [first, second] = runPromptThroughProvider.mock.calls.map(([args]) => args);
    expect(first).toMatchObject({ model: 'gpt-5.5', effort: 'high', toolFree: true, allowFallback: false, source: 'world-builder-build' });
    expect(first.screenshots).toEqual(['/example/images/front.png', '/example/images/side.png', '/example/images/n1.png']);
    expect(first.prompt).toContain('Real-world size: height 0.5 m');
    expect(first.prompt).toContain('How it looks: Brass, with a cone shade.');
    expect(first.prompt).toContain('World: Study');
    expect(first.prompt).toContain('Mood board "Offices": brass and green baize');
    expect(first.prompt).toContain('def describe(ctx)');
    expect(second.prompt).toContain('SIZE_MISMATCH: Height is 2.1 m, declared 0.5 m');
    expect(second.prompt).not.toContain('INFO: fine');

    const modelId = [...blender.models.keys()][0];
    const model = blender.models.get(modelId);
    expect(model.files['model.py']).toContain('return None');
    expect(model.publishedBuildId).toBe(model.builds[1].id);
    expect(blender.uploads).toEqual([expect.objectContaining({
      ingredientId: 'lamp', mimeType: 'model/gltf-binary', filename: 'desk-lamp.glb',
      dataBase64: Buffer.from('glb-bytes').toString('base64'), library: { builtFrom: { front: 'front.png', side: 'side.png' } },
    })]);
    const run = lastRun();
    expect(run).toMatchObject({ kind: 'build', status: 'complete', blenderModelId: modelId, publishedBuildId: model.builds[1].id, modelMediaKey: 'models/lamp.glb', notes: 'Fixed the height.' });
    expect(run.attempts.map((a) => a.publishable)).toEqual([false, true]);
    expect(run.attempts[0].findings).toEqual([{ severity: 'error', code: 'SIZE_MISMATCH', message: 'Height is 2.1 m, declared 0.5 m' }]);
    expect(project().concepts[0]).toMatchObject({ blenderModelId: modelId, modelBuildId: run.id });

    // A rebuild continues in the same Blender model.
    blender.reports = [{ publishable: true, findings: [] }];
    say(answer(MODEL_PY, {}));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();
    expect(blender.models.size).toBe(1);
    expect(lastRun()).toMatchObject({ status: 'complete', blenderModelId: modelId });
  });

  it('shows the modeler a reference sheet as several views with its own maps, and records it as a source of the model', async () => {
    world.media.lamp.push(
      { mediaKey: 'sheet.png', kind: 'reference', library: { view: { slot: 'sheet' } } },
      { mediaKey: 'sheet-depth.png', kind: 'reference', role: 'map:depth', library: { derivedFrom: { mediaKey: 'sheet.png', kind: 'reference' }, map: { type: 'depth', source: { mode: 'local-depth' }, check: { ok: true, reasons: [] } } } },
    );
    blender.reports = [{ publishable: true, findings: [] }];
    say(answer(MODEL_PY, { mapsUsed: { sheet: { depth: 'sheet-depth.png' } }, notes: 'Used the sheet depth.' }));
    const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.runs.at(-1).images.map((i) => i.mediaKey)).toEqual(['front.png', 'side.png', 'n1.png', 'sheet.png', 'sheet-depth.png']);
    await settled();
    const [modeler] = runPromptThroughProvider.mock.calls.map(([args]) => args);
    expect(modeler.prompt).toContain('Views with an image: front view, side view, reference sheet.');
    expect(modeler.prompt).toContain('The reference sheet shows the subject from several angles in separate panels of one image');
    expect(modeler.prompt).toContain('reference sheet depth map candidate 1 (local-depth; format check passed; registration unchecked) [sheet-depth.png]');
    expect(blender.uploads[0].library).toEqual({ builtFrom: { front: 'front.png', side: 'side.png', sheet: 'sheet.png' } });
    expect(lastRun()).toMatchObject({ status: 'complete', notes: 'Used the sheet depth.' });
  });

  it('fails after the last attempt still has errors, and when the answer has no model script', async () => {
    blender.reports = [1, 2, 3].map(() => ({ publishable: false, findings: [{ severity: 'error', code: 'NO_PARTS', message: 'No parts' }] }));
    say(answer(MODEL_PY, {}));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();
    expect(lastRun()).toMatchObject({ status: 'failed', error: expect.stringContaining('after 3 attempts') });
    expect(lastRun().attempts).toHaveLength(3);
    expect(blender.uploads).toEqual([]);
    // The workspace stays on the concept with its last script, for the next build or a hand edit.
    const [modelId] = [...blender.models.keys()];
    expect(project().concepts[0].blenderModelId).toBe(modelId);
    expect(blender.models.get(modelId).files['model.py']).toBe(MODEL_PY);
    expect(lastRun().error).toContain('Open it in the Blender model editor');

    say({ text: 'I cannot build that.' });
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();
    expect(lastRun()).toMatchObject({ status: 'failed', error: expect.stringContaining('model.py') });
  });

  it('records the views the modeler was given, so a view replaced during the build leaves the model out of date', async () => {
    blender.reports = [{ publishable: true, findings: [] }];
    say(answer(MODEL_PY, {}));
    blender.onStart = () => { world.media.lamp[0] = { mediaKey: 'front-new.png', kind: 'reference', library: { view: { slot: 'front' } } }; };
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();
    const { getBlenderModelBuildFile } = await import('../../services/blenderModels/models.js');
    const modelId = [...blender.models.keys()][0];
    // The GLB of the build that ran, not whatever the published pointer names by then.
    expect(getBlenderModelBuildFile).toHaveBeenCalledWith(modelId, blender.models.get(modelId).builds[0].id, 'model.glb');
    expect(blender.uploads[0].library).toEqual({ builtFrom: { front: 'front.png', side: 'side.png' } });
    const { isModelStale, viewImages } = await import('../../lib/catalog/catalogSurfaceMaps.js');
    expect(isModelStale({ library: blender.uploads[0].library }, viewImages(world.media.lamp))).toBe(true);
  });

  it('honors Stop while the Blender build is still starting: the build is canceled and nothing is published', async () => {
    let releaseStart;
    blender.holdStart = new Promise((resolve) => { releaseStart = resolve; });
    blender.reports = [{ publishable: true, findings: [] }];
    say(answer(MODEL_PY, {}));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    const { startBlenderModelBuild, cancelBlenderModelBuild } = await import('../../services/blenderModels/build.js');
    await until(() => expect(startBlenderModelBuild).toHaveBeenCalled());
    await request(app).post(`${BASE}/${ID}/runs/${lastRun().id}/cancel`).send({});
    releaseStart();
    await settled();
    const modelId = [...blender.models.keys()][0];
    expect(cancelBlenderModelBuild).toHaveBeenCalledWith(modelId, blender.models.get(modelId).builds[0].id);
    expect(blender.models.get(modelId).publishedBuildId).toBeNull();
    expect(blender.uploads).toEqual([]);
    expect(lastRun()).toMatchObject({ status: 'canceled' });
  });

  it('refuses to change a concept\'s model while its build is admitted, so the build cannot replace the choice', async () => {
    let releaseStart;
    blender.holdStart = new Promise((resolve) => { releaseStart = resolve; });
    blender.models.set('bmodel-other', { id: 'bmodel-other', name: 'Other lamp', builds: [], files: {}, publishedBuildId: 'build-1' });
    blender.reports = [{ publishable: true, findings: [] }];
    say(answer(MODEL_PY, {}));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    const { startBlenderModelBuild } = await import('../../services/blenderModels/build.js');
    await until(() => expect(startBlenderModelBuild).toHaveBeenCalled());
    const refused = await request(app).put(`${BASE}/${ID}/concepts/lamp/model`).send({ blenderModelId: 'bmodel-other' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('WORLD_BUILD_RUNNING');
    expect(blender.uploads).toEqual([]);
    releaseStart();
    await settled();
    expect(project().concepts.find((c) => c.catalogId === 'lamp').blenderModelId).toBe(lastRun().blenderModelId);
  });

  it('has the reviewer compare renders of a clean build with the views, rebuilds on major findings, and publishes the one that passes', async () => {
    world.rows.get(ID).roles.reviewer = { providerId: 'codex', model: 'gpt-5.5', effort: 'low' };
    blender.reports = [{ publishable: true, findings: [] }, { publishable: true, findings: [] }];
    const major = { verdict: 'needs-work', findings: [
      { severity: 'major', target: 'shade', summary: 'The shade is a cylinder; the views show a cone.', suggestedFix: 'Taper it.' },
      { severity: 'minor', target: 'base', summary: 'Slightly dark.', suggestedFix: '' },
    ] };
    say(answer(MODEL_PY, {}), [major, { verdict: 'pass', findings: [] }]);
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();

    const calls = runPromptThroughProvider.mock.calls.map(([args]) => args);
    expect(calls.map((c) => c.source)).toEqual(['world-builder-build', 'world-builder-build-review', 'world-builder-build', 'world-builder-build-review']);
    // Writing a detailed model takes far longer than reviewing one.
    expect(calls.map((c) => c.timeout / 60_000)).toEqual([45, 15, 45, 15]);
    const model = blender.models.get([...blender.models.keys()][0]);
    const [first, second] = model.builds;
    expect(calls[1]).toMatchObject({ model: 'gpt-5.5', effort: 'low', toolFree: true, allowFallback: false });
    expect(calls[1].screenshots).toEqual(['/example/images/front.png', '/example/images/side.png',
      ...['front', 'right', 'back', 'left', 'three-quarter'].map((view) => `/example/renders/${first.id}/${view}-textured.png`)]);
    expect(calls[1].prompt).toContain('7. render of the model from the three-quarter');
    expect(calls[1].prompt).not.toContain('This model moves.');
    expect(calls[2].prompt).toContain('[major] shade: The shade is a cylinder');
    // The next round shows the modeler what it built, after the pictures it built from.
    expect(calls[2].screenshots).toEqual([...calls[0].screenshots, ...calls[1].screenshots.slice(2)]);
    expect(calls[2].prompt).toContain('8. render of the model from the three-quarter');
    expect(model.publishedBuildId).toBe(second.id);
    expect(lastRun()).toMatchObject({ status: 'complete', publishedBuildId: second.id, reviewer: { providerId: 'codex' } });
    expect(lastRun().attempts.map((a) => a.review.verdict)).toEqual(['needs-work', 'pass']);
  });

  it('publishes the last clean build when the review rounds run out, and skips the review when nothing rendered', async () => {
    blender.reports = [1, 2, 3].map(() => ({ publishable: true, findings: [] }));
    const blocker = { verdict: 'needs-work', findings: [{ severity: 'blocker', target: 'whole', summary: 'Not a lamp.', suggestedFix: '' }] };
    say(answer(MODEL_PY, {}), [blocker, blocker, blocker]);
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();
    const model = blender.models.get([...blender.models.keys()][0]);
    expect(model.builds).toHaveLength(3);
    expect(model.publishedBuildId).toBe(model.builds[2].id);
    expect(lastRun()).toMatchObject({ status: 'complete' });
    expect(lastRun().attempts.at(-1).review.findings[0].summary).toBe('Not a lamp.');

    blender.renders = false;
    blender.reports = [{ publishable: true, findings: [] }];
    vi.clearAllMocks();
    say(answer(MODEL_PY, {}));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    await settled();
    expect(runPromptThroughProvider.mock.calls.map(([args]) => args.source)).toEqual(['world-builder-build']);
    expect(lastRun()).toMatchObject({ status: 'complete' });
    expect(lastRun().attempts[0].review.note).toContain('not reviewed');
  });

  describe('admission under overlapping requests', () => {
    const addConcepts = (keys) => {
      for (const key of keys) {
        world.items[key] = { id: key, name: key, type: 'object', payload: {} };
        world.media[key] = [{ mediaKey: `${key}-front.png`, kind: 'reference', library: { view: { slot: 'front' } } }];
        world.rows.get(ID).concepts.push({ catalogId: key, type: 'object', approved: true, modelBuildId: null });
      }
    };
    const target = (catalogId) => ({ kind: 'build', target: { type: 'concept', catalogId } });
    const runningBuilds = () => [...blender.models.values()].flatMap((m) => m.builds).filter((b) => b.status === 'running');
    // Hold every project write from now on (the runs being recorded) until released.
    const holdRecording = () => {
      const held = [];
      world.holdMutate = { wait: () => new Promise((resolve) => held.push(resolve)) };
      return { held, releaseAll: () => { world.holdMutate = null; for (const resolve of held.splice(0)) resolve(); } };
    };

    it('admits at most two of three simultaneous builds and refuses a second build of the same concept', async () => {
      addConcepts(['chair', 'desk']);
      blender.holdBuild = true;
      blender.reports = [1, 2, 3].map(() => ({ publishable: true, findings: [] }));
      say(answer(MODEL_PY, {}));
      const gate = holdRecording();
      const post = (id) => request(app).post(`${BASE}/${ID}/runs`).send(target(id)).then((res) => res);
      const posts = [];
      // Each request is held before the next is sent, so they overlap in a known order.
      for (const id of ['lamp', 'chair', 'desk']) {
        posts.push(post(id));
        await until(() => expect(gate.held).toHaveLength(posts.length));
      }
      posts.push(post('lamp'));
      gate.releaseAll();
      const results = await Promise.all(posts);
      expect(results.map((r) => r.body.code ?? r.status)).toEqual([200, 200, 200, 'WORLD_BUILD_RUNNING']);
      const statuses = Object.fromEntries(project().runs.map((r) => [r.target.catalogId, r.status]));
      expect(statuses).toEqual({ lamp: 'running', chair: 'running', desk: 'queued' });
      await until(() => expect(runningBuilds()).toHaveLength(2));
      for (let i = 0; i < 3; i += 1) {
        await until(() => expect(runningBuilds().length).toBeGreaterThan(0));
        expect(runningBuilds().length).toBeLessThanOrEqual(2);
        runningBuilds()[0].finish();
      }
      await settled();
      expect(project().runs.map((r) => r.status)).toEqual(['complete', 'complete', 'complete']);
    });

    it('stops a deleted world\'s builds, drops its queued ones, and starts another world\'s that waited behind them', async () => {
      addConcepts(['chair', 'desk']);
      world.items.mug = { id: 'mug', name: 'mug', type: 'object', payload: {} };
      world.media.mug = [{ mediaKey: 'mug-front.png', kind: 'reference', library: { view: { slot: 'front' } } }];
      world.rows.set('world-2', { ...structuredClone(project()), id: 'world-2', concepts: [{ catalogId: 'mug', type: 'object', approved: true, modelBuildId: null }] });
      blender.holdBuild = true;
      blender.reports = [1, 2, 3].map(() => ({ publishable: true, findings: [] }));
      say(answer(MODEL_PY, {}));
      for (const id of ['lamp', 'chair', 'desk']) await request(app).post(`${BASE}/${ID}/runs`).send(target(id));
      await request(app).post(`${BASE}/world-2/runs`).send(target('mug'));
      await until(() => expect(runningBuilds()).toHaveLength(2));
      const held = runningBuilds();
      runPromptThroughProvider.mockClear();

      expect((await request(app).delete(`${BASE}/${ID}`)).status).toBe(200);
      await until(() => expect(runningBuilds().map((b) => held.includes(b))).toEqual([false]));
      expect(held.map((b) => b.status)).toEqual(['canceled', 'canceled']);
      runningBuilds()[0].finish();
      await settled();
      expect(world.rows.get('world-2').runs.map((r) => [r.target.catalogId, r.status])).toEqual([['mug', 'complete']]);
      expect(runPromptThroughProvider.mock.calls.map(([args]) => args.source)).toEqual(['world-builder-build', 'world-builder-build-review']);
      expect(blender.models.size).toBe(3);
    });

    it('starts a build queued while the running ones finished during its recording', async () => {
      addConcepts(['chair', 'desk']);
      blender.holdBuild = true;
      blender.reports = [1, 2, 3].map(() => ({ publishable: true, findings: [] }));
      say(answer(MODEL_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send(target('lamp'));
      await request(app).post(`${BASE}/${ID}/runs`).send(target('chair'));
      await until(() => expect(runningBuilds()).toHaveLength(2));
      const gate = holdRecording();
      const third = request(app).post(`${BASE}/${ID}/runs`).send(target('desk')).then((res) => res);
      await until(() => expect(gate.held).toHaveLength(1));
      // Both running builds end while the third is still being recorded as queued.
      world.holdMutate = null;
      for (const build of runningBuilds()) build.finish();
      await until(() => expect(project().runs.filter((r) => r.status === 'complete')).toHaveLength(2));
      gate.releaseAll();
      expect((await third).status).toBe(200);
      await until(() => expect(runningBuilds()).toHaveLength(1));
      runningBuilds()[0].finish();
      await settled();
      expect(project().runs.find((r) => r.target.catalogId === 'desk')).toMatchObject({ status: 'complete' });
    });
  });

  it('refuses a build whose reviewer cannot look at images', async () => {
    world.rows.get(ID).roles.reviewer = { providerId: 'tui', model: null, effort: null };
    expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp })).body.code).toBe('PROVIDER_ROLE_UNSUPPORTED');
    expect(project().runs).toEqual([]);
  });

  it('builds an item with the AI chosen for the world, also one left out of Build all', async () => {
    world.active = 'tui';
    Object.assign(world.rows.get(ID), { roles: {}, agent: { providerId: 'claude', model: null, effort: null }, concepts: [{ ...project().concepts[0], approved: false }] });
    blender.reports = [{ publishable: true, findings: [] }];
    say(answer(MODEL_PY, {}));
    const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    await settled();
    expect(lastRun()).toMatchObject({ status: 'complete', agent: { providerId: 'claude' }, reviewer: { providerId: 'claude' } });
  });

  it('builds all concepts that have no up-to-date model and are not left out, two at a time, and the rest wait queued', async () => {
    const views = (key) => [
      { mediaKey: `${key}-front.png`, kind: 'reference', library: { view: { slot: 'front' } } },
      { mediaKey: `${key}-side.png`, kind: 'reference', library: { view: { slot: 'side' } } },
    ];
    for (const key of ['chair', 'desk', 'shelf', 'rug']) {
      world.items[key] = { id: key, name: key, type: 'object', payload: {} };
      world.media[key] = views(key);
      world.rows.get(ID).concepts.push({ catalogId: key, type: 'object', approved: key !== 'rug', modelBuildId: null });
    }
    // Nobody has made pictures of the stool yet.
    world.items.stool = { id: 'stool', name: 'stool', type: 'object', payload: {} };
    world.rows.get(ID).concepts.push({ catalogId: 'stool', type: 'object', approved: true, modelBuildId: null });
    // The shelf already has a model built from its current views.
    world.media.shelf.push({ mediaKey: 'models/shelf.glb', kind: 'model', library: { builtFrom: { front: 'shelf-front.png', side: 'shelf-side.png' } } });
    blender.holdBuild = true;
    blender.reports = [1, 2, 3].map(() => ({ publishable: true, findings: [] }));
    say(answer(MODEL_PY, {}));

    const res = await request(app).post(`${BASE}/${ID}/runs/build-all`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.buildAll).toEqual({ started: 3, skipped: [
      { catalogId: 'shelf', name: 'shelf', reason: 'has an up-to-date model' },
      { catalogId: 'rug', name: 'rug', reason: 'left out of Build all' },
      { catalogId: 'stool', name: 'stool', reason: expect.stringContaining('has no view images yet') },
    ] });
    const byTarget = () => Object.fromEntries(project().runs.map((r) => [r.target.catalogId, r.status]));
    expect(byTarget()).toEqual({ lamp: 'running', chair: 'running', desk: 'queued' });
    expect(project().runs.find((r) => r.target.catalogId === 'desk').startedAt).toBeNull();

    // Build all again: what is running or queued is skipped, not doubled.
    const again = await request(app).post(`${BASE}/${ID}/runs/build-all`).send({});
    expect(again.body.buildAll.started).toBe(0);
    expect(again.body.buildAll.skipped.map((s) => s.reason).slice(0, 4)).toEqual(['already building', 'already building', 'already building', 'has an up-to-date model']);

    // A queued build can be stopped before it starts.
    const desk = project().runs.find((r) => r.target.catalogId === 'desk');
    await request(app).post(`${BASE}/${ID}/runs/${desk.id}/cancel`).send({});
    expect(byTarget().desk).toBe('canceled');
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: { type: 'concept', catalogId: 'desk' } });
    expect(byTarget().desk).toBe('queued');

    // When a running build ends, the queued one starts.
    const finishOne = async () => {
      await until(() => expect([...blender.models.values()].flatMap((m) => m.builds).some((b) => b.status === 'running')).toBe(true));
      [...blender.models.values()].flatMap((m) => m.builds).find((b) => b.status === 'running').finish();
    };
    await finishOne();
    await until(() => expect(byTarget().desk).toBe('running'));
    await finishOne();
    await finishOne();
    await settled();
    expect(byTarget()).toEqual({ lamp: 'complete', chair: 'complete', desk: 'complete' });
  });

  it('builds every concept of a world with more of them than the runs it keeps, then goes back to the limit', async () => {
    const ids = Array.from({ length: 44 }, (_, i) => `prop-${i}`);
    for (const id of ids) {
      world.items[id] = { id, name: id, type: 'object', payload: {} };
      world.media[id] = [{ mediaKey: `${id}-front.png`, kind: 'reference', library: { view: { slot: 'front' } } }];
      world.rows.get(ID).concepts.push({ catalogId: id, type: 'object', approved: true, modelBuildId: null });
    }
    const building = () => [...blender.models.values()].flatMap((m) => m.builds).filter((b) => b.status === 'running');
    blender.holdBuild = true;
    blender.reports = [...ids, 'lamp'].map(() => ({ publishable: true, findings: [] }));
    say(answer(MODEL_PY, {}));
    const res = await request(app).post(`${BASE}/${ID}/runs/build-all`).send({});
    expect(res.body.buildAll).toEqual({ started: 45, skipped: [] });
    expect(project().runs).toHaveLength(45);
    blender.holdBuild = false;
    await until(() => expect(building()).toHaveLength(2));
    for (const build of building()) build.finish();
    await until(() => expect(__testing.controllers.size).toBe(0));
    expect(project().runs.map((r) => r.status)).toEqual(Array(45).fill('complete'));
    expect(project().concepts.every((c) => c.blenderModelId)).toBe(true);

    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'review', target: lamp });
    await settled();
    expect(project().runs).toHaveLength(40);
    expect(lastRun().kind).toBe('review');
  });

  it('refuses a build without Trusted local Blender or while the same concept is building', async () => {
    blender.toolReady = false;
    expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp })).body.code).toBe('BLENDER_NOT_TRUSTED_LOCAL');
    blender.toolReady = true;
    let release;
    runPromptThroughProvider.mockImplementationOnce(() => new Promise((_resolve, reject) => { release = reject; }));
    await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp });
    expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: lamp })).body.code).toBe('WORLD_BUILD_RUNNING');
    await until(() => expect(release).toBeTypeOf('function'));
    release(new Error('stopped'));
    await settled();
    expect(project().runs.filter((r) => r.kind === 'build')).toHaveLength(1);
  });

  describe('rig run (#25622)', () => {
    const KIM_MODEL = 'bmodel-00000009-0000-4000-8000-000000000000';
    const SIZE = { x: 0.5, y: 0.3, z: 1.7 };
    const RIGGED_PY = MODEL_PY.replace('pass', 'pass\n\ndef pose(ctx, action, t):\n    return {}');
    const rigReport = ({ actions = ['walk', 'sit', 'reach', 'carry'], parts = ['torso', 'hand_left', 'hand_right'], size = SIZE } = {}) => ({
      publishable: true, findings: [],
      describe: { sizeMeters: size, parts: parts.map((id) => ({ id })) },
      checks: { motion: { controls: [{ id: 'elbow_r' }, { id: 'knee_l' }], actions: actions.map((id) => ({ id, error: null })) } },
    });
    const kim = { type: 'concept', catalogId: 'kim' };

    beforeEach(() => {
      blender.srcHash = 'src-1';
      // The source hash follows Kim's model.py: the published one hashes as its build recorded.
      blender.hashOf = () => (blender.models.get(KIM_MODEL)?.files['model.py'] === MODEL_PY ? 'src-1' : 'src-edited');
      world.items.kim = { id: 'kim', name: 'Kim', type: 'character', payload: { dimensions: { heightM: 1.7 } } };
      world.media.kim = [
        { mediaKey: 'kim-front.png', kind: 'reference', library: { view: { slot: 'front' } } },
        { mediaKey: 'kim-depth.png', kind: 'reference', role: 'map:depth', library: { derivedFrom: { mediaKey: 'kim-front.png' }, map: { type: 'depth', source: { mode: 'codex' }, check: { ok: true, reasons: [] } } } },
        // A newer, unrelated model attached to the item, built from today's view.
        { mediaKey: 'models/kim-other.glb', kind: 'model', library: { builtFrom: { front: 'kim-front.png' } } },
        // The published model, built from a front view since replaced: the rig stays as out of date as it.
        { mediaKey: 'models/kim.glb', kind: 'model', library: { builtFrom: { front: 'kim-front-old.png' } } },
      ];
      blender.models.set(KIM_MODEL, {
        id: KIM_MODEL, name: 'Kim', files: { 'model.py': MODEL_PY }, publishedBuildId: 'build-20261201T000000Z-00000000',
        builds: [{ id: 'build-20261201T000000Z-00000000', status: 'complete', publishable: true, srcHash: 'src-1', report: rigReport({ actions: [] }) }],
      });
      world.rows.get(ID).concepts.push({ catalogId: 'kim', type: 'character', approved: true, modelBuildId: 'run-old', blenderModelId: KIM_MODEL });
      world.rows.get(ID).runs.push({ id: 'run-old', kind: 'build', status: 'complete', agent: null, startedAt: null, finishedAt: null, error: null,
        target: kim, blenderModelId: KIM_MODEL, publishedBuildId: 'build-20261201T000000Z-00000000', modelMediaKey: 'models/kim.glb' });
      world.rows.get(ID).roles.rigger = { providerId: 'codex', model: 'gpt-5.5', effort: 'medium' };
    });

    it('rigs the published model, sends back a rig missing a cast action, then publishes the one with every action and hand', async () => {
      blender.reports = [rigReport({ actions: ['walk', 'sit'] }), rigReport()];
      const replies = [answer(RIGGED_PY, { notes: 'Hinges at the joints.' }), answer(RIGGED_PY, { notes: 'Added reach and carry.' })];
      say((args) => replies.shift() ?? args);

      const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      // The rigger sees the view and the model as it is, not the maps the shape was built from.
      expect(started.body.runs.at(-1).images.map((i) => i.label)).toEqual(['front view', ...['front', 'right', 'back', 'left', 'three-quarter'].map((view) => `the model now from the ${view}`)]);
      await settled();

      const calls = runPromptThroughProvider.mock.calls.map(([args]) => args);
      expect(calls.map((c) => c.source)).toEqual(['world-builder-rig', 'world-builder-rig', 'world-builder-rig-review']);
      expect(calls.map((c) => c.timeout / 60_000)).toEqual([45, 45, 15]);
      expect(calls[0]).toMatchObject({ model: 'gpt-5.5', effort: 'medium', toolFree: true, allowFallback: false });
      expect(calls[0].prompt).toContain('hand_left and hand_right');
      expect(calls[0].prompt).toMatch(/the action walk \(that exact id\)[\s\S]*hand_left and hand_right[\s\S]*- sit: [\s\S]*- reach: [\s\S]*- carry: /);
      expect(calls[0].prompt).toContain(MODEL_PY.trim());
      expect(calls[1].prompt).toContain('rig-actions-missing: A cast member with hands needs walk, sit, reach, carry; missing or not evaluated: reach, carry.');

      const model = blender.models.get(KIM_MODEL);
      // Every other render shows the model standing still, so the reviewer gets one with its actions.
      expect(calls[2].screenshots.at(-1)).toBe(`/example/renders/${model.builds[2].id}/sheet-actions.jpg`);
      expect(calls[2].prompt).toContain('render of the model in motion, one row for each action, from the top: walk, sit, reach, carry.');
      expect(calls[2].prompt).toContain('Judge its actions from the render in motion alone.');
      const { conceptItems } = (await request(app).get(`${BASE}/${ID}`)).body;
      expect(conceptItems.find((c) => c.catalogId === 'kim').item.model.movement).toEqual({
        picture: `/api/blender-models/${KIM_MODEL}/builds/${model.builds[2].id}/review/sheet-actions.jpg?v=today`, actions: ['walk', 'sit', 'reach', 'carry'],
      });
      expect(lastRun().error ?? null).toBeNull();
      expect(model.publishedBuildId).toBe(model.builds[2].id);
      expect(model.files['model.py']).toBe(RIGGED_PY);
      expect(blender.uploads).toEqual([expect.objectContaining({
        ingredientId: 'kim',
        library: { builtFrom: { front: 'kim-front-old.png' }, motion: { controls: ['elbow_r', 'knee_l'], actions: ['walk', 'sit', 'reach', 'carry'] } },
      })]);
      const run = lastRun();
      expect(run).toMatchObject({ kind: 'rig', status: 'complete', blenderModelId: KIM_MODEL, notes: 'Added reach and carry.', rigActions: ['walk', 'sit', 'reach', 'carry'] });
      expect(run.attempts.map((a) => a.publishable)).toEqual([false, true]);
      expect(project().concepts.find((c) => c.catalogId === 'kim')).toMatchObject({ blenderModelId: KIM_MODEL, rigRunId: run.id, rigActions: ['walk', 'sit', 'reach', 'carry'] });
      expect(showModelInScene.mock.calls).toEqual([[ID, 'kim', KIM_MODEL]]);

      // A rebuild from the views replaces the rig, so the concept is no longer rigged.
      blender.reports = [{ publishable: true, findings: [] }];
      say(answer(MODEL_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: kim });
      await settled();
      expect(project().concepts.find((c) => c.catalogId === 'kim')).toMatchObject({ rigRunId: null, rigActions: null });
    });

    it('keeps the last good model and its source when no rig builds cleanly, so Rig runs again', async () => {
      blender.reports = [
        rigReport({ size: { ...SIZE, z: 1.9 } }),
        rigReport({ parts: ['torso', 'hand_right'] }),
        { publishable: false, findings: [{ severity: 'error', code: 'sweep-overlap', message: 'forearm_r and torso pass through each other' }] },
      ];
      const scripts = [1, 2, 3].map((n) => answer(RIGGED_PY.replace('return {}', `return {"try": ${n}}`), {}));
      say(() => scripts.shift());
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      await settled();
      expect(lastRun()).toMatchObject({ status: 'failed', error: expect.stringContaining('The rig still had build errors after 3 attempts') });
      expect(lastRun().attempts.map((a) => a.findings.map((f) => f.code))).toEqual([['rig-size-changed'], ['rig-hands-missing'], ['sweep-overlap']]);
      expect(blender.models.get(KIM_MODEL).publishedBuildId).toBe('build-20261201T000000Z-00000000');
      expect(blender.uploads).toEqual([]);
      // The failed rig's last script is taken back out, so the workspace is the published source again.
      expect(blender.models.get(KIM_MODEL).files['model.py']).toBe(MODEL_PY);
      blender.reports = [rigReport()];
      say(answer(RIGGED_PY, {}));
      const again = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      await settled();
      expect(lastRun()).toMatchObject({ status: 'complete' });
    });

    it('keeps the published model\'s source when a rebuild fails or is stopped, so the model can still be rigged', async () => {
      const source = () => blender.models.get(KIM_MODEL).files['model.py'];
      const start = (kind) => request(app).post(`${BASE}/${ID}/runs`).send({ kind, target: kim });
      say(answer(MODEL_PY.replace('pass', 'return None'), {}));
      blender.reports = [1, 2, 3].map(() => ({ publishable: false, findings: [{ severity: 'error', code: 'NO_PARTS', message: 'No parts' }] }));
      await start('build');
      await settled();
      expect(lastRun()).toMatchObject({ status: 'failed', error: expect.stringContaining('The published model and its source were kept') });
      expect(source()).toBe(MODEL_PY);

      // An edit made while the modeler was answering is what a failed rebuild goes back to.
      blender.reports = [{ publishable: false, findings: [] }];
      const replies = [answer(MODEL_PY.replace('pass', 'return None'), {}), { text: 'I cannot fix that.' }];
      say(() => {
        if (replies.length === 2) blender.models.get(KIM_MODEL).files['model.py'] = 'edited by hand';
        return replies.shift();
      });
      await start('build');
      await settled();
      expect(lastRun()).toMatchObject({ status: 'failed' });
      expect(source()).toBe('edited by hand');
      blender.models.get(KIM_MODEL).files['model.py'] = MODEL_PY;
      say(answer(MODEL_PY.replace('pass', 'return None'), {}));

      blender.holdBuild = true;
      blender.reports = [{ publishable: true, findings: [] }];
      await start('build');
      await until(() => expect(blender.models.get(KIM_MODEL).builds.at(-1).status).toBe('running'));
      expect(source()).not.toBe(MODEL_PY);
      // What a restart now would put back.
      expect(blender.kept.get(KIM_MODEL)).toEqual({ original: MODEL_PY, written: source(), publishedBuildId: blender.models.get(KIM_MODEL).publishedBuildId });
      await request(app).post(`${BASE}/${ID}/runs/${lastRun().id}/cancel`).send({});
      await settled();
      expect(lastRun()).toMatchObject({ status: 'canceled' });
      expect(source()).toBe(MODEL_PY);
      expect(blender.kept.size).toBe(0);

      blender.holdBuild = false;
      blender.reports = [rigReport()];
      say(answer(RIGGED_PY, {}));
      expect((await start('rig')).status).toBe(200);
      await settled();
      expect(lastRun()).toMatchObject({ kind: 'rig', status: 'complete' });
      expect(source()).toBe(RIGGED_PY);
      expect(blender.kept.size).toBe(0);
    });

    it('drops the rig label and says why when a rebuild is published but cannot be saved on the item', async () => {
      const { uploadIngredientMediaFile } = await import('../../services/catalog/catalogMedia.js');
      uploadIngredientMediaFile.mockRejectedValueOnce(new Error('No space left.'));
      Object.assign(world.rows.get(ID).concepts.find((c) => c.catalogId === 'kim'), { rigRunId: 'run-rig', rigActions: ['walk'] });
      blender.reports = [{ publishable: true, findings: [] }];
      say(answer(MODEL_PY.replace('pass', 'return None'), {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: kim });
      await settled();
      const run = lastRun();
      expect(run).toMatchObject({ status: 'failed', modelMediaKey: null, publishedBuildId: blender.models.get(KIM_MODEL).publishedBuildId,
        error: 'The model was built and published, but its file could not be saved on the item. Check the model page. No space left.' });
      expect(blender.models.get(KIM_MODEL).builds.at(-1).id).toBe(run.publishedBuildId);
      expect(project().concepts.find((c) => c.catalogId === 'kim')).toMatchObject({ blenderModelId: KIM_MODEL, modelBuildId: run.id, rigRunId: null, rigActions: null });
      const calls = runPromptThroughProvider.mock.calls.length;
      expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'prepare', target: kim })).status).toBe(200);
      await settled();
      expect(lastRun()).toMatchObject({ status: 'complete', modelMediaKey: 'models/lamp.glb' });
      expect(runPromptThroughProvider).toHaveBeenCalledTimes(calls);
    });

    it('never writes a model made elsewhere: a rig or build of a shared model works in the concept\'s own model', async () => {
      const kimConcept = () => project().concepts.find((c) => c.catalogId === 'kim');
      Object.assign(world.rows.get(ID).concepts.find((c) => c.catalogId === 'kim'), { modelShared: true, modelBuildId: null });
      const shared = structuredClone(blender.models.get(KIM_MODEL));

      // A rig that fails leaves the concept on the shared model, and keeps its own for the next try.
      blender.reports = [1, 2, 3].map(() => ({ publishable: false, findings: [{ severity: 'error', code: 'sweep-overlap', message: 'overlap' }] }));
      say(answer(RIGGED_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      await settled();
      expect(lastRun()).toMatchObject({ status: 'failed' });
      const own = kimConcept().ownModelId;
      expect(own).toBeTruthy();
      expect(own).not.toBe(KIM_MODEL);
      expect(kimConcept()).toMatchObject({ blenderModelId: KIM_MODEL, modelShared: true });
      expect(blender.models.get(KIM_MODEL)).toEqual(shared);

      // The next rig starts its own model again from the shared model's published source, and takes it over when it publishes.
      blender.reports = [rigReport()];
      say(answer(RIGGED_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      await settled();
      expect(lastRun()).toMatchObject({ status: 'complete', blenderModelId: own });
      expect(blender.models.get(own).files['model.py']).toBe(RIGGED_PY);
      expect(blender.models.get(own).publishedBuildId).toBeTruthy();
      expect(kimConcept()).toMatchObject({ blenderModelId: own, modelShared: false, ownModelId: null, rigRunId: lastRun().id });
      expect(blender.models.get(KIM_MODEL)).toEqual(shared);
    });

    it('refuses a rig whose concept was given another model while the rig was being prepared', async () => {
      const { readBlenderModelFile } = await import('../../services/blenderModels/models.js');
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      let reading;
      const read = new Promise((resolve) => { reading = resolve; });
      readBlenderModelFile.mockImplementationOnce(async (id, path) => { reading(); await gate; return { path, content: blender.models.get(id).files[path] }; });
      blender.models.set('bmodel-other', { id: 'bmodel-other', name: 'Other', builds: [], files: {}, publishedBuildId: 'build-1' });
      // Started now (the request runs when awaited), and left to wait on the read.
      const starting = request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim }).then((res) => res);
      await read;
      // While the rig reads Kim's model, the person chooses another model for Kim.
      const chosen = await request(app).put(`${BASE}/${ID}/concepts/kim/model`).send({ blenderModelId: 'bmodel-other' });
      expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
      release();
      const refused = await starting;
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('WORLD_CONCEPT_CHANGED');
      expect(project().runs.filter((r) => r.kind === 'rig')).toEqual([]);
      expect(project().concepts.find((c) => c.catalogId === 'kim')).toMatchObject({ blenderModelId: 'bmodel-other', modelShared: true });
      expect(__testing.controllers.size).toBe(0);
    });

    it('builds a shared model\'s concept in a model of its own, leaving the shared one as it is', async () => {
      Object.assign(world.rows.get(ID).concepts.find((c) => c.catalogId === 'kim'), { modelShared: true, modelBuildId: null });
      const shared = structuredClone(blender.models.get(KIM_MODEL));
      blender.reports = [{ publishable: true, findings: [] }];
      say(answer(MODEL_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: kim });
      await settled();
      const run = lastRun();
      expect(run).toMatchObject({ kind: 'build', status: 'complete' });
      expect(run.blenderModelId).not.toBe(KIM_MODEL);
      expect(project().concepts.find((c) => c.catalogId === 'kim')).toMatchObject({ blenderModelId: run.blenderModelId, modelShared: false, ownModelId: null });
      expect(blender.models.get(KIM_MODEL)).toEqual(shared);
    });

    it('keeps an edit a person made while the rig failed', async () => {
      blender.reports = [1, 2, 3].map(() => ({ publishable: false, findings: [{ severity: 'error', code: 'sweep-overlap', message: 'overlap' }] }));
      blender.onStart = () => { if (blender.reports.length === 0) blender.models.get(KIM_MODEL).files['model.py'] = 'edited by hand'; };
      say(answer(RIGGED_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      await settled();
      expect(lastRun()).toMatchObject({ status: 'failed' });
      expect(blender.models.get(KIM_MODEL).files['model.py']).toBe('edited by hand');
    });

    it('leaves the rig\'s view provenance unknown when the run that published the model is gone', async () => {
      world.rows.get(ID).runs = [];
      blender.reports = [rigReport()];
      say(answer(RIGGED_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      await settled();
      expect(blender.uploads[0].library).toEqual({ builtFrom: null, motion: { controls: ['elbow_r', 'knee_l'], actions: ['walk', 'sit', 'reach', 'carry'] } });
    });

    it('changes the published model as the person asks, checks the result against the request and keeps what the model could play', async () => {
      const { files, publishedBuildId, builds } = blender.models.get(KIM_MODEL);
      files['model.py'] = RIGGED_PY;
      blender.hashOf = () => 'src-1';
      builds[0].report = rigReport();
      Object.assign(world.rows.get(ID).concepts.find((c) => c.catalogId === 'kim'), { rigRunId: 'run-rig', rigActions: ['walk', 'sit', 'reach', 'carry'] });
      const change = { kind: 'build', target: kim, brief: 'Make the legs longer.' };
      const LONGER_PY = RIGGED_PY.replace('pass', 'legs = 1.1');
      const missed = { verdict: 'needs-work', findings: [{ severity: 'blocker', target: 'legs', summary: 'The legs are as they were.', suggestedFix: 'Lengthen them.' }] };
      blender.reports = [rigReport({ actions: ['sit', 'reach', 'carry'], parts: ['torso', 'hand_right'] }), rigReport(), rigReport({ size: { ...SIZE, z: 1.8 } })];
      say(answer(LONGER_PY, { notes: 'Longer legs.' }), [missed]);

      const preview = await request(app).post(`${BASE}/${ID}/runs/compose`).send(change);
      const started = await request(app).post(`${BASE}/${ID}/runs`).send(change);
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      expect(started.body.runs.at(-1)).toMatchObject({ brief: change.brief, prompt: preview.body.prompt });
      expect(started.body.conceptItems.find((c) => c.catalogId === 'kim').item.path.status).toBe('Changing the model');
      await settled();

      const calls = runPromptThroughProvider.mock.calls.map(([args]) => args);
      expect(calls.map((c) => c.source)).toEqual(['world-builder-change', 'world-builder-change', 'world-builder-change-review', 'world-builder-change', 'world-builder-change-review']);
      const pictures = (buildId) => [...['front', 'right', 'back', 'left', 'three-quarter'].map((view) => `${view}-textured.png`), 'sheet-actions.jpg'].map((name) => `/example/renders/${buildId}/${name}`);
      const made = blender.models.get(KIM_MODEL).builds.slice(1).map((b) => b.id);
      // The modeler starts from the model as it is, and sees it; no map of the pictures it was built from.
      expect(calls[0].prompt).toContain('What to change: Make the legs longer.');
      expect(calls[0].prompt).toContain(RIGGED_PY.trim());
      expect(calls[0].prompt).toContain('2. the model before the change from the front');
      expect(calls[0].prompt).toContain('7. the model before the change in motion, one row for each action');
      expect(calls[0].prompt).not.toMatch(/depth map|desk lamp/);
      expect(calls[0].screenshots).toEqual(['/example/images/kim-front.png', ...pictures(publishedBuildId)]);
      expect(calls[1].prompt).toContain('change-lost-motion: The model had walk, hand_left before the change.');
      // The reviewer is told what was asked and shown the model before and after.
      expect(calls[2].prompt).toContain('The person asked for this change: Make the legs longer.');
      expect(calls[2].screenshots).toEqual([...calls[0].screenshots, ...pictures(made[1])]);
      expect(calls[3].prompt).toContain('[blocker] legs: The legs are as they were.');
      expect(calls[3].screenshots).toEqual(calls[2].screenshots);

      expect(lastRun()).toMatchObject({ kind: 'build', status: 'complete', publishedBuildId: made[2], notes: 'Longer legs.', rigActions: ['walk', 'sit', 'reach', 'carry'] });
      expect(blender.models.get(KIM_MODEL)).toMatchObject({ publishedBuildId: made[2], files: { 'model.py': LONGER_PY } });
      // Made from the model there was, so it is as up to date with the views as that one, and still rigged.
      expect(blender.uploads[0].library).toEqual({ builtFrom: { front: 'kim-front-old.png' }, motion: { controls: ['elbow_r', 'knee_l'], actions: ['walk', 'sit', 'reach', 'carry'] } });
      expect(project().concepts.find((c) => c.catalogId === 'kim')).toMatchObject({ modelBuildId: lastRun().id, rigRunId: 'run-rig', rigActions: ['walk', 'sit', 'reach', 'carry'] });
    });

    it('gives a cast member without hands only its own way of moving, once the rigger says so', async () => {
      const swimmer = rigReport({ actions: ['walk', 'talk'], parts: ['torso', 'tail'] });
      blender.reports = [swimmer, swimmer];
      const replies = [answer(RIGGED_PY, { notes: 'Bends at the tail.' }), answer(RIGGED_PY, { hands: false, notes: 'It has no hands.' })];
      say(() => replies.shift());

      const started = await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      await settled();

      const prompts = runPromptThroughProvider.mock.calls.map(([args]) => args.prompt);
      expect(prompts[0]).toContain('"hands":true|false');
      expect(prompts[1]).toMatch(/rig-hands-missing: .*If it has no hands, answer "hands": false\./);
      expect(lastRun()).toMatchObject({ status: 'complete', rigActions: ['walk', 'talk'], notes: 'It has no hands.' });
      expect(lastRun().attempts.map((a) => a.findings.map((f) => f.code))).toEqual([['rig-actions-missing', 'rig-hands-missing'], []]);
    });

    it('moves and changes a model whose item has no drawings, by pictures of the model, and finishes though the scene cannot take it', async () => {
      world.media.kim = [];
      const { status, body } = await request(app).post(`${BASE}/${ID}/runs/compose`).send({ kind: 'build', target: kim, brief: 'Make the legs longer.' });
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.prompt).toContain('Views with an image: none.');
      expect(body.images).toHaveLength(5);

      showModelInScene.mockRejectedValueOnce(new Error('No room left on the disk'));
      blender.reports = [rigReport()];
      say(answer(RIGGED_PY, {}));
      await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target: kim });
      await settled();
      expect(lastRun()).toMatchObject({ kind: 'rig', status: 'complete', rigActions: ['walk', 'sit', 'reach', 'carry'] });
      const shown = runPromptThroughProvider.mock.calls[0][0].screenshots;
      expect(shown).toHaveLength(5);
      expect(shown[0]).toBe('/example/renders/build-20261201T000000Z-00000000/front-textured.png');
    });

    it('refuses a change without a model to change, and words for a job that changes none', async () => {
      const start = (body) => request(app).post(`${BASE}/${ID}/runs`).send(body);
      expect((await start({ kind: 'build', target: lamp, brief: 'Taller.' })).body.code).toBe('WORLD_MODEL_MISSING');
      expect((await start({ kind: 'review', target: lamp, brief: 'Taller.' })).status).toBe(400);
      expect(runPromptThroughProvider).not.toHaveBeenCalled();
    });

    it('refuses an environment, an unbuilt concept, a model whose source changed since publishing, and a second run on the concept', async () => {
      world.items.hall = { id: 'hall', name: 'Hall', type: 'place', payload: {} };
      world.rows.get(ID).concepts.push({ catalogId: 'hall', type: 'place', approved: true, modelBuildId: null });
      const start = (target) => request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'rig', target });
      expect((await start({ type: 'concept', catalogId: 'hall' })).body.code).toBe('WORLD_RIG_TYPE');
      expect((await start(lamp)).body.code).toBe('WORLD_MODEL_MISSING');
      blender.models.get(KIM_MODEL).files['model.py'] = 'edited by hand';
      expect((await start(kim)).body.code).toBe('WORLD_MODEL_SOURCE_CHANGED');
      blender.models.get(KIM_MODEL).files['model.py'] = MODEL_PY;
      let release;
      runPromptThroughProvider.mockImplementationOnce(() => new Promise((_resolve, reject) => { release = reject; }));
      await start(kim);
      expect((await request(app).post(`${BASE}/${ID}/runs`).send({ kind: 'build', target: kim })).body.code).toBe('WORLD_BUILD_RUNNING');
      await until(() => expect(release).toBeTypeOf('function'));
      release(new Error('stopped'));
      await settled();
    });
  });
});
