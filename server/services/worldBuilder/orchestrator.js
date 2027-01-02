/**
 * World Builder run manager (#25618): start, track, cancel and follow up runs.
 *
 * A run's agent is the one that does its kind of job in this world, or a one-off
 * override (`resolveRoleAgent`). Every provider call passes its effort explicitly.
 * A run's work is applied only after its agent's answer parses, so a failed or
 * canceled run leaves the last good state as it was. Active runs show in Live Activity
 * and hold off updates (`admittedRenderMap`); Stop aborts the provider run.
 */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { extractJson } from '../../lib/jsonExtract.js';
import {
  animatorResponseSchema, assemblerResponseSchema, directorResponseSchema, isAnimatorResponse, isDirectorResponse, conceptResponseSchema, isAssemblerResponse, editorResponseSchema, isConceptResponse, isEditorResponse, isReviewResponse,
  reviewResponseSchema, trimWorldRuns,
} from '../../lib/worldBuilder/worldBuilderRuns.js';
import { runErrorWords } from '../../lib/worldBuilder/runErrorWords.js';
import { ROLE_FOR_RUN_KIND, WORLD_ROLES } from '../../lib/worldBuilder/worldRoles.js';
import { runCancellablePrompt } from '../cancellablePrompt.js';
import { runPromptThroughProvider } from '../promptRunner.js';
import { admittedRenderMap } from '../renderActivity.js';
import {
  applyConceptActions, buildConceptImprovePrompt, buildConceptReviewPrompt, conceptContext,
} from './reviewLoop.js';
import { buildModelerPrompt, changeContext, modelerContext, runAssetBuild, saveModelToCatalog } from './assetBuilder.js';
import { buildConceptDesignPrompt, proposalRecord } from './conceptDesign.js';
import { buildRiggerPrompt, changeBuildFindings, rigBuildFindings, rigContext, rigMotion } from './rigging.js';
import { assemblerContext, buildAssemblerPrompt, requireSceneForAssembly, runSceneAssembly } from './sceneAssembler.js';
import { animatorContext, buildAnimatorPrompt, runSceneAnimation } from './sceneAnimator.js';
import { buildDirectorPrompt, directorContext, runSceneDirection } from './sceneDirector.js';
import { preparationItem, prepareItem } from './prepare.js';
import { waitForProvider } from './providerPause.js';
import { resolveRoleAgent, seesPictures } from './roles.js';
import { isSceneFilmRendering, renderSceneFilm } from './sceneRenders.js';
import { getWorldProject, mutateWorldProject } from './store.js';

const active = admittedRenderMap('world-builder', {
  noun: 'World Builder',
  link: (_runId, projectId) => `/world-builder/${encodeURIComponent(projectId)}/runs`,
});
// runId → AbortController of a run in flight.
const controllers = new Map();

const RUN_TIMEOUT_MS = 15 * 60 * 1000;
// Writing a whole model.py for a detailed figure at a high effort takes 10 to 15 minutes when it goes well, so it needs
// room above that: a run cut off at the limit loses the finished work. The person can stop the run at any time.
const MODEL_TIMEOUT_MS = 45 * 60 * 1000;
// Builds running at once across all projects; the rest wait queued (each build runs Blender and an agent).
const WORLD_BUILD_CONCURRENCY = 2;
// Queued builds in start order, and the build runs holding a slot (running, or admitted and about to run).
// Admission decides and reserves synchronously, so overlapping requests cannot exceed the cap or build one concept twice.
const buildQueue = [];
const runningBuilds = new Set();
// Queued builds admitted but still being recorded, so later requests queue behind them.
let pendingQueued = 0;
// `${projectId}:${catalogId}` of every build admitted and not finished, and runId → that key.
const buildingConcepts = new Set();
// Runs that build the concept's Blender model (a rig rebuilds it), sharing the queue and one run per concept.
const BLENDER_RUN_KINDS = new Set(['prepare', 'build', 'rig']);
const conceptOfRun = new Map();

/** Free a build's concept and slot; true when it held a slot. */
function releaseBuild(runId) {
  buildingConcepts.delete(conceptOfRun.get(runId));
  conceptOfRun.delete(runId);
  return runningBuilds.delete(runId);
}
const cleanError = (error) => String(error?.message || error || 'The work stopped').slice(0, 2000);
const INTERRUPTED = 'PortOS restarted. Try again to continue.';

