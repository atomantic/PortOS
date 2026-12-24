/** Explicit Video authorization and bounded receipts on the existing project store. */
import { randomUUID } from 'crypto';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isMediaAdmissionRefusal } from '../mediaJobQueue/admission.js';
import { creativeDirectorVideoLimitsSchema } from '../../lib/creative/creativeDirectorValidation.js';
import { isUncertainRenderError } from '../../lib/provider/remoteMediaJobPoll.js';
import { assertVideoOwner } from '../../lib/creative/creativeDirectorVideoReview.js';
import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_DEFAULT_TEXT_VIDEO_MODEL, coerceFalVideoSeconds, estimateFalVideoCostUsd, getFalVideoModel } from '../../lib/falVideoModels.js';
import { GEMINI_OMNI_WEB_MODEL, GEMINI_WEB_ASPECTS } from '../../lib/geminiWebVideo.js';

const ACTIVE = new Set(['planning', 'rendering', 'stitching']);
const isMediaAttempt = attempt => ['clip', 'audio'].includes(attempt.kind);
const LIVE_ATTEMPTS = new Set(['submitting', 'queued', 'running', 'uncertain']);
const now = () => new Date().toISOString();

export function videoConfigurationRevision(project) {
  return canonicalSnapshotChecksum(Object.fromEntries([...(project.voiceOverLines?.length ? ['voiceOverLines'] : []), 'userStory', 'styleSpec', 'cast', 'targetDurationSeconds',
    'aspectRatio', 'quality', 'modelId', 'renderBackend', 'modelOverrides', 'videoDraft', 'startingImageFile',
    // Keep the legacy field in this persisted hash for compatibility with
    // executions authorized by older releases; Video rendering itself reads
    // videoDraft.audio / the frozen execution choice instead.
    'disableAudio', 'autoAcceptScenes', 'directive'].map(key => [key, project[key] ?? null])));
}

/** Frozen choices contain identifiers only; credentials always stay in Settings. */
export function effectiveVideoProject(project) {
  const choices = project.videoExecution?.choices;
  if (project.workspace !== 'video' || !choices) return project;
  return { ...project, renderBackend: { ...project.renderBackend, video: choices.video },
    modelId: choices.video.modelId || project.modelId,
    modelOverrides: { ...project.modelOverrides, treatment: choices.treatment, plan: choices.plan,
      ...(choices.evaluation.type === 'api' ? { evaluation: choices.evaluation } : {}) } };
}

/**
 * Catalog price of one fal clip, billed on the length the catalog coerces the
 * request to. Null (unknown) for an uncurated model id or any other backend.
 */
function falClipCostUsd({ modelId, seconds, params = {} }) {
  const cost = estimateFalVideoCostUsd({ modelId, seconds, resolution: params.resolution,
    width: params.width, height: params.height, generateAudio: params.generateAudio === true });
  return cost === null || cost === undefined ? null : cost;
}

const falModelFor = (modelId, hasSourceImage) => modelId || (hasSourceImage ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL);

/**
 * Preview total for a fal pin: one estimate per treatment scene, or — before a
 * treatment exists — the target length cut into clips of the model's default
 * length. Null when any clip is unpriceable.
 */
function estimateFalProjectCostUsd(project, video) {
  const modelId = falModelFor(video.modelId, Boolean(project.startingImageFile));
  const model = getFalVideoModel(modelId);
  if (!model) return null;
  const scenes = project.treatment?.scenes || [];
  const seconds = scenes.length ? scenes.map(scene => scene.durationSeconds)
    : Array.from({ length: Math.max(1, Math.ceil((Number(project.targetDurationSeconds) || 0) / (coerceFalVideoSeconds(model, null) || 1))) }, () => null);
  const costs = seconds.map(value => falClipCostUsd({ modelId, seconds: value }));
  return costs.some(cost => cost === null) ? null : Math.round(costs.reduce((sum, cost) => sum + cost, 0) * 1e4) / 1e4;
}

