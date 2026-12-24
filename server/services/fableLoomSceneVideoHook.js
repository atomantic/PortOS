/**
 * FableLoom scene-video attach hook.
 *
 * Video renders always ride the media-job queue. When a queued local render
 * completes after the editor unmounted, this hook still files its history id
 * onto the scene node, matching the durable image attach path.
 */

import { createMediaJobImageHook } from './mediaJobImageHook.js';
import { attachNodePlaybackAsset, attachNodeVideo } from './fableLoom/records.js';

const hook = createMediaJobImageHook({
  label: 'fableloom scene-video',
  initLog: '🎬 FableLoom scene-video hook initialized',
  kind: 'video',
  tagKey: 'fableLoom',
  extractResult: (job) => {
    const videoHistoryId = (typeof job.result?.generationId === 'string' && job.result.generationId)
      || (typeof job.id === 'string' ? job.id : null);
    return videoHistoryId ? { videoHistoryId } : null;
  },
  identify: (tag) => (tag?.loomId && tag.episodeId && tag.nodeId
    ? {
      loomId: tag.loomId,
      episodeId: tag.episodeId,
      nodeId: tag.nodeId,
      role: tag.role || null,
      transitionId: tag.transitionId || null,
      replaces: tag.replaces || null,
    }
    : null),
  serializeKey: ({ loomId }) => loomId,
  // Playback roles and transitions are independent slots; re-renders only
  // supersede another render of the same slot. A scene-button render has no
  // role and fills the same slot as a batch's entry clip.
  sceneKey: ({ loomId, episodeId, nodeId, role, transitionId }) =>
    `${loomId}:${episodeId}:${nodeId}:${role || 'entry'}:${transitionId || ''}`,
  describe: ({ loomId, nodeId }) => `${loomId.slice(0, 13)}/${nodeId.slice(0, 13)}`,
  attach: ({ loomId, episodeId, nodeId, role, transitionId, replaces, videoHistoryId, job }) => {
    const visualConditioning = job.params?.visualConditioning || null;
    if (!role) {
      return attachNodeVideo(loomId, episodeId, nodeId, {
        videoHistoryId,
        ...(visualConditioning ? { visualConditioning } : {}),
      });
    }
    return attachNodePlaybackAsset(loomId, episodeId, nodeId, {
      role,
      videoHistoryId,
      transitionId,
      replaces,
      ...(visualConditioning ? { visualConditioning } : {}),
    });
  },
  onAttached: ({ loomId, nodeId, videoHistoryId }, result) => {
    if (!result) return;
    console.log(`🎬 fableloom scene video ${loomId.slice(0, 13)}/${nodeId.slice(0, 13)} ← ${videoHistoryId}`);
  },
});

export function initFableLoomSceneVideoHook() {
  hook.init();
}

/** Resolves once every finished clip is on its scene. */
export const fableLoomSceneVideosAttached = hook.settled;

// Test-only reset so suites that re-init can do so cleanly.
export const __testing = hook.__testing;
