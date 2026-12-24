/**
 * World scene direction (#25623): how the scene is shot and lit, in
 * src/world.json's `direction`, kept apart from the assets and layout so a
 * change to it never rebuilds a model. Pure.
 *
 * `direction.shots` cut the scene's timeline into directed shots: each starts
 * at its `start` and runs to the next one's (the last to the end), framed by
 * a preset around a subject (a placed asset, followed as the beats move it)
 * or an anchor, with an optional lens and a push in or pull out. Without
 * shots the film cuts itself (sceneCut.js). `direction.lighting` picks a mood
 * preset and adjusts its key, fill and rim lights, color temperature, the
 * sky's strength and lamps standing on placed assets.
 * The scene kit (py/world/kit/layout.py) turns the same data into cameras
 * and lights.
 */
import { z } from '../schema/index.js';
import { sceneAnchorId, sceneSlug } from './sceneBeats.js';

export const LIGHTING_PRESETS = Object.freeze(['daylight', 'warm_desk_lamp', 'dusk', 'noir', 'studio']);
// The first four frame the whole scene; the rest frame a subject or anchor.
export const SHOT_FRAMINGS = Object.freeze(['establishing', 'wide', 'plan', 'hero', 'full', 'medium', 'close_up', 'over_shoulder', 'dolly']);
export const SUBJECT_FRAMINGS = Object.freeze(['full', 'medium', 'close_up', 'over_shoulder', 'dolly']);
export const CAMERA_MOVES = Object.freeze(['static', 'push_in', 'pull_out']);
export const MAX_DIRECTED_SHOTS = 40;
export const MAX_PRACTICALS = 16;
// The shortest directed shot, so every shot keeps at least a few frames.
export const MIN_SHOT_SECONDS = 0.25;

const level = z.number().finite().min(0).max(4);
const kelvin = z.number().finite().min(1500).max(12000);

export const lightingSchema = z.object({
  preset: z.enum(LIGHTING_PRESETS),
  // Multipliers on the preset's key, fill and rim lights (1 keeps the preset).
  key: level.optional(),
  fill: level.optional(),
  rim: level.optional(),
  // The key light's color temperature, in place of the preset's.
  colorTempK: kelvin.optional(),
  worldStrength: z.number().finite().min(0).max(5).optional(),
  // A lamp on a placed asset: a point light just above its top.
  practicals: z.array(z.object({ slug: sceneSlug, watts: z.number().finite().min(0).max(2000).optional(), colorTempK: kelvin.optional() }).strict())
    .max(MAX_PRACTICALS).optional(),
}).strict();

export const directedShotSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
  label: z.string().trim().min(1).max(60),
  start: z.number().finite().min(0).max(3600),
  framing: z.enum(SHOT_FRAMINGS),
  // What the camera frames and follows: a placed asset, else an anchor.
  subject: sceneSlug.optional(),
  anchor: sceneAnchorId.optional(),
  // Over this cast member's shoulder, toward the subject.
  over: sceneSlug.optional(),
  fovDeg: z.number().finite().min(5).max(120).optional(),
  move: z.enum(CAMERA_MOVES).optional(),
}).strict();

export const directionSchema = z.object({
  lighting: lightingSchema.optional(),
  shots: z.array(directedShotSchema).max(MAX_DIRECTED_SHOTS).optional(),
}).strict();

/**
 * The findings `{ severity, code, target, message }` of world.json's direction:
 * shots in time order from 0 and at least MIN_SHOT_SECONDS apart, unique ids,
 * each subject, shoulder and lamp a placed asset, each anchor present, and the
 * subject framings given something to frame.
 */
export function checkDirection(data) {
  const direction = data.direction;
  if (!direction) return [];
  const findings = [];
  const add = (code, target, message, severity = 'error') => findings.push({ severity, code, target, message });
  const assets = new Map(data.assets.map((a) => [a.slug, a]));
  const placed = new Set(data.placements.map((p) => p.slug));
  const anchors = new Set(data.anchors.map((a) => a.id));
  const needPlaced = (slug, target, role) => {
    if (!placed.has(slug)) { add('DIRECTION_UNKNOWN_ASSET', target, `${target}: ${role} ${slug} is not placed in the scene.`); return null; }
    return assets.get(slug);
  };
  const shots = direction.shots || [];
  const ids = new Set();
  shots.forEach((shot, i) => {
    const target = `shot ${shot.label || i + 1}`;
    if (i === 0 && shot.start !== 0) add('DIRECTION_SHOT_ORDER', target, `${target}: the first shot starts at 0 s.`);
    if (i > 0 && shot.start < shots[i - 1].start + MIN_SHOT_SECONDS - 1e-9) {
      add('DIRECTION_SHOT_ORDER', target, `${target}: starts less than ${MIN_SHOT_SECONDS} s after the shot before it; list shots in time order.`);
    }
    if (ids.has(shot.id)) add('DIRECTION_SHOT_ID', target, `${target}: the id ${shot.id} is used twice.`);
    ids.add(shot.id);
    if (shot.subject) needPlaced(shot.subject, target, 'the subject');
    if (shot.anchor && !anchors.has(shot.anchor)) add('DIRECTION_UNKNOWN_ANCHOR', target, `${target}: the anchor ${shot.anchor} is not in the scene.`);
    if (SUBJECT_FRAMINGS.includes(shot.framing) && !shot.subject && !shot.anchor) {
      add('DIRECTION_SUBJECT_NEEDED', target, `${target}: a ${shot.framing.replace('_', ' ')} shot frames a subject or an anchor; name one.`);
    }
    if (shot.framing === 'over_shoulder') {
      const over = shot.over ? needPlaced(shot.over, target, 'the shoulder') : null;
      if (!shot.over) add('DIRECTION_OVER_NEEDED', target, `${target}: an over-the-shoulder shot names whose shoulder (over).`);
      else if (over && over.type !== 'character') add('DIRECTION_OVER_NEEDED', target, `${target}: ${over.name} is not a cast member, so it has no shoulder.`);
      else if (shot.over === shot.subject) add('DIRECTION_OVER_NEEDED', target, `${target}: the shoulder and the subject are both ${shot.over}.`);
    }
  });
  for (const lamp of direction.lighting?.practicals || []) needPlaced(lamp.slug, `lamp on ${lamp.slug}`, 'the lamp\'s asset');
  return findings;
}