async function resolveVideoChoice(project, settings, pin) {
  const video = { mode: pin.mode, modelId: pin.modelId || (pin.mode === 'local' ? project.modelId : null) || null };
  if (pin.mode === 'reactor') {
    const { REACTOR_MODEL_ID } = await import('../videoGen/reactor.js');
    video.modelDescription = REACTOR_MODEL_ID;
    return video;
  }
  if (pin.mode === 'fal' && !pin.modelId) {
    const { FAL_DEFAULT_TEXT_MODEL, FAL_DEFAULT_IMAGE_MODEL } = await import('../videoGen/fal.js');
    video.modelDescription = `${FAL_DEFAULT_TEXT_MODEL} (text) / ${FAL_DEFAULT_IMAGE_MODEL} (image)`;
    return video;
  }
  // Every clip of the run would be refused at enqueue (videoGen/backendPin.js), so say it before Start.
  if (pin.mode === 'gemini' && !GEMINI_WEB_ASPECTS.includes(project.aspectRatio)) {
    throw new ServerError(`Gemini renders ${GEMINI_WEB_ASPECTS.join(' or ')} only. Change the aspect ratio or the production backend before Start.`, { status: 409, code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED' });
  }
  if (pin.mode !== 'local') return video;
  if (!settings.imageGen?.local?.pythonPath) throw new ServerError('Configure the local video runtime in Settings, or select a cloud backend.', { status: 409, code: 'VIDEO_BACKEND_UNAVAILABLE' });
  const { resolveVideoModelSelection } = await import('../videoGen/modelSelection.js');
  const { isHardwareCompatible, hardwareUnavailableReason } = await import('../../lib/systemCapabilities.js');
  const selected = await resolveVideoModelSelection(video.modelId || undefined);
  if (!selected.model) throw new ServerError('Select an installed local video model in Settings.', { status: 409, code: 'VIDEO_BACKEND_UNAVAILABLE' });
  if (!isHardwareCompatible(selected.model.hardwareCompatibility)) {
    throw new ServerError(hardwareUnavailableReason('Selected video model', selected.model.hardwareCompatibility), { status: 409, code: 'MODEL_HARDWARE_UNAVAILABLE' });
  }
  video.modelId = selected.modelId;
  return video;
}

async function resolveAgentChoice(kind, project) {
  const { getStageAssignment } = await import('./agentBridge.js');
  const { resolveAgentProviderAndModel } = await import('../agent/agentProviderResolution.js');
  const assignment = await getStageAssignment(kind, project);
  const resolved = await resolveAgentProviderAndModel({ description: 'Video production planning', metadata: assignment });
  if (!resolved.ok || (assignment.providerId && assignment.providerId !== resolved.provider?.id)) {
    throw new ServerError(resolved.error || `The selected ${kind} provider is unavailable. Change Models or Settings before Start.`, { status: 409, code: 'VIDEO_AGENT_UNAVAILABLE' });
  }
  return { type: 'agent', providerId: resolved.provider.id, model: resolved.selectedModel, ...(assignment.effort ? { effort: assignment.effort } : {}) };
}

async function resolveEvaluationChoice(project, settings) {
  const { resolveVisionEvalTarget } = await import('./sceneEvaluator.js');
  const vision = await resolveVisionEvalTarget(project);
  const explicitEval = project.modelOverrides?.evaluation?.providerId || settings.creativeDirector?.evaluation?.providerId;
  if (explicitEval && vision?.provider.id !== explicitEval) {
    throw new ServerError('The selected evaluation provider is unavailable. Change Models or Settings before Start.', { status: 409, code: 'VIDEO_AGENT_UNAVAILABLE' });
  }
  if (vision) return { type: 'api', providerId: vision.provider.id, model: vision.model || vision.provider.defaultModel || null };
  return resolveAgentChoice('evaluate', project);
}

async function resolveChoices(project) {
  project = { ...project, videoExecution: null };
  const { getSettings } = await import('../settings.js');
  const { resolveVideoBackendPin } = await import('../videoGen/backendPin.js');
  const { hasConfiguredMediaRoute } = await import('../federatedMedia/defaultRouting.js');
  const settings = await getSettings();
  const pin = resolveVideoBackendPin(project, settings);
  if (await hasConfiguredMediaRoute('video')) {
    throw new ServerError('A standing video route would change the reviewed backend. Disable it in Settings before Start.', { status: 409, code: 'VIDEO_ROUTE_CHANGED' });
  }
  const video = await resolveVideoChoice(project, settings, pin);
  const treatment = await resolveAgentChoice('treatment', project);
  const plan = await resolveAgentChoice('plan', project);
  const evaluation = await resolveEvaluationChoice(project, settings);
  const { resolveVideoAudioChoice } = await import('./videoAudio.js');
  if (project.videoDraft?.composition && (project.videoDraft.audio?.mode || 'native') === 'native') {
    throw new ServerError('Composition needs a soundtrack or silent audio. Change the saved audio mode before Start.', { status: 409, code: 'VIDEO_COMPOSITION_AUDIO' });
  }
  const audio = await resolveVideoAudioChoice(project);
  return { video, treatment, plan, evaluation, audio,
    costEstimateUsd: pin.mode === 'fal' ? estimateFalProjectCostUsd(project, video) : null };
}

async function previewExecution(project) {
  const execution = project.videoExecution || null;
  if (!execution?.blocker || project.workspace !== 'video') return execution;
  const { isAudioDisabledBackendBlocker, videoAudioIsDisabled } = await import('./videoAudio.js');
  // A failed render can leave its blocker persisted after the operator edits
  // the draft back to native audio. Do not keep showing an error that the
  // current Video contract cannot produce; a new Start/Resume clears it.
  if (isAudioDisabledBackendBlocker(execution.blocker) && !videoAudioIsDisabled(project, { includeExecution: false })) {
    return { ...execution, blocker: null };
  }
  return execution;
}

export async function getVideoExecutionPreview(projectId) {
  const { getProject } = await import('./local.js');
  const { getInstanceId } = await import('../instanceIdentity.js');
  const project = await getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const owner = await getInstanceId();
  const canStart = project.workspace === 'video' && !project.videoReplica && project.videoOwnerInstanceId === owner;
  const blockers = [];
  if (!canStart) blockers.push('Start is available only on the owning install.');
  if (!project.userStory?.trim()) blockers.push('Add a production brief before Start.');
  const choices = canStart ? await resolveChoices(project).catch(error => { blockers.push(error.message); return null; }) : null;
  const { assertVideoSourcesAvailable } = await import('./videoSources.js');
  if (canStart) await assertVideoSourcesAvailable(project).catch(error => blockers.push(error.message));
  const execution = await previewExecution(project);
  const inputRevision = videoConfigurationRevision(project);
  return { canStart: canStart && blockers.length === 0, blockers, choices,
    inputRevision,
    configurationRevision: canonicalSnapshotChecksum({ input: inputRevision, choices }),
    limits: creativeDirectorVideoLimitsSchema.parse(project.videoExecution?.limits || {}),
    execution,
    costNotice: choices?.costEstimateUsd != null
      ? 'Estimated from the fal.ai price catalog; balances are unknown. A dollar cap bounds clip spend only (a clip that would exceed it is refused); agent calls are bounded by the agent-call limit, not counted in dollars.'
      : 'Provider prices and balances are unknown. Clip and agent-call limits are enforced; a dollar cap blocks calls whose price cannot be bounded.' };
}

async function ownedMutation(projectId, mutate) {
  const { mutateVideoProject } = await import('./local.js');
  const { getInstanceId } = await import('../instanceIdentity.js');
  const owner = await getInstanceId();
  return mutateVideoProject(projectId, project => { assertVideoOwner(project, owner); return mutate(project); });
}

export async function pauseVideoExecution(projectId, reason, { invalidate = false } = {}) {
  const result = await ownedMutation(projectId, project => ({ project: { ...project, status: 'paused', failureReason: reason || null,
    ...(invalidate ? { videoWorkRevision: (project.videoWorkRevision || 0) + 1,
      treatment: project.treatment ? { ...project.treatment, scenes: project.treatment.scenes.map(scene => ({ ...scene, workRevision: (scene.workRevision || 0) + 1 })) } : project.treatment } : {}),
    videoExecution: { ...project.videoExecution, ...(invalidate ? { authorized: false } : {}), blocker: reason || null }, updatedAt: now(),
  }, result: true }));
  if (result.project.videoDraft?.composition) {
    const { cancelVideoComposition } = await import('./videoComposition.js');
    cancelVideoComposition(projectId);
  }
  return result;
}

function isJobSubmissionUncertain(job) {
  if (!job) return true;
  const submissionUncertain = job.params?.videoProduction?.submissionUncertain;
  if (submissionUncertain === true) return true;
  return submissionUncertain !== false && isUncertainRenderError(job.error);
}

function reconcileAttempt(attempt, { jobs, tasks, restarting, retryAttemptIds }) {
  if (!LIVE_ATTEMPTS.has(attempt.status)) return attempt;
  if (!isMediaAttempt(attempt)) {
    const task = attempt.taskId ? tasks.get(attempt.taskId) : null;
    const ended = restarting || (Boolean(attempt.taskId) && (!task || ['blocked', 'completed', 'failed'].includes(task.status)));
    return ended ? { ...attempt, status: 'failed' } : attempt;
  }
  const job = jobs.find(entry => entry.id === attempt.jobId || entry.params?.videoProduction?.attemptId === attempt.id);
  if (job?.status === 'completed') return { ...attempt, jobId: job.id, status: 'completed' };
  if (job?.status === 'queued' || job?.status === 'running') return { ...attempt, jobId: job.id, status: job.status };
  const retried = retryAttemptIds.includes(attempt.id);
  if (isJobSubmissionUncertain(job) && !retried) return { ...attempt, jobId: job?.id || attempt.jobId, status: 'uncertain' };
  return { ...attempt, status: 'failed', explicitlyRetriedAt: retried ? now() : undefined };
}

function reconcileScene(scene, reversedAttempts) {
  const receipt = reversedAttempts.find(attempt => attempt.sceneId === scene.sceneId && attempt.workRevision === (scene.workRevision || 0) && attempt.kind === 'clip');
  if (!receipt && scene.status === 'rendering' && !scene.renderedJobId) return { ...scene, status: 'pending' };
  if (receipt?.status === 'completed' && receipt.jobId && !['accepted', 'evaluating'].includes(scene.status)) return { ...scene, renderedJobId: receipt.jobId, status: 'evaluating' };
  if (receipt?.status === 'failed' && ['rendering', 'failed'].includes(scene.status)) return { ...scene, status: 'pending', renderedJobId: null, evaluation: null };
  return scene;
}

function reconcilePlanStep(step, reversedAttempts, productionRevision) {
  const receipt = reversedAttempts.find(attempt => attempt.stepId === step.stepId && attempt.productionRevision === productionRevision);
  if (receipt?.status === 'completed' && receipt.jobId) return { ...step, status: 'done', result: { jobId: receipt.jobId } };
  if (receipt?.status === 'failed' && ['running', 'failed', 'blocked'].includes(step.status)) return { ...step, status: 'pending' };
  return step;
}

/** Reload queue receipts before deciding whether an explicit resume may submit. No provider call. */
export async function reconcileVideoExecution(projectId, { restarting = false, retryAttemptIds = [] } = {}) {
  const { listJobs } = await import('../mediaJobQueue/index.js');
  const jobs = listJobs();
  const { getProject } = await import('./local.js');
  const snapshot = await getProject(projectId);
  const tasks = new Map();
  if (!restarting) {
    const liveAgents = (snapshot?.videoExecution?.attempts || []).filter(attempt => !isMediaAttempt(attempt) && LIVE_ATTEMPTS.has(attempt.status) && attempt.taskId);
    if (liveAgents.length) {
      const { getTaskById } = await import('../cos/cosTaskStore.js');
      for (const attempt of liveAgents) tasks.set(attempt.taskId, await getTaskById(attempt.taskId));
    }
  }
  return ownedMutation(projectId, project => {
    const attempts = (project.videoExecution?.attempts || []).map(attempt => reconcileAttempt(attempt, { jobs, tasks, restarting, retryAttemptIds }));
    const reversedAttempts = [...attempts].reverse();
    const retiredTaskIds = new Set(attempts.filter(attempt => !isMediaAttempt(attempt) && attempt.status === 'failed').map(attempt => attempt.taskId).filter(Boolean));
    const runs = (project.runs || []).map(run => (retiredTaskIds.has(run.taskId) && run.status === 'running' ? { ...run, status: 'failed', failureReason: 'Provider task ended before resume' } : run));
    const scenes = project.treatment?.scenes?.map(scene => reconcileScene(scene, reversedAttempts));
    const productionRevision = project.videoWorkRevision || 0;
    const steps = project.plan?.steps?.map(step => reconcilePlanStep(step, reversedAttempts, productionRevision));
    const blocked = attempts.some(attempt => attempt.status === 'uncertain');
    const blocker = blocked
      ? 'A previous submission is uncertain. Reconcile its job or explicitly authorize retry; it may charge again.'
      : restarting ? 'Restart paused production. Review the saved jobs and Resume to continue.' : null;
    return { project: { ...project, runs, ...(steps ? { plan: { ...project.plan, steps } } : {}), ...(scenes ? { treatment: { ...project.treatment, scenes } } : {}),
      ...(restarting || blocked ? { status: 'paused' } : {}),
      ...(restarting && project.videoComposition?.running ? { videoComposition: { ...project.videoComposition, running: null } } : {}),
      videoExecution: { ...project.videoExecution, attempts, ...(restarting ? { authorized: false } : {}), blocker }, updatedAt: now() },
      result: { uncertain: blocked, live: attempts.some(attempt => ['queued', 'running', 'submitting'].includes(attempt.status)) } };
  });
}

export async function startVideoExecution(projectId, input) {
  const preview = await getVideoExecutionPreview(projectId);
  if (preview.configurationRevision !== input.configurationRevision) throw new ServerError('Production choices changed. Refresh before Start.', { status: 409, code: 'VIDEO_START_STALE' });
  if (!preview.canStart) throw new ServerError(preview.blockers.join(' '), { status: 409, code: 'VIDEO_START_BLOCKED' });
  const limits = creativeDirectorVideoLimitsSchema.parse(input.limits);
  if (limits.spendCapUsd !== null && preview.choices.costEstimateUsd === null) throw new ServerError('This provider has no enforceable dollar estimate. Remove the dollar cap to use clip/call bounds, or choose a provider with bounded pricing.', { status: 409, code: 'VIDEO_COST_UNKNOWN' });
  const reconciled = await reconcileVideoExecution(projectId, { retryAttemptIds: input.retryAttemptIds });
  if (reconciled.result.uncertain) throw new ServerError(reconciled.project.videoExecution.blocker, { status: 409, code: 'VIDEO_SUBMISSION_UNCERTAIN' });
  const { project, result } = await ownedMutation(projectId, current => {
    if (current.videoExecution?.authorized && ACTIVE.has(current.status)) return { project: current, result: false, skipPersist: true };
    if (videoConfigurationRevision(current) !== preview.inputRevision) throw new ServerError('Production changed during Start. Refresh and try again.', { status: 409, code: 'VIDEO_START_STALE' });
    const execution = current.videoExecution || {};
    return { project: { ...current, status: current.treatment ? 'rendering' : 'planning', failureReason: null,
      // Resume retries terminal failures while preserving attempt receipts and
      // counters, so changing limits never erases previously consumed budget.
      ...(current.treatment ? { treatment: { ...current.treatment, scenes: (current.treatment.scenes || []).map(scene =>
        scene.status === 'failed' ? { ...scene, status: 'pending', renderedJobId: null, evaluation: null } : scene) } } : {}),
      videoExecution: { ...execution, id: execution.id || randomUUID(), authorized: true, authorizedAt: now(),
        inputRevision: videoConfigurationRevision(current), configurationRevision: input.configurationRevision,
        choices: preview.choices, limits, attempts: execution.attempts || [], blocker: null }, updatedAt: now(),
    }, result: true };
  });
  if (result) {
    const { startCreativeDirectorProject } = await import('./completionHook.js');
    startCreativeDirectorProject(projectId).catch(error => pauseVideoExecution(projectId, error.message).catch(() => {}));
  }
  return project;
}

function sceneWorkRevision(project, sceneId) {
  return project.treatment?.scenes?.find(scene => scene.sceneId === sceneId)?.workRevision || 0;
}

function findMediaSpendBlocker(attempts, limits, details) {
  if (limits.spendCapUsd === null || !isMediaAttempt(details)) return null;
  // Only media is metered against the dollar cap; agent calls stay bounded by
  // maxAgentCalls. A clip is charged its catalog estimate, and every earlier
  // attempt counts as spent (a failed one may still have billed).
  const cost = details.kind === 'clip' ? details.costUsd : null;
  if (typeof cost !== 'number') return 'The next call has unknown cost and cannot fit an enforceable dollar cap.';
  const spent = attempts.reduce((sum, attempt) => sum + (attempt.costUsd || 0), 0);
  if (spent + cost > limits.spendCapUsd + 1e-9) return 'The next clip would exceed the dollar cap. Review limits before Resume.';
  return null;
}

function findAttemptBlocker(project, execution, details) {
  if (execution.inputRevision !== videoConfigurationRevision(project)) {
    return 'Production settings changed. Review the new choices and Resume.';
  }
  const attempts = execution.attempts || [];
  const limits = execution.limits;
  if (details.kind === 'clip') {
    if (attempts.filter(attempt => attempt.kind === 'clip').length >= limits.maxClips) {
      return 'The clip limit is exhausted. Review limits before Resume.';
    }
    if (attempts.filter(attempt => attempt.key === details.key).length > limits.maxRetries) {
      return 'The retry limit for this shot is exhausted. Review limits before Resume.';
    }
    return findMediaSpendBlocker(attempts, limits, details);
  }
  if (details.kind === 'audio') {
    const audioAttempts = attempts.filter(attempt => attempt.kind === 'audio' && attempt.notSubmitted !== true);
    if (audioAttempts.length >= (limits.maxAudioJobs ?? 1)
        || audioAttempts.filter(attempt => attempt.key === details.key).length > limits.maxRetries) {
      return 'The audio job limit is exhausted. Review limits before Resume.';
    }
    return findMediaSpendBlocker(attempts, limits, details);
  }
  if (attempts.filter(attempt => !isMediaAttempt(attempt)).length >= limits.maxAgentCalls) {
    return 'The agent-call limit is exhausted. Review limits before Resume.';
  }
  if (details.kind === 'plan' && attempts.filter(attempt => attempt.kind === 'plan').length > limits.maxReplans) {
    return 'The replan limit is exhausted. Review limits before Resume.';
  }
  return null;
}

function isAttemptAuthorized(project, attempt, options = {}) {
  const execution = project.videoExecution;
  if (!execution?.authorized || !ACTIVE.has(project.status) || !attempt || !LIVE_ATTEMPTS.has(attempt.status)) return false;
  if (execution.inputRevision !== videoConfigurationRevision(project)) return false;
  if (attempt.productionRevision !== (project.videoWorkRevision || 0)) return false;
  if (options.jobId && attempt.jobId && attempt.jobId !== options.jobId) return false;
  if (options.checkSceneRevision && attempt.sceneId && attempt.workRevision !== undefined
      && attempt.workRevision !== sceneWorkRevision(project, attempt.sceneId)) return false;
  return true;
}

export async function reserveVideoAttempt(projectId, details) {
  const { result } = await ownedMutation(projectId, project => {
    const execution = project.videoExecution;
    if (!execution?.authorized || !ACTIVE.has(project.status)) return { project, result: null, skipPersist: true };
    if (details.expectedProductionRevision !== undefined && details.expectedProductionRevision !== (project.videoWorkRevision || 0)) return { project, result: null, skipPersist: true };
    if (details.sceneId && details.workRevision !== undefined && details.workRevision !== sceneWorkRevision(project, details.sceneId)) return { project, result: null, skipPersist: true };
    const attempts = execution.attempts || [];
    if (attempts.some(attempt => LIVE_ATTEMPTS.has(attempt.status) && attempt.key === details.key)) return { project, result: null, skipPersist: true };
    const blocker = findAttemptBlocker(project, execution, details);
    if (blocker) return { project: { ...project, status: 'paused', failureReason: blocker, videoExecution: { ...execution, blocker }, updatedAt: now() }, result: null };
    const attempt = { ...details, id: randomUUID(), executionId: execution.id, productionRevision: project.videoWorkRevision || 0, status: 'submitting', at: now() };
    return { project: { ...project, videoExecution: { ...execution, attempts: [...attempts, attempt] }, updatedAt: now() }, result: attempt };
  });
  return result;
}

export async function settleVideoAttempt(projectId, attemptId, patch) {
  return ownedMutation(projectId, project => ({ project: { ...project,
    videoExecution: { ...project.videoExecution, attempts: (project.videoExecution?.attempts || []).map(attempt => attempt.id === attemptId ? { ...attempt, ...patch, status: (patch.status === 'queued' && ['running', 'completed', 'failed', 'canceled'].includes(attempt.status)) || (attempt.status === 'completed' && patch.status !== 'completed') ? attempt.status : patch.status || attempt.status } : attempt) }, updatedAt: now(),
  }, result: true }));
}

/** Checked at the worker boundary, after the queue wait and immediately before provider work. */
export async function assertVideoAttemptDispatch(projectId, attemptId, { jobId } = {}) {
  const { getProject } = await import('./local.js');
  const { getInstanceId } = await import('../instanceIdentity.js');
  const project = await getProject(projectId);
  assertVideoOwner(project, await getInstanceId());
  const execution = project.videoExecution;
  const attempt = execution?.attempts?.find(value => value.id === attemptId);
  if (!isAttemptAuthorized(project, attempt)) {
    throw new ServerError('Video production is paused or changed. Review and Resume before dispatch.', { status: 409, code: 'VIDEO_DISPATCH_BLOCKED' });
  }
  const { assertVideoSourcesAvailable } = await import('./videoSources.js');
  await assertVideoSourcesAvailable(project);
  const effective = effectiveVideoProject(project);
  const { getSettings } = await import('../settings.js');
  const { resolveVideoBackendPin } = await import('../videoGen/backendPin.js');
  resolveVideoBackendPin(effective, await getSettings());
  if (attempt.kind === 'audio') {
    const { resolveVideoAudioChoice } = await import('./videoAudio.js');
    await resolveVideoAudioChoice({ ...project, videoDraft: { ...project.videoDraft, audio: execution.choices.audio } });
  }
  const { hasConfiguredMediaRoute } = await import('../federatedMedia/defaultRouting.js');
  if (await hasConfiguredMediaRoute('video')) throw new ServerError('The standing video route changed the reviewed backend. Review Settings and Resume.', { status: 409, code: 'VIDEO_ROUTE_CHANGED' });
  await ownedMutation(projectId, current => {
    const receipt = current.videoExecution?.attempts?.find(value => value.id === attemptId);
    if (!isAttemptAuthorized(current, receipt, { jobId, checkSceneRevision: true })) {
      throw new ServerError('This queue job has no current Video authorization. Resume through the production.', { status: 409, code: 'VIDEO_DISPATCH_BLOCKED' });
    }
    if (!jobId) return { project: current, result: true, skipPersist: true };
    const attempts = current.videoExecution.attempts.map(value => (value.id === attemptId ? { ...value, jobId, status: 'running' } : value));
    return { project: { ...current, videoExecution: { ...current.videoExecution, attempts } }, result: true };
  });
  return effective;
}

function submittedClipSeconds(params, clip) {
  if (clip) return clip.coerceSeconds(params.duration);
  if (params.mode === 'reactor') return Number(params.seconds);
  if (params.mode === 'gemini') return GEMINI_OMNI_WEB_MODEL.clipSeconds;
  if (['fal', 'grok'].includes(params.mode)) return Number(params.duration);
  return Number(params.numFrames / params.fps);
}

function assertSingleClipBounds(params, seconds, clip) {
  const boundedSeconds = clip ? (params.duration != null ? Number(params.duration) : undefined) : seconds;
  // A local model rounds a 10-second shot up to its next frame count, by less than a second.
  const outOfBounds = boundedSeconds !== undefined && (!Number.isFinite(boundedSeconds) || boundedSeconds < 1 || boundedSeconds >= 11);
  if (Number(params.chunks || 1) !== 1 || Number(params.batchSize || 1) !== 1 || outOfBounds) {
    throw new ServerError('A Video submission must contain one clip of at most 10 seconds.', { status: 409, code: 'VIDEO_PLAN_CLIP_BOUNDS' });
  }
}

async function validateVideoProductionClip(project, { params, sceneId, stepId }) {
  const [{ validateVideoShot }, { videoShotClipOptions }] = await Promise.all([
    import('../../lib/creative/creativeDirectorVideoCompiler.js'), import('../../lib/hostedVideoClipOptions.js'),
  ]);
  const clip = videoShotClipOptions(params, Boolean(params.sourceImagePath));
  const seconds = submittedClipSeconds(params, clip);
  assertSingleClipBounds(params, seconds, clip);
  const shot = sceneId
    ? project.treatment?.scenes?.find(scene => scene.sceneId === sceneId)
    : project.plan?.steps?.find(step => step.stepId === stepId)?.args?.params;
  const durationSeconds = clip ? shot?.durationSeconds ?? params.durationSeconds ?? Number(params.duration) : seconds;
  validateVideoShot(project, { sceneId: sceneId || stepId, prompt: String(params.prompt || ''), durationSeconds }, false, { clip, clipSeconds: seconds });
  return { clip, seconds };
}

export async function enqueueVideoProductionJob(project, { kind = 'video', params, sceneId, stepId, workRevision }) {
  if (kind !== 'video') throw new ServerError('Video plans currently render bounded video clips. Use attached references and the saved audio choice for other media.', { status: 409, code: 'VIDEO_PLAN_TOOL_UNSUPPORTED' });
  const { clip, seconds } = await validateVideoProductionClip(project, { params, sceneId, stepId });
  const { hasConfiguredMediaRoute, enqueueUnattendedMediaJob } = await import('../federatedMedia/defaultRouting.js');
  if (await hasConfiguredMediaRoute(kind)) throw new ServerError('A standing peer route would change the reviewed video backend. Change Settings before Resume.', { status: 409, code: 'VIDEO_ROUTE_CHANGED' });
  const costUsd = params.mode === 'fal'
    ? falClipCostUsd({ modelId: falModelFor(params.modelId, Boolean(params.sourceImagePath)), seconds, params }) : null;
  const attempt = await reserveVideoAttempt(project.id, { kind: 'clip', ...(costUsd !== null ? { costUsd } : {}), key: sceneId ? `scene:${sceneId}` : `step:${stepId}`, sceneId, stepId, workRevision, expectedProductionRevision: project.videoWorkRevision || 0 });
  if (!attempt) return null;
  const marker = { projectId: project.id, attemptId: attempt.id, executionId: attempt.executionId };
  try {
    await assertVideoAttemptDispatch(project.id, attempt.id);
    // Send the chosen catalog length explicitly. In particular, Google and Higgsfield
    // round raw requests to the nearest length, which can be shorter than the shot.
    const clipParams = clip ? { modelId: clip.model.id, duration: seconds } : {};
    const result = await enqueueUnattendedMediaJob({ kind, params: { ...params, ...clipParams, videoProduction: marker },
      owner: sceneId ? `cd:${project.id}:${sceneId}` : `creative-director:${project.id}` });
    await settleVideoAttempt(project.id, attempt.id, { status: 'queued', jobId: result.jobId });
    return { ...result, attemptId: attempt.id };
  } catch (error) {
    // A refused queue admission — a failed snapshot (#8325) or a full queue
    // (#8326) — created no job, so nothing was submitted: as certain a failure
    // as a blocked dispatch, and Resume may retry it without charging twice.
    // (The predicate lives in the queue's light admission module; importing the
    // queue itself would close a static cycle with its dynamic import of us.)
    const uncertain = error.code !== 'VIDEO_DISPATCH_BLOCKED' && !isMediaAdmissionRefusal(error);
    await settleVideoAttempt(project.id, attempt.id, { status: uncertain ? 'uncertain' : 'failed' });
    await pauseVideoExecution(project.id, uncertain ? 'Submission could not be confirmed. Reconcile the queue or explicitly authorize retry; it may charge again.' : error.message);
    throw new ServerError(error.message, { status: 409, code: uncertain ? 'VIDEO_SUBMISSION_UNCERTAIN' : error.code });
  }
}
