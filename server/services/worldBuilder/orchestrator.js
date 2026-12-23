/**
 * World Builder run manager (#25618): start, track, cancel and follow up runs.
 *
 * A run takes its agent from the role assigned to its kind, or from a one-off
 * override. Every provider call passes its effort explicitly. A run's work is
 * applied only after its agent's answer parses, so a failed or canceled run
 * leaves the last good state as it was. Active runs show in Live Activity and
 * hold off updates (`admittedRenderMap`); Stop aborts the provider run.
 */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/fileUtils.js';
import { extractJson } from '../../lib/jsonExtract.js';
import {
  ROLE_FOR_RUN_KIND, conceptResponseSchema, editorResponseSchema, isConceptResponse, isEditorResponse, isReviewResponse,
  reviewResponseSchema, trimWorldRuns,
} from '../../lib/worldBuilder/worldBuilderRuns.js';
import { runCancellablePrompt } from '../cancellablePrompt.js';
import { runPromptThroughProvider } from '../promptRunner.js';
import { admittedRenderMap } from '../renderActivity.js';
import {
  applyConceptActions, buildConceptImprovePrompt, buildConceptReviewPrompt, conceptContext,
} from './reviewLoop.js';
import { buildModelerPrompt, modelerContext, runAssetBuild } from './assetBuilder.js';
import { buildConceptDesignPrompt, proposalRecord } from './conceptDesign.js';
import { assertRoleCapable, resolveWorldAgent } from './roles.js';
import { getWorldProject, mutateWorldProject } from './store.js';

const active = admittedRenderMap('world-builder', {
  noun: 'World Builder run',
  link: (_runId, projectId) => `/world-builder/${encodeURIComponent(projectId)}/runs`,
});
// runId → AbortController of a run in flight.
const controllers = new Map();

const RUN_TIMEOUT_MS = 15 * 60 * 1000;
const cleanError = (error) => String(error?.message || error || 'The run failed').slice(0, 2000);
const INTERRUPTED = 'Stopped when PortOS restarted.';

async function requireProject(id) {
  const project = await getWorldProject(id);
  if (!project) throw new ServerError('World Project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

/** A run marked running that this process is not running was cut off by a restart. */
export const settleOrphanedRuns = (runs) => runs.map((run) => (run.status === 'running' && !controllers.has(run.id)
  ? { ...run, status: 'failed', error: INTERRUPTED, finishedAt: run.finishedAt || new Date().toISOString() } : run));

function requireLinkedConcept(project, target) {
  if (!project.concepts.some((c) => c.catalogId === target.catalogId)) {
    throw new ServerError('That item is not in this world. Add it on the Concepts tab first.', { status: 400, code: 'WORLD_CONCEPT_NOT_LINKED' });
  }
}

function requireReview(project, parentRunId) {
  const parent = project.runs.find((run) => run.id === parentRunId);
  if (!parent || parent.kind !== 'review' || parent.status !== 'complete') {
    throw new ServerError('An improve run acts on a finished review. Run a review first.', { status: 400, code: 'WORLD_REVIEW_REQUIRED' });
  }
  return parent;
}

function requireApprovedConcept(project, target) {
  const concept = project.concepts.find((c) => c.catalogId === target.catalogId);
  if (!concept.approved) {
    throw new ServerError('Approve this concept on the Concepts tab before building its model.', { status: 400, code: 'WORLD_CONCEPT_NOT_APPROVED' });
  }
  return concept;
}

/** Everything a run needs before it starts: its agent, prompt and images. Throws on any refusal. */
async function prepareRun(project, { kind, target, agent: override, parentRunId, brief, conceptType }) {
  const role = ROLE_FOR_RUN_KIND[kind];
  if (kind === 'concept') {
    const { provider, agent } = await resolveWorldAgent(override || project.roles[role] || null);
    assertRoleCapable(role, provider);
    return { provider, agent, context: null, prompt: await buildConceptDesignPrompt(project, { brief, conceptType }), screenshots: [] };
  }
  requireLinkedConcept(project, target);
  if (kind === 'build') {
    requireApprovedConcept(project, target);
    const { provider, agent } = await resolveWorldAgent(override || project.roles[role] || null);
    assertRoleCapable(role, provider);
    const context = await modelerContext(target.catalogId);
    return { provider, agent, context, prompt: await buildModelerPrompt(context), screenshots: context.images.map((image) => image.path) };
  }
  const parent = kind === 'improve' ? requireReview(project, parentRunId) : null;
  const { provider, agent } = await resolveWorldAgent(override || project.roles[role] || null);
  assertRoleCapable(role, provider);
  const context = await conceptContext(target.catalogId);
  const prompt = kind === 'review' ? buildConceptReviewPrompt(context) : buildConceptImprovePrompt(context, parent.findings || []);
  return { provider, agent, context, prompt, screenshots: kind === 'review' ? context.images.map((image) => image.path) : [] };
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
  if (input.kind === 'build') await refuseBuild(project, input.target);
  const runId = `run-${randomUUID()}`;
  const controller = new AbortController();
  controllers.set(runId, controller);
  active.set(runId, projectId);
  let next;
  try {
    next = await mutateWorldProject(projectId, (current) => ({
      ...current,
      runs: trimWorldRuns([...settleOrphanedRuns(current.runs), {
        id: runId,
        kind: input.kind,
        status: 'running',
        agent: prepared.agent,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        target: input.target || null,
        parentRunId: input.parentRunId || null,
        ...(input.kind === 'concept' ? { brief: input.brief, conceptType: input.conceptType || null } : {}),
        // The exact text sent, kept with the run (unattended work records its input).
        prompt: prepared.prompt,
        images: prepared.screenshots.length ? prepared.context.images.map(({ label, mediaKey }) => ({ label, mediaKey })) : [],
      }]),
    }));
  } catch (error) {
    controllers.delete(runId);
    active.delete(runId);
    throw error;
  }
  setImmediate(() => {
    void active.run(runId, () => executeRun(projectId, runId, input, prepared, controller.signal))
      .catch((error) => console.log(`⚠️ World Builder run ${runId} bookkeeping failed: ${error.message}`));
  });
  return next;
}

/** A build needs Trusted local Blender and no other build of the same concept running. */
async function refuseBuild(project, target) {
  const running = settleOrphanedRuns(project.runs).some((run) => run.kind === 'build' && run.status === 'running' && run.target?.catalogId === target?.catalogId);
  if (running) throw new ServerError('This concept is already building. Stop that run or wait for it to finish.', { status: 409, code: 'WORLD_BUILD_RUNNING' });
  const { requireBlenderModelTool } = await import('../blenderModels/driver.js');
  await requireBlenderModelTool();
}

/** The run's agent answer as text. */
async function promptAgent({ provider, agent, screenshots }, prompt, { source, predicate }, signal) {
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
    timeout: Math.max(provider.timeout || 0, RUN_TIMEOUT_MS),
  }, signal);
  return result.text;
}

