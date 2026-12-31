import { authoredFramePromptText } from '../../../../../server/lib/musicVideo/musicVideoShotPrompt.js';
import { musicVideoFrameGenSize } from '../../../../../server/lib/musicVideo/musicVideoAspect.js';
import useModelInputPreview from '../../../hooks/useModelInputPreview.js';
import { previewImagePrompt } from '../../../services/apiImageVideo.js';

/** What a frame render sends, as `ShotRequest` takes it: the actual image backend's prompt preview, with its wrappers and style additions.
 * References are resolved on the server from the shot, the same way the frame render is (#15583).
 * `enabled` false (its panel is hidden) sends no preview request until the panel shows (#16306). */
export function useFrameRequest({ project, scene, slot, referenceImageId = null, instruction = null, includeReferences = true, takeNote = true, houseRules = null, enabled = true, imageTarget = null }) {
  const prompt = instruction ?? authoredFramePromptText(scene, slot);
  const preview = useModelInputPreview(previewImagePrompt, project && {
    prompt, ...musicVideoFrameGenSize(project),
    ...(imageTarget?.mode ? {
      mode: imageTarget.mode,
      ...(imageTarget.modelId ? { modelId: imageTarget.modelId } : {}),
      ...(imageTarget.cloudModel ? { cloudModel: imageTarget.cloudModel } : {}),
    } : {}),
    musicVideo: {
      projectId: project.id, sceneId: scene.sceneId, catalogBasis: project.castAndSets?.catalogCheckin?.basis, compose: true,
      ...(referenceImageId ? { leadImageId: referenceImageId } : {}),
      ...(slot === 'end' ? { slot: 'end' } : {}),
      ...(instruction !== null ? { refine: true } : referenceImageId ? { fromFrame: true } : {}),
      ...(!includeReferences ? { includeReferences: false } : {}),
      ...(!takeNote ? { takeNote: false } : {}),
      ...(houseRules?.on === false ? { houseRules: false } : {}),
    },
  }, { enabled: Boolean(project) && enabled });
  return { prompt, preview, houseRules, onRetry: preview.retry };
}
