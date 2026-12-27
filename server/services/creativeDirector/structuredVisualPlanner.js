/** Image/video commission planning is a data-only completion, not a CoS agent. */
import { randomUUID } from 'node:crypto';
import { z } from '../../lib/schema/index.js';
import { ServerError } from '../../lib/errorHandler.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import { isLocalOnlyModel, LOCAL_ONLY_RUN } from '../../lib/provider/localOnlyModel.js';
import { creativeDirectorPlanSchema } from '../../lib/creative/creativeDirectorValidation.js';
import { getProject, recordRun, setPlan, updateProject, updateRun } from './local.js';
import { buildVisualCommissionPlanPrompt } from '../creativeDirectorPrompts.js';
import { resolveSketchWriter } from '../creativeSketches/sketchWriter.js';
import { trackVisualPlanner } from './visualPlannerRuns.js';
import { loadLateBoundService } from '../../lib/lateBoundServices.js';

export async function resolveVisualCommissionWriter(assignment) {
  const writer = await resolveSketchWriter(assignment);
  if (!isToolFreeOneShotProvider(writer.provider)) {
    throw new ServerError('Image and video commissions require an API or a headless model with tools disabled. Choose a compatible provider on the commission, then Resume.', { status: 409, code: 'COMMISSION_VISUAL_WRITER' });
  }
  return writer;
}

function requestShape(project) {
  const { targetAbility, generation } = project.directive.constraints;
  const toolName = targetAbility === 'image' ? 'media_enqueueImageJob' : 'media_enqueueVideoJob';
  const count = targetAbility === 'image' ? (generation?.imageCount ?? 1) : 1;
  if (!Number.isInteger(count) || count < 1 || count > 6) {
    throw new ServerError('Invalid visual commission render count.', { status: 400, code: 'COMMISSION_PLAN_COUNT' });
  }
  const prior = project.plan?.steps || [];
  const completed = prior.filter(step => step.toolName === toolName && step.status === 'done');
  const remaining = count - completed.length;
  if (remaining < 1) throw new ServerError('No missing visual renders to plan.', { status: 409, code: 'COMMISSION_PLAN_COUNT' });
  return { toolName, remaining, completed, prior };
}

/** Refuse every unexpected argument. The model cannot author status, result,
 * dependencies, file paths, paid routes, model IDs, or execution parameters. */
export function parseVisualCommissionPlan(text, project, { supportsNegativePrompt = true } = {}) {
  const { toolName, remaining, completed, prior } = requestShape(project);
  const autoDuration = toolName === 'media_enqueueVideoJob' && project.directive.constraints.generation?.durationMode === 'auto';
  const params = z.object({
    prompt: z.string().trim().min(1).max(16000),
    ...(supportsNegativePrompt ? { negativePrompt: z.string().max(4000).optional() } : {}),
    ...(autoDuration ? { durationSeconds: z.number().positive().max(600) } : {}),
  }).strict();
  const schema = z.object({ renders: z.array(z.object({ toolName: z.literal(toolName), params }).strict()).length(remaining) }).strict();
  const reply = schema.parse(parseLLMJSON(text));
  const used = new Set(prior.map(step => step.stepId));
  const missing = prior.filter(step => step.toolName === toolName && ['pending', 'failed', 'blocked'].includes(step.status));
  let counter = 1;
  const nextId = () => {
    while (used.has(`render-${counter}`)) counter++;
    const id = `render-${counter++}`;
    used.add(id);
    return id;
  };
  return creativeDirectorPlanSchema.parse({
    steps: [...completed, ...reply.renders.map(({ params }, index) => ({
      stepId: missing[index]?.stepId ?? nextId(), toolName, args: { params }, dependsOn: [],
    }))],
  });
}

// Match the durable run to the exact project revision the model saw. The store
// repeats this check under its write lock before committing an accepted plan.
function isCurrentPlanningRun(project, runId) {
  return project?.status === 'planning' && project.runs?.findLast(run => run.kind === 'plan')?.runId === runId
    && project.runs.find(run => run.runId === runId)?.status === 'running';
}

async function retireStaleRun(project, runId) {
  if (project?.runs?.some(run => run.runId === runId && run.status === 'running')) {
    await updateRun(project.id, runId, { status: 'failed', completedAt: new Date().toISOString(), failureReason: 'Planning was stopped or replaced.' });
  }
  return false;
}

