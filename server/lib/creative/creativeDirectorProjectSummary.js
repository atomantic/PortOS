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

export function summarizeCreativeDirectorProject({ treatment, plan, runs: _runs, ...project }) {
  const scenes = Array.isArray(treatment?.scenes) ? treatment.scenes : [];
  return {
    ...project,
    hasTreatment: Boolean(treatment),
    sceneCount: scenes.length,
    acceptedSceneCount: scenes.filter(scene => scene?.status === 'accepted').length,
    renderPreview: selectProjectRenderPreview(scenes, plan),
  };
}
