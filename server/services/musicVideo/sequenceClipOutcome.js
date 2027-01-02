/**
 * What the two sequence-clip completion hooks (whole-clip takes and the split
 * onto cutaway scenes) share: reading the job's clip, recording a failure on
 * every covered shot and announcing the filed takes. Filing stays in each hook.
 */

import { recordSceneFailure } from './projects/projects.js';
import { musicVideoEvents } from './events.js';

export const sequenceClipResult = (job) => {
  const videoHistoryId = (typeof job.result?.generationId === 'string' && job.result.generationId)
    || (typeof job.id === 'string' ? job.id : null);
  return videoHistoryId ? { videoHistoryId } : null;
};

export async function recordSequenceFailure(projectId, shots, error) {
  for (const { sceneId } of shots) {
    const scene = await recordSceneFailure(projectId, sceneId, { lane: 'video', error }).catch((err) => {
      console.log(`⚠️ music-video sequence failure not recorded on ${projectId.slice(0, 8)}/${sceneId}: ${err.message}`);
      return null;
    });
    if (scene) musicVideoEvents.emit('scene-failure', { projectId, sceneId, lastFailure: scene.lastFailure ?? null });
  }
}

export function emitSequenceTakes(projectId, { project, appended }) {
  for (const { sceneId, take } of appended.filter(Boolean)) {
    const scene = project.scenes.find((s) => s.sceneId === sceneId);
    musicVideoEvents.emit('scene-video', {
      projectId, sceneId, videoHistoryId: scene?.videoHistoryId ?? null, takes: scene?.takes ?? [],
      lastFailure: scene?.lastFailure ?? null, takeId: take?.takeId ?? null,
    });
  }
}