export async function runStructuredVisualPlanner(project, assignment, { videoBackend = null, videoModelId = null } = {}) {
  const { id } = project;
  const runId = randomUUID();
  const tracked = trackVisualPlanner(id, runId);
  try {
    await recordRun(id, { kind: 'plan', runId, status: 'running' });
    const fresh = await getProject(id);
    if (tracked.canceled || !isCurrentPlanningRun(fresh, runId)) return retireStaleRun(fresh, runId);
    const [{ runPromptThroughProvider }, { assertTextFitsKnownWindow }, { getActiveTwinBriefing }, { getDomainBudgetStatus, recordDomainUsage }] = await Promise.all([
      import('../promptRunner.js'), import('../promptRunner/windowCheck.js'), import('../digitalTwin/digital-twin-context.js'), import('../domainUsage.js'),
    ]);
    const writer = await resolveVisualCommissionWriter(assignment);
    const { toolName, remaining, prior } = requestShape(fresh);
    const { prompt, supportsNegativePrompt } = await buildVisualCommissionPlanPrompt(fresh, {
      toolName, remaining, videoBackend, videoModelId,
      prior: prior.map(({ toolName, args, status, result }) => ({ toolName, prompt: args?.params?.prompt, status, error: result?.error || result?.reason })),
    });
    const briefing = await getActiveTwinBriefing({ creative: true });
    const sentPrompt = [prompt, briefing].filter(Boolean).join('\n\n');
    await assertTextFitsKnownWindow(writer.provider, writer.model, sentPrompt, 'The visual commission prompt');
    if (!(await getDomainBudgetStatus('cos')).withinBudget) {
      throw new ServerError('The daily creative action budget is exhausted. Resume when the budget resets.', { status: 409, code: 'COMMISSION_PLAN_BUDGET' });
    }
    const beforeCall = await getProject(id);
    if (tracked.canceled || !isCurrentPlanningRun(beforeCall, runId)) return retireStaleRun(beforeCall, runId);
    await recordDomainUsage('cos', { actions: 1 });
    const { text } = await runPromptThroughProvider({
      provider: writer.provider, model: writer.model, effort: writer.effort, prompt: sentPrompt,
      source: 'creative-visual-commission-plan', toolFree: true, allowFallback: false,
      onRunCreated: tracked.onRunCreated,
      beforeExecute: async () => {
        const current = await getProject(id);
        if (tracked.canceled || !isCurrentPlanningRun(current, runId)) {
          throw new ServerError('Visual commission planning was stopped or replaced.', { status: 409, code: 'COMMISSION_PLAN_STOPPED' });
        }
        tracked.admit();
      },
      ...(isLocalOnlyModel(writer.provider, writer.model) ? LOCAL_ONLY_RUN : {}),
    });
    const afterCall = await getProject(id);
    if (tracked.canceled || !isCurrentPlanningRun(afterCall, runId)) return retireStaleRun(afterCall, runId);
    const plan = parseVisualCommissionPlan(text, fresh, { supportsNegativePrompt });
    // Revalidate the commission shape and keep the registry's output/count gate
    // identical to HTTP-authored plans.
    const { getCommissionPlanError } = await loadLateBoundService('creativeToolRegistry');
    const error = getCommissionPlanError(plan, fresh.directive);
    if (error) throw new ServerError(error, { status: 400, code: 'INVALID_COMMISSION_PLAN' });
    await setPlan(id, plan, { expectedPlanningRunId: runId, expectedUpdatedAt: fresh.updatedAt });
    await updateRun(id, runId, { status: 'completed', completedAt: new Date().toISOString() })
      .catch(error => console.log(`⚠️ CD visual planner run settlement failed: ${error.message}`));
    return true;
  } catch (error) {
    const current = await getProject(id).catch(() => null);
    if (tracked.canceled || !isCurrentPlanningRun(current, runId)) return retireStaleRun(current, runId);
    const reason = error?.message || 'The visual planner returned an invalid response.';
    await updateRun(id, runId, { status: 'failed', completedAt: new Date().toISOString(), failureReason: reason })
      .catch(error => console.log(`⚠️ CD visual planner run settlement failed: ${error.message}`));
    // No model output is executed, and no invisible fallback or retry spends another call.
    await updateProject(id, { status: 'paused', failureReason: `${reason} Review the provider or brief, then Resume.` });
    return false;
  } finally {
    tracked.settle();
  }
}
