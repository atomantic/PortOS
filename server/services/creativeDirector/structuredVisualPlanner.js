/** Image/video commission planning is a data-only completion, not a CoS agent. */
import { destinationFor, productionReferenceIds } from '../../lib/creative/commissionProduction.js';
import { assertImagePromptsFit, designPrompt, needsOpeningPrompt, parseDesigns, projectDraftInstruction, referenceSteps } from '../creativeCommissions/productionPlan.js';
import { randomUUID } from 'node:crypto';
import { z, ZodError } from '../../lib/schema/index.js';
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
  const references = productionReferenceIds(project.commissionProduction);
  const finals = prior.filter(step => !references.includes(step.stepId));
  const completed = finals.filter(step => step.toolName === toolName && step.status === 'done');
  const remaining = count - completed.length;
  if (remaining < 1) throw new ServerError('No missing visual renders to plan.', { status: 409, code: 'COMMISSION_PLAN_COUNT' });
  return { toolName, remaining, completed, prior, finals };
}

/** Refuse every unexpected argument. The model cannot author status, result,
 * dependencies, file paths, paid routes, model IDs, or execution parameters. */
function parseVisualCommissionReply(text, project, { supportsNegativePrompt = true } = {}) {
  const { toolName, remaining, completed, prior, finals } = requestShape(project);
  const autoDuration = toolName === 'media_enqueueVideoJob' && project.directive.constraints.generation?.durationMode === 'auto';
  const params = z.object({
    prompt: z.string().trim().min(1),
    ...(supportsNegativePrompt ? { negativePrompt: z.string().optional() } : {}),
    ...(autoDuration ? { durationSeconds: z.number().positive().max(600) } : {}),
  }).strict();
  const { draftMax } = destinationFor(project.commissionProduction?.destination) || {};
  const schema = z.object({
    renders: z.array(z.object({ toolName: z.literal(toolName), params }).strict()).length(remaining),
    ...(projectDraftInstruction(project) ? { projectText: (draftMax ? z.string().trim().min(1).max(draftMax) : z.string().trim().min(1))
      .refine(text => !text.includes('[['), { message: 'Project text must be plain prose without production markers.' }) } : {}),
    ...(needsOpeningPrompt(project) ? { openingPrompt: z.string().trim().min(1) } : {}),
  }).strict();
  const reply = schema.parse(parseLLMJSON(text));
  const used = new Set(prior.map(step => step.stepId));
  const missing = finals.filter(step => step.toolName === toolName && ['pending', 'failed', 'blocked'].includes(step.status));
  let counter = 1;
  const nextId = () => {
    while (used.has(`render-${counter}`)) counter++;
    const id = `render-${counter++}`;
    used.add(id);
    return id;
  };
  const references = referenceSteps(project, reply.openingPrompt);
  const dependsOn = references.map(step => step.stepId);
  // Keep completed renders but exclude execution timestamps from the validated plan.
  const kept = [...references, ...completed].map(({ stepId, toolName, args, dependsOn, status, retryCount, result }) =>
    ({ stepId, toolName, args, dependsOn, status, retryCount, result }));
  const plan = creativeDirectorPlanSchema.parse({
    steps: [...kept, ...reply.renders.map(({ params }, index) => ({
      stepId: missing[index]?.stepId ?? nextId(), toolName, args: { params }, dependsOn,
    }))],
  });
  assertImagePromptsFit(project, plan.steps);
  return { plan, projectText: reply.projectText };
}

