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

/** Everything a run needs before it starts: its agent, prompt and images. Throws on any refusal. */
async function prepareRun(project, { kind, target, agent: override, parentRunId, brief, conceptType }) {
  const role = ROLE_FOR_RUN_KIND[kind];
  if (kind === 'concept') {
    const { provider, agent } = await resolveWorldAgent(override || project.roles[role] || null);
    assertRoleCapable(role, provider);
    return { provider, agent, context: null, prompt: await buildConceptDesignPrompt(project, { brief, conceptType }), screenshots: [] };
  }
  requireLinkedConcept(project, target);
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

async function askAgent({ provider, agent, prompt, screenshots }, { predicate, schema, source }, signal) {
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
    responseSchema: predicate,
    timeout: Math.max(provider.timeout || 0, RUN_TIMEOUT_MS),
  }, signal);
  const { value } = extractJson(result.text, { shapePredicate: predicate, skipInnerFence: true });
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('The agent did not answer in the expected format.');
  return parsed.data;
}

const finishRun = (projectId, runId, patch) => mutateWorldProject(projectId, (current) => ({
  ...current,
  runs: current.runs.map((run) => (run.id === runId ? { ...run, ...patch, finishedAt: new Date().toISOString() } : run)),
})).catch((error) => {
  // A project deleted mid-run has nowhere to record the result.
  if (error?.code !== 'NOT_FOUND') throw error;
});

async function executeRun(projectId, runId, input, prepared, signal) {
  try {
    if (input.kind === 'concept') {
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

/** Record the catalog item a concept proposal was saved as. The item must already be in this world. */
export async function saveWorldProposal(projectId, runId, index, { catalogId }) {
  const project = await requireProject(projectId);
  const run = project.runs.find((r) => r.id === runId);
  if (!run || run.kind !== 'concept' || !run.proposals?.[index]) throw new ServerError('Proposal not found', { status: 404, code: 'NOT_FOUND' });
  requireLinkedConcept(project, { catalogId });
  return mutateWorldProject(projectId, (current) => ({
    ...current,
    runs: current.runs.map((r) => (r.id === runId
      ? { ...r, proposals: r.proposals.map((p, i) => (i === index ? { ...p, catalogId } : p)) } : r)),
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
