/**
 * Shared FableLoom scene-media request builders.
 *
 * Both the graph-card buttons and the selected-scene editor queue through the
 * page owner. Keeping request composition here makes their image/video prompts
 * identical: the canonical universe/series style preset leads, the scene owns
 * the subject/action, and loom-local direction remains an explicit suffix.
 * The server-side visual-canon compiler owns reference allocation and graph
 * continuity. These builders send authored intent plus the destination tag;
 * they never pre-flatten canon into an untyped browser reference list.
 *
 * The browser sends the scene's own text, the loom's style notes and the
 * camera direction, each listed as a labeled addition (#11317), all from the rule
 * the episode batch also uses (`plannedAssetPrompt`). A linked loom's
 * universe and series style is the compiler's to add (server-side, from the
 * same `universeStylePreset`), so it is not prefixed here; an unlinked loom has
 * no universe style to add.
 */

import {
  asFableLoomRenderPreferences,
  asFableLoomRenderSettings,
  plannedAssetPrompt,
} from '../../../../server/lib/fableLoom/fableLoomProduction.js';

/** The text that an episode batch renders for the same image or clip, which falls back to the scene's prose. */
function sceneText(loom, node, role) {
  const { prompt, promptAdditions } = plannedAssetPrompt(loom, node, { role });
  return { prompt, ...(promptAdditions.length ? { promptAdditions } : {}) };
}

export function buildFableLoomImageRequest({ loom, episodeId, node }) {
  const composed = sceneText(loom, node, 'image');
  const render = asFableLoomRenderSettings(loom?.renderSettings);
  const preferences = asFableLoomRenderPreferences(loom?.renderSettings);
  return {
    ...composed,
    ...((preferences.imageMode || preferences.imageModel)
      ? { mode: preferences.imageMode || 'local' }
      : {}),
    ...(preferences.imageModel ? { modelId: preferences.imageModel } : {}),
    ...(preferences.effort ? { effort: preferences.effort } : {}),
    width: render.width,
    height: render.height,
    fableLoom: { loomId: loom.id, episodeId, nodeId: node.id },
  };
}

/** `backend` is the provider the scene names on screen (useSceneVideo.js), so Auto cannot move between the label and the click. */
export function buildFableLoomVideoRequest({ loom, episodeId, node, backend }) {
  const composed = sceneText(loom, node, 'entry');
  const render = asFableLoomRenderSettings(loom?.renderSettings);
  const preferences = asFableLoomRenderPreferences(loom?.renderSettings);
  return {
    ...composed,
    backend,
    ...(preferences.videoModel ? { modelId: preferences.videoModel } : {}),
    mode: node?.image ? 'image' : 'text',
    ...(node?.image ? { sourceImageFile: node.image } : {}),
    width: render.width,
    height: render.height,
    fableLoom: JSON.stringify({ loomId: loom.id, episodeId, nodeId: node.id }),
  };
}
