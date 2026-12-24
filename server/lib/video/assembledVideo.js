/**
 * Recognizes a video PortOS put together itself (a timeline, a music video, a composition) by its model id.
 *
 * No model made it from a prompt: its `prompt` is only a label for the file, so there is nothing to remix.
 * renderCleanup.test.js fails when a renderer's model id is missing here.
 */

const ASSEMBLED_MODEL_IDS = new Set([
  'timeline',
  'music-video', 'music-video-blender', 'music-video-eidoverse', 'music-video-code', 'music-video-document',
  'html-composition', 'code-animation-film', 'code-animation-blender', 'creative-director-composition',
]);

/** @param {{ kind: string, modelId?: string | null }} item a normalized media item, also a compact one */
export const isAssembledVideo = (item) => item.kind === 'video' && ASSEMBLED_MODEL_IDS.has(item.modelId);
