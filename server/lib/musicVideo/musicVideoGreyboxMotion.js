/** The same bounded two-pose frame plan powers the shot editor and the local export. */

import { DEFAULT_FOCAL_LENGTH_MM } from '../greybox/greyboxCapture.js';
import { evaluateGreyboxSequence, greyboxSequenceFrames } from '../greybox/greyboxSequenceSampling.js';

export const MOTION_GUIDE_FPS = 24;
export const MOTION_GUIDE_MIN_DURATION = 0.25;
export const MOTION_GUIDE_MAX_DURATION = 12;
export const MOTION_GUIDE_PRIMITIVES_ONLY = 'Motion guides support primitive greybox layouts only. Choose a Place without a GLB model.';

export const motionGuideAspect = (project) => project?.treatment?.brief?.aspectRatio || '16:9';

export function motionGuidePlan(scene, { startShotId, endShotId, anchorTrack, durationSec, fps = MOTION_GUIDE_FPS }, aspect) {
  const start = scene.shots?.find((shot) => shot.id === startShotId);
  const end = scene.shots?.find((shot) => shot.id === endShotId);
  if (!start || !end || scene.source === 'glb' || !Number.isFinite(durationSec)
    || durationSec < MOTION_GUIDE_MIN_DURATION || durationSec > MOTION_GUIDE_MAX_DURATION) return null;
  const anchor = anchorTrack && scene.anchors?.find((entry) => entry.id === anchorTrack.anchorId && entry.kind === 'figure');
  if (anchorTrack && !anchor) return null;
  const frameCount = Math.ceil(durationSec * fps - 1e-8);
  const lastTime = (frameCount - 1) / fps;
  const cameraKey = ({ position, target, focalLengthMm = DEFAULT_FOCAL_LENGTH_MM }, timeSec) => ({ position, target, focalLengthMm, timeSec });
  // Keep one cast list through the clip. A figure explicitly blocked by this
  // guide is visible whenever it is in frame, including in a camera with no cast.
  const figures = new Map([...(end.figures || []), ...(start.figures || [])].map((figure) => [figure.anchorId, figure]));
  if (anchor && !figures.has(anchor.id)) figures.set(anchor.id, { anchorId: anchor.id });
  const camera = { ...start, figures: [...figures.values()] };
  const facing = anchor?.facingDegrees ?? 0;
  const turn = anchorTrack && ((anchorTrack.endFacingDegrees - facing) % 360 + 540) % 360 - 180;
  return {
    aspect,
    sequence: {
      scene: { ...scene, shots: [camera], anchors: scene.anchors || [] },
      durationSec: frameCount / fps,
      fps,
      shots: [{ shotId: camera.id, startSec: 0, endSec: frameCount / fps, keys: [cameraKey(start, 0), cameraKey(end, lastTime)] }],
      anchorTracks: anchor ? [{ anchorId: anchor.id, keys: [
        { timeSec: 0, position: anchor.position, facingDegrees: facing },
        { timeSec: lastTime, position: anchorTrack.endPosition, facingDegrees: facing + turn },
      ] }] : [],
    },
  };
}

export function motionGuideFrames(plan) {
  return greyboxSequenceFrames(plan.sequence);
}

export function sampleMotionGuide(plan, frame) {
  const { scene, shot } = evaluateGreyboxSequence(plan.sequence, frame.clipId, frame.timeSec);
  return { scene, shot: { ...shot, aspect: plan.aspect, captureLongEdge: 640 } };
}