async function requireProject(id) {
  const project = await getWorldProject(id);
  if (!project) throw new ServerError('World Project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

/** A run marked running that this process is not running was cut off by a restart. */
export const settleOrphanedRuns = (runs) => runs.map((run) => ((run.status === 'running' || run.status === 'queued') && !controllers.has(run.id)
  ? { ...run, status: 'failed', error: INTERRUPTED, finishedAt: run.finishedAt || new Date().toISOString() } : run));

function requireLinkedConcept(project, target) {
  if (!project.concepts.some((c) => c.catalogId === target.catalogId)) {
    throw new ServerError('That item is not in this world. Add it in Assets first.', { status: 400, code: 'WORLD_CONCEPT_NOT_LINKED' });
  }
}

function requireReview(project, parentRunId) {
  const parent = project.runs.find((run) => run.id === parentRunId);
  if (!parent || parent.kind !== 'review' || parent.status !== 'complete') {
    throw new ServerError('Check the pictures before asking for fixes.', { status: 400, code: 'WORLD_REVIEW_REQUIRED' });
  }
  return parent;
}

/** What a run works from (`context`) and the exact text it sends. `parent` is the review an improve run acts on; `sees`: its AI can look at pictures. */
async function prepareWork(project, { kind, target, brief, conceptType }, { parent, sees }) {
  if (kind === 'concept') return { context: null, prompt: await buildConceptDesignPrompt(project, { brief, conceptType }) };
  if (kind === 'assemble') {
    const context = await assemblerContext(project.id, brief);
    return { context, prompt: buildAssemblerPrompt(context) };
  }
  if (kind === 'animate') {
    const context = await animatorContext(project.id, brief, { sees });
    return { context, prompt: buildAnimatorPrompt(context) };
  }
  if (kind === 'direct') {
    const context = await directorContext(project.id, brief, { sees });
    return { context, prompt: buildDirectorPrompt(context) };
  }
  if (kind === 'build') {
    const context = brief ? await changeContext(project, target.catalogId, brief) : await modelerContext(target.catalogId, project);
    return { context, prompt: await buildModelerPrompt(context) };
  }
  if (kind === 'rig') {
    const context = await rigContext(project, target.catalogId);
    return { context, prompt: buildRiggerPrompt(context) };
  }
  const context = await conceptContext(target.catalogId);
  return { context, prompt: kind === 'review' ? buildConceptReviewPrompt(context) : buildConceptImprovePrompt(context, parent.findings || []) };
}

// Jobs an AI without eyes can do, and one with eyes does better.
const SEEING_HELPS = new Set(['animate', 'direct']);

/** Everything a run needs before it starts: its agent, prompt and images. Throws on any refusal. */
async function prepareRun(project, input) {
  const { kind, target, agent: override, parentRunId } = input;
  if (SCENE_RUN_KINDS.has(kind)) requireSceneForAssembly(project);
  else if (kind !== 'concept') requireLinkedConcept(project, target);
  if (kind === 'film') return { agent: null, screenshots: [] };
  if (kind === 'prepare') {
    const item = await preparationItem(project, input);
    if (input.redraw) return { agent: null, screenshots: [], source: project.depthProvider };
    if (item.path.next.kind === 'save') return { copy: true, agent: null, screenshots: [] };
    if (item.path.next.kind === 'done') return { done: true, agent: null, screenshots: [] };
  }
  const parent = kind === 'improve' ? requireReview(project, parentRunId) : null;
  const role = ROLE_FOR_RUN_KIND[kind];
  const { provider, agent } = await resolveRoleAgent(project, role, override);
  // Runs that make a model or change the scene have renders of it checked by the reviewer.
  const reviewer = BLENDER_RUN_KINDS.has(kind) || SCENE_RUN_KINDS.has(kind) ? await resolveRoleAgent(project, 'reviewer') : null;
  if (kind === 'prepare') return { provider, agent, reviewer, screenshots: [], source: project.depthProvider };
  // A job that looks at pictures is shown them; one that works from words is too, where its AI can see them.
  const looks = WORLD_ROLES[role].capability === 'imageReview';
  const sees = looks || (SEEING_HELPS.has(kind) && await seesPictures({ provider, agent }));
  const { context, prompt } = await prepareWork(project, input, { parent, sees });
  const screenshots = sees ? context.images.map((image) => image.path) : [];
  return { provider, agent, reviewer, context, prompt, screenshots };
}

/** The exact prompt, images and agent a run would use, without starting it. */
export async function composeWorldRun(projectId, input) {
  const { agent, prompt, context, screenshots } = await prepareRun(await requireProject(projectId), input);
  return { agent, prompt, images: screenshots.length ? context.images.map(({ label, mediaKey }) => ({ label, mediaKey })) : [] };
}

/** Start a run and return the project with it recorded as running. */
export async function startWorldRun(projectId, input) {
  const project = await requireProject(projectId);
  const prepared = await prepareRun(project, input);
  if (prepared.done) return project;
  if (BLENDER_RUN_KINDS.has(input.kind) && !input.redraw && !prepared.copy) await refuseBuild(project, input.target);
  if (SCENE_RUN_KINDS.has(input.kind)) await refuseSceneRun(project, input.kind);
  const runId = `run-${randomUUID()}`;
  // From here to the reservation nothing awaits: the checks and the reservation see the same state.
  let queued = false;
  if (BLENDER_RUN_KINDS.has(input.kind)) {
    const key = `${projectId}:${input.target.catalogId}`;
    if (buildingConcepts.has(key)) {
      throw new ServerError('This model is already being made. Stop it or wait for it to finish.', { status: 409, code: 'WORLD_BUILD_RUNNING' });
    }
    buildingConcepts.add(key);
    conceptOfRun.set(runId, key);
    queued = runningBuilds.size >= WORLD_BUILD_CONCURRENCY || buildQueue.length + pendingQueued > 0;
    if (queued) pendingQueued += 1;
    else runningBuilds.add(runId);
  }
  const controller = new AbortController();
  controllers.set(runId, controller);
  active.set(runId, projectId);
  let next;
  try {
    next = await mutateWorldProject(projectId, (current) => {
      if (BLENDER_RUN_KINDS.has(input.kind)) requireLinkedConcept(current, input.target);
      // A build or rig was prepared from the concept's model as it was read; a model chosen meanwhile
      // (Use an existing 3D model) would be overwritten by this run, so the start is refused instead.
      if (BLENDER_RUN_KINDS.has(input.kind) && !sameModel(project, current, input.target.catalogId)) {
        throw new ServerError('The model changed before work could start. Try again.', { status: 409, code: 'WORLD_CONCEPT_CHANGED' });
      }
      return {
        ...current,
        runs: trimWorldRuns([...settleOrphanedRuns(current.runs), {
          id: runId,
          kind: input.kind,
          ...(input.redraw ? { redraw: input.redraw } : {}),
          ...(input.final ? { final: true } : {}),
          status: queued ? 'queued' : 'running',
          agent: prepared.agent,
          ...(prepared.reviewer ? { reviewer: prepared.reviewer.agent } : {}),
          startedAt: queued ? null : new Date().toISOString(),
          finishedAt: null,
          error: null,
          target: input.target || null,
          parentRunId: input.parentRunId || null,
          ...(input.brief ? { brief: input.brief } : {}),
          ...(input.kind === 'concept' ? { conceptType: input.conceptType || null } : {}),
          // The exact text sent, kept with the run (unattended work records its input).
          prompt: prepared.prompt,
          images: prepared.screenshots.length ? prepared.context.images.map(({ label, mediaKey }) => ({ label, mediaKey })) : [],
        }]),
      };
    });
  } catch (error) {
    controllers.delete(runId);
    active.delete(runId);
    if (queued) pendingQueued -= 1;
    if (releaseBuild(runId)) kickBuildQueue();
    if (SCENE_RUN_KINDS.has(input.kind)) sceneRuns.delete(projectId);
    throw error;
  }
  const job = { projectId, runId, input, prepared, controller };
  if (queued) {
    pendingQueued -= 1;
    buildQueue.push(job);
    // Builds may have finished while this one was being recorded, with nothing then queued to start.
    kickBuildQueue();
  } else setImmediate(() => launch(job));
  return next;
}

function launch({ projectId, runId, input, prepared, controller }) {
  if (BLENDER_RUN_KINDS.has(input.kind)) runningBuilds.add(runId);
  void active.run(runId, () => executeRun(projectId, runId, input, prepared, controller.signal))
    .catch((error) => console.log(`⚠️ World Builder run ${runId} bookkeeping failed: ${error.message}`));
}

/** Start queued builds while there is room. Serialized, and a slot is held while its run is checked. */
const queuePump = createFileWriteQueue();
const pumpBuildQueue = () => queuePump(drainBuildQueue);

const kickBuildQueue = () => {
  void pumpBuildQueue().catch((error) => console.log(`⚠️ World Builder build queue stalled: ${error.message}`));
};

async function drainBuildQueue() {
  while (runningBuilds.size < WORLD_BUILD_CONCURRENCY && buildQueue.length) {
    const job = buildQueue.shift();
    runningBuilds.add(job.runId);
    // A queued run stopped as its turn came, or that no longer reads queued, is dropped rather than started.
    const run = (await getWorldProject(job.projectId).catch(() => null))?.runs.find((r) => r.id === job.runId);
    if (job.controller.signal.aborted || run?.status !== 'queued') {
      releaseBuild(job.runId);
      job.controller.abort();
      controllers.delete(job.runId);
      active.delete(job.runId);
      if (run?.status === 'queued') {
        await finishRun(job.projectId, job.runId, { status: 'canceled', error: null })
          .catch((error) => console.log(`⚠️ World Builder run ${job.runId} could not be marked stopped: ${error.message}`));
      }
      continue;
    }
    await patchRun(job.projectId, job.runId, { status: 'running', startedAt: new Date().toISOString() }).catch((error) => {
      console.log(`⚠️ World Builder run ${job.runId} could not be marked running: ${error.message}`);
    });
    launch(job);
  }
}

// Refusals about the run's agents, not about one concept.
const GLOBAL_BUILD_REFUSALS = new Set(['PROVIDER_ROLE_UNSUPPORTED', 'PROVIDER_UNAVAILABLE']);

/**
 * Build every concept that has no up-to-date model on its catalog item, is not
 * building already and is not left out (`approved: false`). Each one is refused or
 * started on its own; those over the concurrency cap wait queued. Returns the
 * project and what was skipped, each with its reason.
 */
export async function buildAllWorldConcepts(projectId, { agent, kind = 'build' } = {}) {
  const project = await requireProject(projectId);
  // Blender's readiness is the same for every concept: refuse once, before anything starts.
  const [{ describeConcepts }, { requireBlenderModelTool }] = await Promise.all([import('./concepts.js'), import('../blenderModels/driver.js')]);
  await requireBlenderModelTool();
  const busy = new Set(settleOrphanedRuns(project.runs)
    .filter((run) => BLENDER_RUN_KINDS.has(run.kind) && (run.status === 'running' || run.status === 'queued')).map((run) => run.target?.catalogId));
  const skipped = [];
  let started = 0;
  for (const { catalogId, approved, item } of await describeConcepts(project)) {
    if (!item) continue;
    const skip = (reason) => skipped.push({ catalogId, name: item.name, reason });
    if (busy.has(catalogId)) { skip('already building'); continue; }
    if (kind === 'prepare' ? item.path.next.kind === 'done' : item.models > item.staleModels) { skip('has an up-to-date model'); continue; }
    if (!approved) { skip(kind === 'prepare' ? 'left out of Make all models' : 'left out of Build all'); continue; }
    try {
      await startWorldRun(projectId, { kind, target: { type: 'concept', catalogId }, ...(agent ? { agent } : {}) });
      started += 1;
    } catch (error) {
      // A refusal that holds for every concept (its agents) is the answer itself.
      if (GLOBAL_BUILD_REFUSALS.has(error?.code)) throw error;
      skip(cleanError(error));
    }
  }
  return { project: await requireProject(projectId), started, skipped };
}

/** Whether the concept still uses the model (and ownership) it had in `before`. */
const sameModel = (before, after, catalogId) => {
  const [a, b] = [before, after].map((p) => p.concepts.find((c) => c.catalogId === catalogId) || {});
  return (a.blenderModelId ?? null) === (b.blenderModelId ?? null) && Boolean(a.modelShared) === Boolean(b.modelShared);
};

/** Whether a build or rig of this concept is running or queued: it will set the concept's model when it ends. */
export const conceptBuilding = (project, catalogId) => buildingConcepts.has(`${project.id}:${catalogId}`) || settleOrphanedRuns(project.runs)
  .some((run) => BLENDER_RUN_KINDS.has(run.kind) && (run.status === 'running' || run.status === 'queued') && run.target?.catalogId === catalogId);

/** A build or rig needs Trusted local Blender and no other build or rig of the same concept running or queued. */
async function refuseBuild(project, target) {
  if (conceptBuilding(project, target?.catalogId)) throw new ServerError('This model is already being made. Stop it or wait for it to finish.', { status: 409, code: 'WORLD_BUILD_RUNNING' });
  const { requireBlenderModelTool } = await import('../blenderModels/driver.js');
  await requireBlenderModelTool();
}

// Runs that write the scene's world.json or render its film: one at a time per world.
const SCENE_RUN_KINDS = new Set(['assemble', 'animate', 'direct', 'film']);
// projectId of every scene run admitted and not finished.
const sceneRuns = new Set();
const sceneBusy = () => new ServerError('This scene is already being assembled, animated, directed or rendered. Stop it or wait for it to finish.', { status: 409, code: 'WORLD_ASSEMBLE_RUNNING' });

/** A scene run renders the scene film, so it needs Trusted local Blender, and one runs per world at a time. */
async function refuseSceneRun(project, kind) {
  const running = settleOrphanedRuns(project.runs).some((run) => SCENE_RUN_KINDS.has(run.kind) && run.status === 'running');
  if (running || sceneRuns.has(project.id)) throw sceneBusy();
  const [{ requireBlenderFilmTool }, { readySceneStarter }] = await Promise.all([import('../film/driver.js'), import('./sceneAssembly.js')]);
  await requireBlenderFilmTool();
  if (await isSceneFilmRendering(project.id)) {
    throw new ServerError('The scene\'s film is still rendering. Wait until it is done, or stop it on the film\'s own page.', { status: 409, code: 'WORLD_SCENE_RENDERING' });
  }
  const edited = await readySceneStarter(project.id);
  // A film run changes nothing, so it renders the person's own code too.
  if (edited.length && kind !== 'film') {
    throw new ServerError(`The scene film's own code was edited (${edited.join(', ')}), so it may leave out parts of the scene. Choose PortOS's version on the Scene tab first.`,
      { status: 409, code: 'WORLD_SCENE_STARTER_EDITED' });
  }
  if (sceneRuns.has(project.id)) throw sceneBusy();
  sceneRuns.add(project.id);
}

/** The run's agent answer as text. */
async function promptAgent({ provider, agent, screenshots }, prompt, { source, predicate, timeoutMs = RUN_TIMEOUT_MS }, signal) {
  await waitForProvider(provider, signal);
  const limitMs = Math.max(provider.timeout || 0, timeoutMs);
  // This clock stops a slow answer the way Stop does, just before the runner would: the runner's
  // timeout pauses the provider for as long again, and every run waiting for it would fail.
  const late = AbortSignal.timeout(limitMs - 5_000);
  const result = await runCancellablePrompt(runPromptThroughProvider, {
    provider,
    model: agent.model || undefined,
    effort: agent.effort || undefined,
    prompt,
    source,
    cwd: PATHS.data,
    screenshots,
    // The prompt carries imported images and model findings: no host tools,
    // and no swap to another provider or model than the one the run records.
    toolFree: true,
    allowFallback: false,
    ...(predicate ? { responseSchema: predicate } : {}),
    timeout: limitMs,
  }, AbortSignal.any([signal, late])).catch((error) => {
    if (!late.aborted || signal.aborted) throw error;
    throw new Error(`${provider.name || provider.id} took longer than ${Math.round(limitMs / 60_000)} minutes for one answer. A lower effort is faster.`);
  });
  return result.text;
}

async function askAgent(prepared, { predicate, schema, source }, signal, prompt = prepared.prompt) {
  const text = await promptAgent(prepared, prompt, { source, predicate }, signal);
  const { value } = extractJson(text, { shapePredicate: predicate, skipInnerFence: true });
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('The agent did not answer in the expected format.');
  return parsed.data;
}

const patchRun = (projectId, runId, patch, extra = (current) => current) => mutateWorldProject(projectId, (current) => extra({
  ...current,
  runs: current.runs.map((run) => (run.id === runId ? { ...run, ...patch } : run)),
})).catch((error) => {
  // A project deleted mid-run has nowhere to record the result.
  if (error?.code !== 'NOT_FOUND') throw error;
});
const finishRun = (projectId, runId, patch, extra) => patchRun(projectId, runId, { ...patch, finishedAt: new Date().toISOString() }, extra);

/** Set fields on one concept ref of the project. */
const withConcept = (catalogId, patch) => (current) => ({
  ...current,
  concepts: current.concepts.map((c) => (c.catalogId === catalogId ? { ...c, ...patch } : c)),
});

/**
 * The scene shows the model a run published. Before the run is marked done, so whoever is told of that reads the new scene;
 * a scene run at work keeps the models it started with, and the Scene page then offers the new one.
 */
async function showInScene(projectId, catalogId, blenderModelId) {
  if (sceneRuns.has(projectId)) return;
  const { showModelInScene } = await import('./sceneAssembly.js');
  await showModelInScene(projectId, catalogId, blenderModelId)
    .catch((error) => console.log(`⚠️ World Builder could not take ${blenderModelId.slice(0, 15)} into the scene: ${cleanError(error)}`));
}

async function executeBuild(projectId, runId, input, prepared, signal) {
  const catalogId = input.target.catalogId;
  const project = await getWorldProject(projectId);
  const concept = project?.concepts.find((c) => c.catalogId === catalogId) || { catalogId };
  const result = await runAssetBuild({
    concept,
    context: prepared.context,
    prompt: prepared.prompt,
    ask: (prompt, screenshots) => promptAgent({ ...prepared, screenshots }, prompt, { source: 'world-builder-build', timeoutMs: MODEL_TIMEOUT_MS }, signal),
    review: (prompt, screenshots) => askAgent({ ...prepared.reviewer, screenshots },
      { predicate: isReviewResponse, schema: reviewResponseSchema, source: 'world-builder-build-review' }, signal, prompt),
    record: (patch) => patchRun(projectId, runId, patch),
    // Kept on the concept at once, so a failed build's workspace is reused by the next.
    onModel: (blenderModelId) => patchRun(projectId, runId, { blenderModelId }, withConcept(catalogId, concept.modelShared ? { ownModelId: blenderModelId } : { blenderModelId })),
    signal,
  });
  const pendingCopy = result.error ? {
    buildId: result.publishedBuildId,
    builtFrom: Object.fromEntries(Object.entries(prepared.context.views).filter(([, view]) => view).map(([slot, view]) => [slot, view.mediaKey])),
  } : null;
  await showInScene(projectId, catalogId, result.blenderModelId);
  await finishRun(projectId, runId, { status: result.error ? 'failed' : 'complete', ...result }, withConcept(catalogId, {
    blenderModelId: result.blenderModelId, modelShared: false, ownModelId: null, modelBuildId: runId, publishedBuildId: result.publishedBuildId,
    modelMediaKey: result.modelMediaKey, pendingCopy, rigRunId: null, rigActions: null,
  }));
}

/** A rig or a change: a run that starts from the published model. */
async function executeRevision(projectId, runId, input, prepared, signal) {
  const catalogId = input.target.catalogId;
  const { context } = prepared;
  const rig = input.kind === 'rig';
  const source = `world-builder-${rig ? 'rig' : 'change'}`;
  let motion = { controls: [], actions: [] };
  const result = await runAssetBuild({
    // A shared model is worked on in a model of this concept's own, starting from its published source.
    concept: { catalogId, blenderModelId: context.blenderModelId, modelShared: context.modelShared, ownModelId: context.ownModelId },
    seedModelPy: context.modelShared ? context.modelPy : null,
    context,
    prompt: prepared.prompt,
    ask: (prompt, screenshots) => promptAgent({ ...prepared, screenshots }, prompt, { source, timeoutMs: MODEL_TIMEOUT_MS }, signal),
    review: (prompt, screenshots) => askAgent({ ...prepared.reviewer, screenshots },
      { predicate: isReviewResponse, schema: reviewResponseSchema, source: `${source}-review` }, signal, prompt),
    record: (patch) => patchRun(projectId, runId, patch),
    onModel: (blenderModelId) => patchRun(projectId, runId, { blenderModelId }, context.modelShared ? withConcept(catalogId, { ownModelId: blenderModelId }) : undefined),
    signal,
    ...(rig ? { noun: 'rig', retryPrompt: (previous) => buildRiggerPrompt(context, { previous }) } : {}),
    checkBuild: (...built) => (rig ? rigBuildFindings : changeBuildFindings)(context, ...built),
    catalogLibrary: async (modelId, build) => {
      motion = await rigMotion(modelId, build);
      // Unknown provenance stays unknown (null), never today's views.
      return { builtFrom: context.builtFrom, ...(motion.actions.length ? { motion } : {}) };
    },
  });
  const { mapsUsed: _maps, ...fields } = result;
  const rigActions = motion.actions.length ? motion.actions : null;
  await showInScene(projectId, catalogId, result.blenderModelId);
  await finishRun(projectId, runId, { status: result.error ? 'failed' : 'complete', ...fields, rigActions },
    withConcept(catalogId, { blenderModelId: result.blenderModelId, modelShared: false, ownModelId: null, modelBuildId: runId, modelMediaKey: result.modelMediaKey, publishedBuildId: result.publishedBuildId, pendingCopy: null, ...(rig ? { rigRunId: runId } : {}), rigActions }));
}

async function executeAssemble(projectId, runId, prepared, signal) {
  const result = await runSceneAssembly({
    projectId,
    context: prepared.context,
    ask: (prompt, screenshots) => askAgent({ ...prepared, screenshots },
      { predicate: isAssemblerResponse, schema: assemblerResponseSchema, source: 'world-builder-assemble' }, signal, prompt),
    review: (prompt, screenshots) => askAgent({ ...prepared.reviewer, screenshots },
      { predicate: isReviewResponse, schema: reviewResponseSchema, source: 'world-builder-assemble-review' }, signal, prompt),
    record: (patch) => patchRun(projectId, runId, patch),
    signal,
  });
  await finishRun(projectId, runId, { status: 'complete', ...result });
}

async function executeAnimate(projectId, runId, prepared, signal) {
  const result = await runSceneAnimation({
    projectId,
    context: prepared.context,
    ask: (prompt, screenshots) => askAgent({ ...prepared, screenshots },
      { predicate: isAnimatorResponse, schema: animatorResponseSchema, source: 'world-builder-animate' }, signal, prompt),
    review: (prompt, screenshots) => askAgent({ ...prepared.reviewer, screenshots },
      { predicate: isReviewResponse, schema: reviewResponseSchema, source: 'world-builder-animate-review' }, signal, prompt),
    record: (patch) => patchRun(projectId, runId, patch),
    signal,
  });
  await finishRun(projectId, runId, { status: 'complete', ...result });
}

async function executeDirect(projectId, runId, prepared, signal) {
  const result = await runSceneDirection({
    projectId,
    context: prepared.context,
    ask: (prompt, screenshots) => askAgent({ ...prepared, screenshots },
      { predicate: isDirectorResponse, schema: directorResponseSchema, source: 'world-builder-direct' }, signal, prompt),
    review: (prompt, screenshots) => askAgent({ ...prepared.reviewer, screenshots },
      { predicate: isReviewResponse, schema: reviewResponseSchema, source: 'world-builder-direct-review' }, signal, prompt),
    record: (patch) => patchRun(projectId, runId, patch),
    signal,
  });
  await finishRun(projectId, runId, { status: 'complete', ...result });
}

async function executeRun(projectId, runId, input, prepared, signal) {
  try {
    signal.throwIfAborted();
    if (input.kind === 'assemble') {
      await executeAssemble(projectId, runId, prepared, signal);
    } else if (input.kind === 'animate') {
      await executeAnimate(projectId, runId, prepared, signal);
    } else if (input.kind === 'direct') {
      await executeDirect(projectId, runId, prepared, signal);
    } else if (input.kind === 'film') {
      await renderSceneFilm(projectId, { final: input.final, signal });
      await finishRun(projectId, runId, { status: 'complete' });
    } else if (prepared.copy) {
      // Publication succeeded before the catalog copy failed. Retain the original views and never pay for another model.
      const project = await requireProject(projectId);
      const item = await preparationItem(project, input);
      const { catalogId } = input.target;
      const { pendingCopy } = project.concepts.find((c) => c.catalogId === catalogId);
      if (!item.model?.needsCopy) throw new Error('The model changed. Open the item to check it.');
      signal.throwIfAborted();
      const modelMediaKey = await saveModelToCatalog(item, {}, item.model.id, pendingCopy.buildId, { builtFrom: pendingCopy.builtFrom });
      await finishRun(projectId, runId, { status: 'complete', blenderModelId: item.model.id, modelMediaKey },
        withConcept(catalogId, { modelMediaKey, pendingCopy: null }));
    } else if (input.kind === 'prepare') {
      const build = await prepareItem({
        projectId, input, signal, source: prepared.source,
        record: (patch) => patchRun(projectId, runId, patch),
        ask: (prompt, screenshots, schema) => askAgent({ ...prepared.reviewer, screenshots },
          { source: 'world-builder-size', schema, predicate: (answer) => schema.safeParse(answer).success }, signal, prompt),
      });
      signal.throwIfAborted();
      if (build) await executeBuild(projectId, runId, input, { ...prepared, ...build }, signal);
      else await finishRun(projectId, runId, { status: 'complete' });
    } else if (input.kind === 'build' && !input.brief) {
      await executeBuild(projectId, runId, input, prepared, signal);
    } else if (input.kind === 'build' || input.kind === 'rig') {
      await executeRevision(projectId, runId, input, prepared, signal);
    } else if (input.kind === 'concept') {
      const { concepts } = await askAgent(prepared, { predicate: isConceptResponse, schema: conceptResponseSchema, source: 'world-builder-concept' }, signal);
      const project = await getWorldProject(projectId);
      // Each proposal carries the record it would save as; nothing is created until the person saves it.
      const proposals = concepts.map((proposal) => ({ ...proposal, record: proposalRecord(proposal, project?.style?.universeId || null), catalogId: null }));
      await finishRun(projectId, runId, { status: 'complete', proposals });
    } else if (input.kind === 'review') {
      const review = await askAgent(prepared, { predicate: isReviewResponse, schema: reviewResponseSchema, source: 'world-builder-review' }, signal);
      await finishRun(projectId, runId, { status: 'complete', verdict: review.verdict, findings: review.findings });
    } else {
      const { actions } = await askAgent(prepared, { predicate: isEditorResponse, schema: editorResponseSchema, source: 'world-builder-improve' }, signal);
      signal.throwIfAborted();
      // Only now, with a valid answer, does the run change anything.
      const project = await getWorldProject(projectId);
      const outcomes = await applyConceptActions({
        catalogId: input.target.catalogId, views: prepared.context.views, mapSource: project?.depthProvider, actions,
      });
      await finishRun(projectId, runId, { status: 'complete', actions: outcomes });
    }
  } catch (error) {
    const canceled = signal.aborted;
    if (!canceled) console.log(`⚠️ World Builder ${input.kind} run ${runId} failed: ${cleanError(error)}`);
    await finishRun(projectId, runId, canceled ? { status: 'canceled', error: null } : { status: 'failed', error: runErrorWords(cleanError(error)) });
  } finally {
    controllers.delete(runId);
    active.delete(runId);
    if (releaseBuild(runId)) kickBuildQueue();
    if (SCENE_RUN_KINDS.has(input.kind)) sceneRuns.delete(projectId);
  }
}

/** Take a build out of the queue; false when it is not waiting there. */
function dequeueBuild(runId) {
  const at = buildQueue.findIndex((job) => job.runId === runId);
  if (at < 0) return false;
  const [job] = buildQueue.splice(at, 1);
  job.controller.abort();
  releaseBuild(runId);
  controllers.delete(runId);
  active.delete(runId);
  return true;
}

/** Stop every run of a project that was deleted: its record is gone, so nobody could stop them later. */
export function stopWorldRuns(projectId) {
  for (const [runId, owner] of [...active]) {
    if (owner === projectId && !dequeueBuild(runId)) controllers.get(runId)?.abort();
  }
}

/** Stop a run. A run left marking itself running after a restart is closed as canceled. */
export async function cancelWorldRun(projectId, runId) {
  const project = await requireProject(projectId);
  const run = project.runs.find((r) => r.id === runId);
  if (!run) throw new ServerError('This activity is no longer available.', { status: 404, code: 'NOT_FOUND' });
  if (dequeueBuild(runId)) {
    await finishRun(projectId, runId, { status: 'canceled', error: null });
    return requireProject(projectId);
  }
  const controller = controllers.get(runId);
  if (controller) {
    controller.abort();
    return project;
  }
  if (run.status !== 'running' && run.status !== 'queued') return project;
  return mutateWorldProject(projectId, (current) => ({
    ...current,
    runs: current.runs.map((r) => (r.id === runId ? { ...r, status: 'canceled', finishedAt: new Date().toISOString() } : r)),
  }));
}

/** Review a finished run's target again, with the reviewer role or another agent. */
export async function followUpWorldRun(projectId, runId, { agent } = {}) {
  const project = await requireProject(projectId);
  const run = project.runs.find((r) => r.id === runId);
  if (!run) throw new ServerError('This activity is no longer available.', { status: 404, code: 'NOT_FOUND' });
  if (!run.target) throw new ServerError('Choose an item to check again.', { status: 400, code: 'WORLD_RUN_NO_TARGET' });
  return startWorldRun(projectId, { kind: 'review', target: run.target, agent, parentRunId: run.id });
}

export const __testing = { controllers, buildQueue, runningBuilds, buildingConcepts, sceneRuns };
