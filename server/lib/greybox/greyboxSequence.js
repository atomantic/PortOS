/**
 *  Renderer-independent, absolute-time blocking for offline greybox references.
 *
 * Offline sequence validation, absolute-time anchor/camera sampling and global frame-grid planning for
 * greybox reference exports.
 */
import { z } from '../schema/index.js';
import { greyboxSceneSchema } from './greyboxScene.js';

const time = z.number().finite().min(0).max(3600);
const vec = z.tuple([z.number().finite().min(-1000).max(1000), z.number().finite().min(-1000).max(1000), z.number().finite().min(-1000).max(1000)]);
const anchorKey = z.object({ timeSec: time, position: vec, facingDegrees: z.number().finite().min(-36000).max(36000) }).strict();
const cameraKey = z.object({ timeSec: time, position: vec, target: vec, focalLengthMm: z.number().finite().min(8).max(300) }).strict();

export const greyboxSequenceSchema = z.object({
  version: z.literal(1),
  scene: greyboxSceneSchema,
  durationSec: time.positive(),
  fps: z.number().int().min(1).max(60).default(24),
  anchorTracks: z.array(z.object({ anchorId: z.string(), keys: z.array(anchorKey).min(1).max(2000) }).strict()).max(80).default([]),
  shots: z.array(z.object({ id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/).optional(), shotId: z.string(), startSec: time, endSec: time, keys: z.array(cameraKey).min(1).max(2000).optional() }).strict()).min(1).max(2000),
}).strict().superRefine((plan, ctx) => {
  const fail = (message) => ctx.addIssue({ code: 'custom', message });
  if (plan.scene.source !== 'spec') fail('Sequence capture currently supports primitive layouts only; GLB sequence capture is not available.');
  const used = new Set();
  for (const track of plan.anchorTracks) {
    if (!plan.scene.anchors.some((a) => a.id === track.anchorId)) fail(`Unknown anchor ${track.anchorId}`);
    if (used.has(track.anchorId)) fail(`Duplicate anchor track ${track.anchorId}`);
    used.add(track.anchorId);
  }
  const shotIds = new Set();
  for (const [index, shot] of plan.shots.entries()) {
    if (!plan.scene.shots.some((s) => s.id === shot.shotId)) fail(`Unknown camera ${shot.shotId}`);
    const clipId = shot.id || shot.shotId;
    if (shotIds.has(clipId)) fail(`Duplicate clip id ${clipId}; give each cut a unique id`);
    shotIds.add(clipId);
    if (shot.endSec <= shot.startSec || shot.endSec > plan.durationSec) fail('Shot ranges must have positive duration within the master timeline.');
    if (index && shot.startSec < plan.shots[index - 1].endSec) fail('Shots must be chronological and must not overlap.');
    if (Math.ceil(shot.endSec * plan.fps - 1e-8) <= Math.ceil(shot.startSec * plan.fps - 1e-8)) fail('Every shot must contain at least one output frame.');
  }
  for (const track of [...plan.anchorTracks, ...plan.shots.filter((s) => s.keys)]) {
    track.keys.forEach((key, index) => {
      if (key.timeSec > plan.durationSec || (index && key.timeSec <= track.keys[index - 1].timeSec)) fail('Key times must strictly increase within the master timeline.');
      if (key.target && key.position.every((v, i) => v === key.target[i])) fail('A camera cannot sit on its target.');
    });
  }
});

export { evaluateGreyboxSequence, greyboxSequenceFrames } from './greyboxSequenceSampling.js';