async function askAgent(prepared, { predicate, schema, source }, signal) {
  const text = await promptAgent(prepared, prepared.prompt, { source, predicate }, signal);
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

async function executeBuild(projectId, runId, input, prepared, signal) {
  const catalogId = input.target.catalogId;
  const project = await getWorldProject(projectId);
  const concept = project?.concepts.find((c) => c.catalogId === catalogId) || { catalogId };
  const result = await runAssetBuild({
    concept,
    context: prepared.context,
    prompt: prepared.prompt,
    ask: (prompt) => promptAgent(prepared, prompt, { source: 'world-builder-build' }, signal),
    record: (patch) => patchRun(projectId, runId, patch),
    // Kept on the concept at once, so a failed build's workspace is reused by the next.
    onModel: (blenderModelId) => patchRun(projectId, runId, { blenderModelId }, withConcept(catalogId, { blenderModelId })),
    signal,
  });
  await finishRun(projectId, runId, { status: 'complete', ...result }, withConcept(catalogId, { blenderModelId: result.blenderModelId, modelBuildId: runId }));
}

async function executeRun(projectId, runId, input, prepared, signal) {
  try {
    if (input.kind === 'build') {
      await executeBuild(projectId, runId, input, prepared, signal);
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
    await finishRun(projectId, runId, canceled ? { status: 'canceled', error: null } : { status: 'failed', error: cleanError(error) });
  } finally {
    controllers.delete(runId);
    active.delete(runId);
  }
}

/** Stop a run. A run left marking itself running after a restart is closed as canceled. */
export async function cancelWorldRun(projectId, runId) {
  const project = await requireProject(projectId);
  const run = project.runs.find((r) => r.id === runId);
  if (!run) throw new ServerError('Run not found', { status: 404, code: 'NOT_FOUND' });
  const controller = controllers.get(runId);
  if (controller) {
    controller.abort();
    return project;
  }
  if (run.status !== 'running') return project;
  return mutateWorldProject(projectId, (current) => ({
    ...current,
    runs: current.runs.map((r) => (r.id === runId ? { ...r, status: 'canceled', finishedAt: new Date().toISOString() } : r)),
  }));
}

/** Review a finished run's target again, with the reviewer role or another agent. */
export async function followUpWorldRun(projectId, runId, { agent } = {}) {
  const project = await requireProject(projectId);
  const run = project.runs.find((r) => r.id === runId);
  if (!run) throw new ServerError('Run not found', { status: 404, code: 'NOT_FOUND' });
  if (!run.target) throw new ServerError('Only a run on a concept can be reviewed again.', { status: 400, code: 'WORLD_RUN_NO_TARGET' });
  return startWorldRun(projectId, { kind: 'review', target: run.target, agent, parentRunId: run.id });
}

export const __testing = { controllers };