export function parseVisualCommissionPlan(text, project, options) {
  return parseVisualCommissionReply(text, project, options).plan;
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
    let fresh = await getProject(id);
    if (tracked.canceled || !isCurrentPlanningRun(fresh, runId)) return retireStaleRun(fresh, runId);
    const [{ runPromptThroughProvider }, { assertTextFitsKnownWindow }, { getActiveTwinBriefing }, { getDomainBudgetStatus, recordDomainUsage }] = await Promise.all([
      import('../promptRunner.js'), import('../promptRunner/windowCheck.js'), import('../digitalTwin/digital-twin-context.js'), import('../domainUsage.js'),
    ]);
    const writer = await resolveVisualCommissionWriter(assignment);
    const briefing = await getActiveTwinBriefing({ creative: true });
    const current = async () => {
      const state = await getProject(id);
      if (tracked.canceled || !isCurrentPlanningRun(state, runId) || state.updatedAt !== fresh.updatedAt) {
        throw new ServerError('Visual commission planning was stopped or replaced.', { status: 409, code: 'COMMISSION_PLAN_STOPPED' });
      }
    };
    const complete = async (choice, prompt, source) => {
      const sentPrompt = [prompt, briefing].filter(Boolean).join('\n\n');
      await assertTextFitsKnownWindow(choice.provider, choice.model, sentPrompt, 'The visual commission prompt');
      if (!(await getDomainBudgetStatus('cos')).withinBudget) {
        throw new ServerError('The daily creative action budget is exhausted. Resume when the budget resets.', { status: 409, code: 'COMMISSION_PLAN_BUDGET' });
      }
      await current();
      await recordDomainUsage('cos', { actions: 1 });
      const { text } = await runPromptThroughProvider({
        provider: choice.provider, model: choice.model, effort: choice.effort, prompt: sentPrompt,
        source, toolFree: true, allowFallback: false,
        onRunCreated: tracked.onRunCreated,
        beforeExecute: async () => { await current(); tracked.admit(); },
        ...(isLocalOnlyModel(choice.provider, choice.model) ? LOCAL_ONLY_RUN : {}),
      });
      await current();
      return text;
    };
    const design = designPrompt(fresh);
    if (design) {
      const { commissionDesignPin } = await import('../creativeCommissions/projectControl.js');
      const pin = await commissionDesignPin(fresh.commissionId);
      const designer = pin ? await resolveVisualCommissionWriter(pin) : writer;
      const reply = await complete(designer, design, 'creative-visual-commission-design');
      const subjects = parseDesigns(reply, fresh.commissionProduction);
      fresh = { ...fresh, commissionProduction: { ...fresh.commissionProduction, subjects } };
    }
    const { toolName, remaining, prior } = requestShape(fresh);
    const { prompt, supportsNegativePrompt } = await buildVisualCommissionPlanPrompt(fresh, {
      toolName, remaining, videoBackend, videoModelId,
      prior: prior.map(({ toolName, args, status, result }) => ({ toolName, prompt: args?.params?.prompt, status, error: result?.error || result?.reason })),
    });
    const text = await complete(writer, prompt, 'creative-visual-commission-plan');
    const { plan, projectText } = parseVisualCommissionReply(text, fresh, { supportsNegativePrompt });
    // Revalidate the commission shape and keep the registry's output/count gate
    // identical to HTTP-authored plans.
    const { getCommissionPlanError } = await loadLateBoundService('creativeToolRegistry');
    const error = getCommissionPlanError(plan, fresh.directive, fresh.commissionProduction);
    if (error) throw new ServerError(error, { status: 400, code: 'INVALID_COMMISSION_PLAN' });
    await setPlan(id, plan, {
      expectedPlanningRunId: runId, expectedUpdatedAt: fresh.updatedAt,
      ...(projectText ? { projectText } : {}),
      ...(design ? { designedSubjects: fresh.commissionProduction.subjects } : {}),
    });
    await updateRun(id, runId, { status: 'completed', completedAt: new Date().toISOString() })
      .catch(error => console.log(`⚠️ CD visual planner run settlement failed: ${error.message}`));
    return true;
  } catch (error) {
    const current = await getProject(id).catch(() => null);
    if (tracked.canceled || !isCurrentPlanningRun(current, runId)) return retireStaleRun(current, runId);
    // A schema error's own message is a JSON dump of its issues.
    const reason = error instanceof ZodError
      ? `The planning model's reply was not usable (${error.issues.map(issue => [issue.path.join('.'), issue.message].filter(Boolean).join(': ')).join('; ')}).`
      : error?.message || 'The visual planner returned an invalid response.';
    await updateRun(id, runId, { status: 'failed', completedAt: new Date().toISOString(), failureReason: reason })
      .catch(error => console.log(`⚠️ CD visual planner run settlement failed: ${error.message}`));
    // No model output is executed, and no invisible fallback or retry spends another call.
    await updateProject(id, { status: 'paused', failureReason: `${reason} Review the provider or brief, then Resume.` });
    return false;
  } finally {
    tracked.settle();
  }
}
