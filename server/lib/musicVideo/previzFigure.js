/**
 * Previz figure geometry: pose body heights, side-lying tilt and the two-bone arm solver for wrist targets.
 *
 * Shared by the evaluator and the 3D renderer; browser-safe and pure.
 *
 * Wrist targets live in the actor's own frame (the mark at the feet, facing along +Z, +X toward the actor's
 * left, Y up, meters at scale 1), so a gesture reads the same whatever the pose tilts the trunk to.
 */

export const FIGURE_HEIGHT = 1.7;
export const TORSO_RADIUS = 0.22;
const UPPER_ARM = 0.32;
const FOREARM = 0.3;
// A fully straightened arm is never asked for: a hair of slack keeps the elbow bend defined.
const MAX_REACH = (UPPER_ARM + FOREARM) * 0.985;
const MIN_REACH = Math.abs(UPPER_ARM - FOREARM) + 0.05;
const SHOULDER_HALF_WIDTH = 0.2;
const SHOULDER_DROP = 0.3;

// Body height and ground lift of each pose; a rider sits on the vehicle frame, a sitter on a seat block, a crouch
// is a short capsule, and a side sleeper's trunk is the full-height capsule rolled onto the floor (`tilt`, radians about +Z).
export const PREVIZ_POSE_BODY = Object.freeze({
  stand: { body: FIGURE_HEIGHT, lift: 0 },
  walk: { body: FIGURE_HEIGHT, lift: 0 },
  run: { body: FIGURE_HEIGHT, lift: 0, lean: 0.35 },
  crouch: { body: 1.0, lift: 0 },
  sit: { body: 1.1, lift: 0.45 },
  ride: { body: 1.1, lift: 0.55 },
  // Lying on the left side drops the left flank to the floor and sends the head toward the actor's left.
  'lie-left': { body: FIGURE_HEIGHT, lift: TORSO_RADIUS, tilt: -Math.PI / 2 },
  'lie-right': { body: FIGURE_HEIGHT, lift: TORSO_RADIUS, tilt: Math.PI / 2 },
});

export const PREVIZ_LIMB_SIDES = Object.freeze(['left', 'right']);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a) => Math.hypot(a[0], a[1], a[2]);
const lerp3 = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];

// Rotate a point in the figure's own frame by the pose: lean about X, then roll about Z, then lift off the floor.
function toActorFrame(point, spec) {
  let [x, y, z] = point;
  if (spec.lean) {
    const [c, s] = [Math.cos(spec.lean), Math.sin(spec.lean)];
    [y, z] = [y * c - z * s, y * s + z * c];
  }
  if (spec.tilt) {
    const [c, s] = [Math.cos(spec.tilt), Math.sin(spec.tilt)];
    [x, y] = [x * c - y * s, x * s + y * c];
  }
  return [x, y + (spec.lift || 0), z];
}

/** The figure's pose geometry, a standing figure's for a pose this table does not know. */
export const previzPoseBody = (pose) => PREVIZ_POSE_BODY[pose] || PREVIZ_POSE_BODY.stand;

/** The shoulder, in the actor's frame, of `side` ('left' is +X). */
export function previzShoulder(pose, side) {
  const spec = previzPoseBody(pose);
  return toActorFrame([side === 'left' ? SHOULDER_HALF_WIDTH : -SHOULDER_HALF_WIDTH, spec.body - SHOULDER_DROP, 0], spec);
}

// Where a relaxed hand hangs: down the flank and a touch forward, following the trunk.
function restWrist(pose, side) {
  const spec = previzPoseBody(pose);
  const flank = side === 'left' ? SHOULDER_HALF_WIDTH + 0.06 : -(SHOULDER_HALF_WIDTH + 0.06);
  return toActorFrame([flank, spec.body - SHOULDER_DROP - 0.55, 0.06], spec);
}

// The elbow bends out to the side, down and back, in the trunk's frame, so it never flips as the wrist sweeps overhead.
function elbowHint(pose, side) {
  const spec = previzPoseBody(pose);
  const origin = toActorFrame([0, 0, 0], { ...spec, lift: 0 });
  return sub(toActorFrame([side === 'left' ? 0.6 : -0.6, -0.5, -0.45], { ...spec, lift: 0 }), origin);
}

/** Solve a two-bone chain in actor space, clamping its end to the chain's reachable span. */
export function solvePrevizLimb(root, target, hint, upper, lower, min = Math.abs(upper - lower) + 1e-6, max = upper + lower) {
  const offset = sub(target, root);
  const distance = length(offset);
  const dir = distance > 1e-6 ? scale(offset, 1 / distance) : [0, -1, 0];
  const reach = Math.max(min, Math.min(max, distance));
  const end = add(root, scale(dir, reach));
  const along = (upper ** 2 - lower ** 2 + reach ** 2) / (2 * reach);
  const bend = Math.sqrt(Math.max(upper ** 2 - along ** 2, 0));
  let pole = sub(hint, scale(dir, dot(hint, dir)));
  if (length(pole) < 1e-3) {
    // A target aligned with the pole still needs a stable perpendicular.
    pole = sub([0, 0, -1], scale(dir, dot([0, 0, -1], dir)));
    if (length(pole) < 1e-3) pole = sub([1, 0, 0], scale(dir, dot([1, 0, 0], dir)));
  }
  const joint = add(add(root, scale(dir, along)), scale(pole, bend / length(pole)));
  return { joint, end, reached: Math.abs(distance - reach) < 1e-6 };
}

/**
 * One arm as `{ shoulder, elbow, wrist, reached }`, actor frame. `hand` is `{ target, weight }` (weight 0 rests
 * the hand, 1 reaches the target); an absent hand rests. The wrist is clamped to what the arm can reach and the
 * elbow sits on a fixed side of the shoulder-wrist line, so the bone lengths hold at every frame.
 */
export function previzArm(pose, side, hand) {
  const shoulder = previzShoulder(pose, side);
  const rest = restWrist(pose, side);
  const weight = hand && Number.isFinite(hand.weight) ? Math.max(0, Math.min(1, hand.weight)) : 0;
  const wanted = hand?.target ? lerp3(rest, hand.target, weight) : rest;
  const { joint: elbow, end: wrist, reached } = solvePrevizLimb(shoulder, wanted, elbowHint(pose, side), UPPER_ARM, FOREARM, MIN_REACH, MAX_REACH);
  return { shoulder, elbow, wrist, reached };
}

/** Both arms of an actor frame's `hands` (`{ left?, right? }`), `[{ side, ...arm }]`; none when there are no hands to draw. */
export const previzArms = (pose, hands) => (hands ? PREVIZ_LIMB_SIDES.filter((side) => hands[side]).map((side) => ({ side, ...previzArm(pose, side, hands[side]) })) : []);

/**
 * The hands at fraction `f` between key hands `a` and `b` (`{ left?: [x,y,z], right?: [x,y,z] }`):
 * `{ left?: { target, weight } }`. A side raised in only one key fades its weight to or from the rest hang,
 * and a side both keys raise slides its target, so the result is a pure function of the time.
 */
export function sampleHands(a, b, f) {
  const out = {};
  for (const side of PREVIZ_LIMB_SIDES) {
    const from = a?.[side];
    const to = b ? b[side] : from;
    if (!from && !to) continue;
    if (from && to) out[side] = { target: lerp3(from, to, f), weight: 1 };
    else if (from ? f < 1 : f > 0) out[side] = { target: from || to, weight: from ? 1 - f : f };
  }
  return Object.keys(out).length ? out : undefined;
}
