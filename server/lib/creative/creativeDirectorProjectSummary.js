/** Select compact Creative Director card metadata from a full project. */

// The registry tools a plan step uses to render media. Mirrors
// `VIDEO_RENDER_TOOL_NAME` in server/services/creativeDirector/planAdvance.js;
// both settle with a `{ jobId }` result digest.
const VIDEO_RENDER_TOOL = 'media_enqueueVideoJob';
const IMAGE_RENDER_TOOL = 'media_enqueueImageJob';

const nonEmptyString = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;

/**
 * The jobId of the last `done` step for `toolName` (or null). Last-wins so a
 * multi-render plan resolves to its most recent output — mirrors
 * `lastRenderedVideoJobId` in planAdvance.js.
 */
function lastDoneStepJobId(plan, toolName) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step?.toolName === toolName && step.status === 'done') {
      const jobId = nonEmptyString(step.result?.jobId);
      if (jobId) return jobId;
    }
  }
  return null;
}

/**
 * The last treatment scene carrying a render (or null) as `{ jobId, label }`.
 * Scene numbering follows `order` (SegmentsTab renders `order + 1`), falling
 * back to the array index for a scene missing it.
 */
function lastRenderedScene(scenes) {
  for (let i = scenes.length - 1; i >= 0; i -= 1) {
    const jobId = nonEmptyString(scenes[i]?.renderedJobId);
    if (jobId) {
      const order = Number.isInteger(scenes[i]?.order) ? scenes[i].order : i;
      return { jobId, label: `Scene ${order + 1}` };
    }
  }
  return null;
}

export function selectProjectRenderPreview(scenes, plan) {
  const scene = lastRenderedScene(scenes);
  if (scene) return { kind: 'video', ...scene };

  const videoId = lastDoneStepJobId(plan, VIDEO_RENDER_TOOL);
  if (videoId) return { kind: 'video', jobId: videoId, label: 'Latest render' };

  const imageId = lastDoneStepJobId(plan, IMAGE_RENDER_TOOL);
  return imageId ? { kind: 'image', jobId: imageId, label: 'Produced image' } : null;
}

function summarizeRenderBackend(renderBackend) {
  const video = renderBackend?.video;
  if (!video || typeof video !== 'object' || Array.isArray(video)) return null;
  const mode = nonEmptyString(video.mode);
  const modelId = nonEmptyString(video.modelId);
  if (!mode && !modelId) return null;
  return { video: { ...(mode ? { mode } : {}), ...(modelId ? { modelId } : {}) } };
}

function summarizeMusicBed(musicBed) {
  if (!musicBed || typeof musicBed !== 'object' || Array.isArray(musicBed)) return null;
  const filename = nonEmptyString(musicBed.filename);
  if (!filename) return null;
  return {
    filename,
    durationSec: Number.isFinite(musicBed.durationSec) ? musicBed.durationSec : null,
  };
}

export function summarizeCreativeDirectorProject(project) {
  if (!project || typeof project !== 'object') return null;
  const { treatment, plan } = project;
  const scenes = Array.isArray(treatment?.scenes) ? treatment.scenes : [];
  const hasTreatment = treatment !== undefined ? Boolean(treatment) : Boolean(project.hasTreatment);
  const sceneCount = treatment !== undefined
    ? scenes.length
    : (Number.isInteger(project.sceneCount) ? project.sceneCount : 0);
  const acceptedSceneCount = treatment !== undefined
    ? scenes.filter(scene => scene?.status === 'accepted').length
    : (Number.isInteger(project.acceptedSceneCount) ? project.acceptedSceneCount : 0);
  const renderPreview = project.renderPreview !== undefined
    ? project.renderPreview
    : selectProjectRenderPreview(scenes, plan);
  const hasVideoCut = project.hasVideoCut !== undefined
    ? Boolean(project.hasVideoCut)
    : Boolean(nonEmptyString(project.videoFinalCut?.filename) || nonEmptyString(project.videoRoughCut?.filename));
  const hasVideoComposition = project.hasVideoComposition !== undefined
    ? Boolean(project.hasVideoComposition)
    : Boolean(project.videoDraft?.composition);
  const videoCompositionAccepted = project.videoCompositionAccepted !== undefined
    ? Boolean(project.videoCompositionAccepted)
    : Boolean(project.videoComposition?.accepted);
  const videoCompositionRunning = project.videoCompositionRunning !== undefined
    ? Boolean(project.videoCompositionRunning)
    : Boolean(project.videoComposition?.running);

  return {
    id: project.id ?? null,
    name: project.name ?? null,
    status: project.status ?? null,
    workspace: nonEmptyString(project.workspace),
    createdAt: project.createdAt ?? null,
    updatedAt: project.updatedAt ?? null,
    aspectRatio: project.aspectRatio ?? null,
    quality: project.quality ?? null,
    modelId: project.modelId ?? null,
    targetDurationSeconds: Number.isFinite(project.targetDurationSeconds) ? project.targetDurationSeconds : null,
    startingImageFile: project.startingImageFile ?? null,
    finalVideoId: project.finalVideoId ?? null,
    failureReason: project.failureReason ?? null,
    commissionId: project.commissionId ?? null,
    renderBackend: summarizeRenderBackend(project.renderBackend),
    musicBed: summarizeMusicBed(project.musicBed),
    hasTreatment,
    sceneCount,
    acceptedSceneCount,
    renderPreview,
    hasVideoCut,
    hasVideoComposition,
    videoCompositionAccepted,
    videoCompositionRunning,
  };
}
