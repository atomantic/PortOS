/**
 * Shared snapshot used to reject shot downloads based on unsaved inputs.
 */

import { sceneUsesTake } from './musicVideoLayers.js';
import { resolveSourceTake } from './musicVideoSourceTake.js';
import { songTakeRef } from './musicVideoSongSource.js';

const FIELDS = ['sceneId', 'videoHistoryId', 'startSec', 'endSec', 'sourceTake', 'speedFps', 'offsetFrames', 'reverse', 'mirror', 'loop', 'holdLastFrame', 'shotMode', 'visualLayer', 'frameFit', 'referenceImageId', 'takes', 'camera'];

// Only the takes in use decide the clip, and their wording does not. The open project leaves some prompts out (#25799).
const decisiveTakes = (scene, takes) => (Array.isArray(takes) ? takes : [])
  .filter((take) => sceneUsesTake(scene, take)).map(({ prompt, promptOmitted, ...take }) => take);

// Compare the displayed inputs with the persisted inputs before encoding.
// Source-take in-points are video time; startSec/endSec remain song time.
export function shotDownloadBasis(project, scene) {
  const source = resolveSourceTake(scene, project?.scenes);
  const shot = Object.fromEntries(FIELDS.map((field) => [field, scene?.[field] ?? null]));
  return JSON.stringify({ shot: { ...shot, takes: decisiveTakes(scene, shot.takes) }, source: source && { videoHistoryId: source.videoHistoryId, inSec: source.inSec, outSec: source.outSec, referenceImageId: source.referenceImageId }, trackId: project?.trackId ?? null, ...songTakeRef(project),
    uploadedAudioFilename: project?.uploadedAudioFilename ?? null, audioRevision: project?.audioRevision ?? null, aspect: project?.treatment?.brief?.aspectRatio ?? null });
}

/** Whether a sent (parsed) basis still describes the stored shot. A tab opened before #25799 sends all its takes, prompts included. */
export function matchesShotDownloadBasis(sent, project, scene) {
  if (!sent?.shot) return false;
  return JSON.stringify({ ...sent, shot: { ...sent.shot, takes: decisiveTakes(scene, sent.shot.takes) } }) === shotDownloadBasis(project, scene);
}
