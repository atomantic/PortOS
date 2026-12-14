// The figure's skeleton: joint positions and bone frames from a pose. Metres, Y up.
// At yaw 0 the figure faces +Z (toward the viewer); +X is the figure’s left.
import { add, apply, at, child, clamp, col, cross, dot, frame, len, mul, mulAll, norm, rotX, rotY, rotZ, scale, sub, I3, frameAlong } from './core.js';

export const DIM = {
  hipX: 0.082, hipY: -0.04,
  thigh: 0.435, shin: 0.415, ankle: 0.07, foot: 0.215, heel: 0.05,
  waistY: 0.11, chestY: 0.15, neckY: 0.188, neckLen: 0.046, headY: 0.108,
  shoulderX: 0.142, shoulderY: 0.116,
  upperArm: 0.262, foreArm: 0.232, hand: 0.165,
};
/** Height of the pelvis centre when standing straight. */
export const STAND = DIM.thigh + DIM.shin + DIM.ankle - DIM.hipY;

/** Two-bone IK: the middle joint for root a, target c, lengths l1 and l2, bending toward `pole`. */
export function ik2(a, c, l1, l2, pole) {
  const d = sub(c, a);
  const full = len(d);
  const D = clamp(full, Math.abs(l1 - l2) + 1e-4, l1 + l2 - 1e-4);
  const dir = full > 1e-6 ? scale(d, 1 / full) : [0, -1, 0];
  const cosA = clamp((l1 * l1 + D * D - l2 * l2) / (2 * l1 * D), -1, 1);
  const sinA = Math.sqrt(1 - cosA * cosA);
  let p = sub(pole, scale(dir, dot(pole, dir)));
  if (len(p) < 1e-5) p = cross(dir, Math.abs(dir[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  p = norm(p);
  const mid = add(a, add(scale(dir, l1 * cosA), scale(p, l1 * sinA)));
  const end = add(a, scale(dir, D));
  return { mid, end };
}

const DEFAULT = {
  pos: [0, STAND, 0], yaw: 0, pitch: 0, roll: 0,
  spine: [0, 0, 0],            // bend forward, twist (toward the figure’s left), lean to the figure’s left
  neck: [0, 0, 0], head: [0, 0, 0], // pitch (nod down +), yaw (toward the figure’s left +), roll
  armL: { swing: 0, raise: 0.1, twist: 0, bend: 0.12 }, armR: { swing: 0, raise: 0.1, twist: 0, bend: 0.12 },
  handL: [0, 0, 0], handR: [0, 0, 0],
  legL: null, legR: null,       // { foot: [x, y, z] ankle in the world, yaw, pitch, pole }
};
function arm(C, side, spec, dims) {
  const shoulder = at(C, [side * dims.shoulderX, dims.shoulderY, -0.012]);
  let Rua;
  let elbow, wrist;
  if (spec.target) {
    const pole = spec.pole || add(scale(col(C.R, 0), side * 0.4), add(scale(col(C.R, 1), -1), scale(col(C.R, 2), -0.5)));
    const { mid, end } = ik2(shoulder, spec.target, dims.upperArm, dims.foreArm, norm(pole));
    elbow = mid; wrist = end;
    // Bone frames: Y points back up the bone, so the tube runs along -Y; Z is the hinge's forward side.
    Rua = frameAlong(sub(shoulder, elbow), sub(wrist, elbow));
  } else {
    Rua = mulAll(C.R, rotZ(side * spec.raise), rotX(-spec.swing), rotY(side * (spec.twist || 0)));
    elbow = add(shoulder, apply(Rua, [0, -dims.upperArm, 0]));
    const Rfa0 = mul(Rua, rotX(-(spec.bend || 0)));
    wrist = add(elbow, apply(Rfa0, [0, -dims.foreArm, 0]));
  }
  const Rfa = frameAlong(sub(elbow, wrist), col(Rua, 2));
  return { shoulder, elbow, wrist, Rua, Rfa };
}

function leg(P, side, spec, dims, yaw) {
  const hip = at(P, [side * dims.hipX, dims.hipY, 0]);
  const ankleRest = add(hip, [0, -(dims.thigh + dims.shin) * 0.999, 0]);
  const target = spec?.foot || ankleRest;
  const footYaw = spec?.yaw ?? yaw;
  const forward = apply(rotY(footYaw), [0, 0, 1]);
  const pole = spec?.pole || norm(add(col(P.R, 2), scale(forward, 0.6)));
  const { mid, end } = ik2(hip, target, dims.thigh, dims.shin, pole);
  const Rfoot = mul(rotY(footYaw), rotX(spec?.pitch || 0));
  return { hip, knee: mid, ankle: end, Rfoot, forward };
}

/** Joint positions and frames for a pose. */
export function solve(input, dims = DIM) {
  const pose = { ...DEFAULT, ...input };
  const P = frame(pose.pos, mulAll(rotY(pose.yaw), rotX(pose.pitch), rotZ(pose.roll)));
  const [bend, twist, side] = pose.spine;
  const part = (k) => mulAll(rotY(twist * k), rotX(bend * k), rotZ(-side * k));
  const W = child(P, [0, dims.waistY, 0], part(0.45));
  const C = child(W, [0, dims.chestY, 0], part(0.55));
  const N = child(C, [0, dims.neckY, -0.018], mulAll(rotY(pose.neck[1]), rotX(pose.neck[0]), rotZ(pose.neck[2])));
  const H = child(N, [0, dims.neckLen, 0.01], mulAll(rotY(pose.head[1]), rotX(pose.head[0]), rotZ(pose.head[2])));
  const headCenter = at(H, [0, dims.headY, 0.026]);
  const L = arm(C, 1, pose.armL, dims), R = arm(C, -1, pose.armR, dims);
  const handFrame = (a, spec) => frame(a.wrist, mulAll(a.Rfa, rotX(spec[0]), rotY(spec[1]), rotZ(spec[2])));
  return {
    pose, dims, P, W, C, N, H, headCenter,
    armL: L, armR: R, handL: handFrame(L, pose.handL), handR: handFrame(R, pose.handR),
    legL: leg(P, 1, pose.legL, dims, pose.yaw), legR: leg(P, -1, pose.legR, dims, pose.yaw),
  };
}
export { I3 };
