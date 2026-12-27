/**
 * Meta Momentum Human Rig (MHR) parametric body evaluator and Mixamo 17-bone
 * skeleton retargeter.
 *
 * Forward kinematics, linear blend skinning, parameter mapping, region masks,
 * pose angles, and local anatomical sculpting adapted from Humanoit's
 * MIT-licensed body evaluation code (src/body/).
 *
 * MIT License
 * Copyright (c) 2026 Avetis Zakharyan and Humanoit contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { MIXAMO_JOINT_ORDER } from './humanoidGlbBuilder.js';

export { MIXAMO_JOINT_ORDER };

// Canonical MHR joint indices (127-joint Momentum skeleton) for each Mixamo joint
const MIXAMO_TO_MHR_JOINT = Object.freeze({
  hips: 1,          // root
  spine: 34,        // c_spine0
  chest: 36,        // c_spine2
  neck: 110,        // c_neck
  head: 113,        // c_head
  leftUpperArm: 75, // l_uparm
  leftLowerArm: 76, // l_lowarm
  leftHand: 78,     // l_wrist
  rightUpperArm: 39,// r_uparm
  rightLowerArm: 40,// r_lowarm
  rightHand: 42,    // r_wrist
  leftUpperLeg: 2,  // l_upleg
  leftLowerLeg: 3,  // l_lowleg
  leftFoot: 4,      // l_foot
  rightUpperLeg: 18,// r_upleg
  rightLowerLeg: 19,// r_lowleg
  rightFoot: 20,    // r_foot
});

export const MHR_SPECIAL_JOINTS = Object.freeze({
  head: 113,
  jaw: 114,
  rightEye: 122,
  leftEye: 124,
});

// Direction-matched MHR A-pose and narrow-stance leg angles in radians (from Humanoit pose-data.js)
const POSE_ANGLES_A_ARM = [
  0.01865, 0.06211, 0.03168,
  -0.23446, -0.21462, -0.38643,
  0.00649, 0.00769, -0.01522,
];
const POSE_ANGLES_NARROW_LEG = [
  0.06701, 0.09557, -0.07595,
  0.0252, 0.00926, 0.04848,
  -0.09749, 0.0, 0.00032,
];

// Leg cross-section centerlines in cm (samples start at y = 2 cm, step 3 cm)
const LEG_AXIS_X = [
  18, 18, 18, 17.9, 17.7, 17.5, 17.3, 17.1, 16.7, 16.4, 16.2, 16, 15.8, 15.5, 14.9, 14.1,
  13.2, 12.6, 12.2, 11.9, 11.7, 11.5, 11.2, 11, 10.8, 10.6, 10.3, 10.4, 10.5, 10.5, 10.4, 10.1,
];
const LEG_AXIS_Z = [
  -5.2, -5.2, -5.2, -6.1, -6.5, -6.8, -6.8, -6.8, -6.9, -6.9, -6.9, -6.9, -6.7, -6.5, -6.1, -5.1,
  -4, -3.2, -2.4, -1.7, -1.1, -0.8, -0.1, 0.3, 0.8, 1.3, 1.6, 1.3, 0.7, 0.4, 0.4, 0.6,
];

function smoothstep(a, b, x) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

const bell = (x, c, r) => smoothstep(r, 0, Math.abs(x - c));

function cubicSample(ring, y) {
  const s = Math.max(1, Math.min((y - 2) / 3, ring.length - 2.001));
  const k = Math.floor(s);
  const t = s - k;
  const a = ring[k - 1];
  const b = ring[k];
  const c = ring[k + 1];
  const d = ring[k + 2];
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

function mulQ(ax, ay, az, aw, bx, by, bz, bw, out, i) {
  out[i] = aw * bx + ax * bw + ay * bz - az * by;
  out[i + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[i + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[i + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/**
 * Map a normalized PortOS avatar spec onto MHR/Humanoit normalized controls u.
 */
export function mapSpecToMhrControls(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const { body, face } = spec;

  const isFem = body.presentation === 'feminine';
  const isMasc = body.presentation === 'masculine';

  // Presentation base offsets
  const presFrame = isFem ? -0.58 : isMasc ? 0.58 : 0.0;
  const presBust = isFem ? 0.42 : isMasc ? -0.32 : 0.0;
  const presShoulders = isFem ? -0.18 : isMasc ? 0.22 : 0.0;
  const presHips = isFem ? 0.1 : isMasc ? -0.14 : 0.0;
  const presWaist = isFem ? -0.18 : isMasc ? 0.1 : 0.0;
  const presMuscle = isFem ? -0.12 : isMasc ? 0.22 : 0.0;

  // Build slider (0..1) -> fullness & muscle
  const buildCentered = (body.build - 0.5) * 2; // -1..1
  // Age maturity (18..85, neutral around 32)
  const ageDelta = Math.max(-0.5, Math.min(1, (body.age - 32) / 45));

  const clamp1 = (v) => Math.max(-1, Math.min(1, v));

  const fullness = clamp1(buildCentered * 0.58 + ageDelta * 0.14);
  const muscle = clamp1(buildCentered * 0.45 + presMuscle - Math.max(0, ageDelta) * 0.18);
  const frame = clamp1(presFrame + (body.shoulders - 0.5) * 0.45 - (body.hips - 0.5) * 0.25);

  const shoulders = clamp1((body.shoulders - 0.5) * 1.4 + presShoulders);
  const waist = clamp1((body.waist - 0.5) * 1.4 + presWaist + ageDelta * 0.12);
  const hips = clamp1((body.hips - 0.5) * 1.1 + presHips);
  const limb = clamp1((body.limbLength - 0.5) * 1.2);

  return {
    height: body.heightCm,
    frame,
    fullness,
    muscle,
    shoulders,
    chest: clamp1(buildCentered * 0.35 + presShoulders * 0.5),
    bust: clamp1(presBust + (isFem ? buildCentered * 0.2 : 0)),
    waist,
    hips,
    seat: clamp1(hips * 0.55 + fullness * 0.25),
    depth: clamp1(fullness * 0.45 + ageDelta * 0.1),
    torsoLength: clamp1(-limb * 0.15),
    legLength: limb,
    thighLength: 0,
    thighs: clamp1(fullness * 0.5 + hips * 0.3),
    knees: clamp1(fullness * 0.25),
    calves: clamp1(muscle * 0.4 + fullness * 0.25),
    ankles: clamp1(fullness * 0.2),
    footLength: 0,
    armLength: limb,
    upperArms: clamp1(muscle * 0.55 + fullness * 0.35),
    forearms: clamp1(muscle * 0.4 + fullness * 0.2),
    handSize: clamp1(frame * 0.25),
    neckLength: 0,
    neckWidth: clamp1(muscle * 0.35 + fullness * 0.25 + frame * 0.2),
    headSize: 0,
    // Face proportions (-1..1)
    jawWidth: clamp1((face.jawWidth - 0.5) * 2),
    browDepth: clamp1((face.browDepth - 0.5) * 2),
    noseLength: clamp1((face.noseLength - 0.5) * 2),
    cheekbones: clamp1((face.cheekbones - 0.5) * 2),
    eyeSize: clamp1((face.eyeSize - 0.5) * 2),
    ageDelta,
  };
}

/**
 * Populate MHR's 204 rig parameters (p) and 45 identity coefficients (id)
 * from normalized controls u.
 */
function configureMhrParameters(u, p, id) {
  p.fill(0);
  id.fill(0);

  const F = u.frame;
  const W = u.fullness;
  const M = u.muscle;

  // Body identity components (0..19)
  id[0] = W * (W < 0 ? 2.48 : 1.87) - 0.2 * M - 0.1;
  id[1] = -1.74 * F - 0.39 * M + 0.27 * u.hips;
  id[2] = -0.64 * M + 0.39 * u.depth + 0.27 * u.bust;
  id[3] = -0.46 * u.seat - 0.32 * M;
  id[4] = 0.68 * F - 0.46 * u.bust + 0.36 * u.waist;
  id[5] = 0.49 * M - 0.28 * u.depth;
  id[6] = -0.71 * M - 0.48 * u.upperArms;
  id[7] = 0.29 * u.calves - 0.19 * W;
  id[8] = 0.39 * u.knees + 0.28 * u.thighs;
  id[9] = 0.55 * u.calves + 0.19 * M;
  id[10] = 0.41 * u.thighs;
  id[11] = 0.36 * M;
  id[12] = 0.21 * u.seat;

  // Head/face identity components (20..39)
  id[20] = 0.8 * F + 0.25 * W + 0.16 * M + 0.45 * u.jawWidth;
  id[21] = -0.25 * F - 0.14 * W + 0.35 * u.cheekbones;
  id[22] = -0.21 * F + 0.4 * u.browDepth;
  id[23] = 0.3 * F + 0.35 * u.noseLength;
  id[24] = 0.31 * W + 0.3 * u.ageDelta;
  id[25] = 0.35 * u.eyeSize;
  id[26] = 0.25 * u.cheekbones - 0.2 * u.jawWidth;

  // Hand identity component (40)
  id[40] = u.handSize;

  // Bone-length scaling parameters
  p[139] = 0.74 * u.torsoLength - 0.12 * u.legLength + 0.06 * F;
  p[140] = 0.225 * u.neckLength - 0.033 * M;
  const ribs = Math.max(0, Math.min(1, W + 0.24 + 0.54 * u.chest + 0.25 * M + 0.21 * u.upperArms));
  p[141] = 0.275 * u.shoulders + 0.151 * F + 0.032 * M + 0.162 * ribs * Math.max(0, -u.shoulders - 0.29);
  p[142] = 0.392 * u.armLength + 0.025 * F;
  p[143] = 0.356 * u.armLength + 0.016 * F;
  p[144] = 0.18 * u.handSize + 0.022 * F;
  p[145] = p[144];
  p[146] = 0.14 * u.hips - 0.041 * F;
  p[149] = 0.52 * u.legLength + 0.317 * u.thighLength;
  p[150] = 0.588 * u.legLength - 0.369 * u.thighLength;
  p[153] = -0.147 * u.footLength;
  p[152] = 0.931 * p[153] - 0.049 * u.legLength;

  // A-pose arm and leg angles with body-clearance abduction
  const narrow = Math.max(0, -0.2 - u.shoulders) * Math.max(0, Math.min(1, 2.7 * (W + 0.53 + 0.14 * M)));
  const cushion =
    (0.176 + 0.24 * Math.max(0, M - 0.25)) * narrow +
    0.074 * Math.max(0, u.waist) +
    0.071 * Math.max(0, 0.32 + W) * Math.max(0, -u.chest);
  const room = Math.max(
    0.068,
    Math.min(
      0.625,
      0.157 + 0.235 * W + 0.096 * M + 0.09 * u.upperArms + 0.082 * u.chest +
        0.178 * Math.max(0, u.chest - 0.1) - 0.103 * u.shoulders - 0.023 * F +
        Math.max(0, M - 0.7) * 0.22 + cushion,
    ),
  );
  const opening = Math.max(0, 0.84 * (room - 0.145));

  p.set(POSE_ANGLES_A_ARM, 31);
  p.set(POSE_ANGLES_A_ARM, 41);
  p[34] += opening;
  p[44] += opening;

  p.set(POSE_ANGLES_NARROW_LEG, 50);
  p.set(POSE_ANGLES_NARROW_LEG, 59);

  const inner = Math.max(0, -u.hips - 0.28) * Math.max(0, W + 0.15) * (0.285 + 0.055 * u.thighs);
  const extra = Math.max(-0.03, 0.01 + (W + 0.38) * 0.064 + u.thighs * 0.082 + M * 0.025 + u.hips * 0.008 + inner);
  p[51] -= extra;
  p[60] -= extra;
  p[56] += extra;
  p[65] += extra;
}

/**
 * Compute per-vertex anatomical arm/leg masks from MHR skinning weights.
 */
function computeRegionMasks(model) {
  const n = model.vertexCount;
  const arms = new Float32Array(n);
  const legs = new Float32Array(n);
  const { jointIds, weights } = model;
  for (let j = 0; j < n; j++) {
    let arm = 0;
    let leg = 0;
    for (let h = j * 8; h < j * 8 + 8; h++) {
      const k = jointIds[h];
      const w = weights[h];
      if (w === 0) break;
      if (k >= 2 && k <= 33) leg += w;
      if ((k >= 39 && k <= 73) || (k >= 75 && k <= 109)) arm += w;
    }
    arms[j] = arm;
    legs[j] = leg;
  }
  return { arms, legs };
}

/**
 * Apply local anatomical sculpting in bind space before skinning.
 */
function sculptBindMesh(v, base, regions, u) {
  const M = u.muscle;
  const F = u.frame;
  for (let i = 0, j = 0; i < v.length; i += 3, j++) {
    const x = Math.abs(base[i]);
    const y = base[i + 1];
    const z = base[i + 2];
    const sign = base[i] < 0 ? -1 : 1;
    const X = v[i] * sign;
    const Z = v[i + 2];
    const arm = regions.arms[j];
    const leg = regions.legs[j];
    const torso = 1 - arm;

    let dx = 0;
    let dy = 0;
    let dz = 0;

    if (y > 68 && y < 149 && torso > 0.001) {
      const waist = bell(y, 112, 18.5);
      const rib = bell(y, 129, 17);
      const pelvis = bell(y, 90, 20);
      const bust = bell(y, 128.7, 10.4) * bell(x, 8.2, 9.4) * smoothstep(6.4, 12.2, z);
      const hip = pelvis * smoothstep(5, 16.5, x);
      const back = bell(y, 91, 16) * smoothstep(-2, -10, z);
      const cross = smoothstep(74, 94, y) * smoothstep(149, 135, y);
      const chest = 0.166 * u.chest + 0.067 * M;
      const underarm = bell(x, 19.6, 7.8) * bell(y, 130.4, 9.2) * bell(z, -2.2, 13.4);
      const inset = 0.48 * smoothstep(-0.17, -0.73, u.shoulders) * underarm * Math.max(0, chest);

      dx += torso * (X * (u.waist * 0.235 * waist + (chest - inset) * rib) + hip * 2.89 * u.hips);
      dz += torso * (
        (Z - 1.5) * (0.18 * u.waist * waist + 0.102 * u.chest * rib + 0.187 * u.depth * cross) +
        4.28 * bust * (u.bust - 0.22 * F) -
        3.65 * back * u.seat +
        0.84 * M * rib * smoothstep(6, 12, z)
      );
      dy += torso * bust * (0.48 * u.bust + 0.44 * M);
    }

    if (y < 94 && leg > 0.001) {
      const thigh = bell(y, 69, 23);
      const knee = bell(y, 49, 12);
      const calf = bell(y, 32.8, 17.7);
      const ankle = bell(y, 11, 13);
      const cx = cubicSample(LEG_AXIS_X, y);
      const cz = cubicSample(LEG_AXIS_Z, y);
      const w =
        (0.24 * u.thighs + 0.111 * M) * thigh +
        0.158 * u.knees * knee +
        (0.264 * u.calves + 0.119 * M) * calf +
        0.161 * u.ankles * ankle * smoothstep(3, 8, y);
      dx += leg * (X - cx) * w;
      dz += leg * (Z - cz) * w;
    }

    v[i] += dx * sign;
    v[i + 1] += dy;
    v[i + 2] += dz;
  }
}

/**
 * Evaluate 127-joint forward kinematics for MHR.
 */
function evaluateJoints(model, params) {
  const { parents, offset, preRot, paramRow, paramCol, paramData, limits } = model;
  const clamped = new Float64Array(204);
  for (let i = 0; i < 204; i++) {
    const lo = limits[i * 2];
    const hi = limits[i * 2 + 1];
    clamped[i] = Math.max(lo, Math.min(hi, params[i]));
  }

  const local = new Float64Array(127 * 7);
  for (let i = 0; i < paramData.length; i++) {
    local[paramRow[i]] += paramData[i] * clamped[paramCol[i]];
  }

  const joints = new Float64Array(127 * 3);
  const rotations = new Float64Array(127 * 4);
  const scales = new Float64Array(127);

  for (let j = 0; j < 127; j++) {
    const i = j * 7;
    const k = j * 3;
    const q = j * 4;
    const parent = parents[j];

    const x = offset[k] + local[i];
    const y = offset[k + 1] + local[i + 1];
    const z = offset[k + 2] + local[i + 2];

    const ax = local[i + 3];
    const ay = local[i + 4];
    const az = local[i + 5];
    const ar = Math.cos(ax * 0.5);
    const br = Math.sin(ax * 0.5);
    const ap = Math.cos(ay * 0.5);
    const bp = Math.sin(ay * 0.5);
    const aw = Math.cos(az * 0.5);
    const bw = Math.sin(az * 0.5);

    mulQ(
      preRot[q], preRot[q + 1], preRot[q + 2], preRot[q + 3],
      br * ap * aw - ar * bp * bw,
      ar * bp * aw + br * ap * bw,
      ar * ap * bw - br * bp * aw,
      ar * ap * aw + br * bp * bw,
      rotations, q,
    );

    const scale = 2 ** local[i + 6];
    if (parent < 0) {
      joints[k] = x;
      joints[k + 1] = y;
      joints[k + 2] = z;
      scales[j] = scale;
    } else {
      const q0 = parent * 4;
      const k0 = parent * 3;
      const a = rotations[q0];
      const b = rotations[q0 + 1];
      const c = rotations[q0 + 2];
      const d = rotations[q0 + 3];
      const s = scales[parent];
      const e = b * z - c * y;
      const f = c * x - a * z;
      const g = a * y - b * x;
      joints[k] = joints[k0] + s * (x + 2 * (d * e + b * g - c * f));
      joints[k + 1] = joints[k0 + 1] + s * (y + 2 * (d * f + c * e - a * g));
      joints[k + 2] = joints[k0 + 2] + s * (z + 2 * (d * g + a * f - b * e));
      scales[j] = s * scale;
      mulQ(a, b, c, d, rotations[q], rotations[q + 1], rotations[q + 2], rotations[q + 3], rotations, q);
    }
  }

  return { joints, rotations, scales };
}

/**
 * Compute 3x4 skinning matrices and deform mesh vertices using 8-weight LBS.
 */
function skinMesh(model, state, inputVerts) {
  const { inverse, weights, jointIds, vertexCount } = model;
  const { joints, rotations: r, scales } = state;
  const M = new Float64Array(127 * 12);

  for (let j = 0; j < 127; j++) {
    const i = j * 8;
    const k = j * 3;
    const q = j * 4;
    const m = j * 12;
    const x = inverse[i];
    const y = inverse[i + 1];
    const z = inverse[i + 2];
    const a = r[q];
    const b = r[q + 1];
    const c = r[q + 2];
    const d = r[q + 3];
    const e = b * z - c * y;
    const f = c * x - a * z;
    const g = a * y - b * x;
    const s = scales[j];

    mulQ(a, b, c, d, inverse[i + 3], inverse[i + 4], inverse[i + 5], inverse[i + 6], M, m);
    const u = M[m];
    const v = M[m + 1];
    const w = M[m + 2];
    const h = M[m + 3];
    const t = s * inverse[i + 7];

    M[m] = (1 - 2 * (v * v + w * w)) * t;
    M[m + 1] = 2 * (u * v - w * h) * t;
    M[m + 2] = 2 * (u * w + v * h) * t;
    M[m + 3] = joints[k] + s * (x + 2 * (d * e + b * g - c * f));
    M[m + 4] = 2 * (u * v + w * h) * t;
    M[m + 5] = (1 - 2 * (u * u + w * w)) * t;
    M[m + 6] = 2 * (v * w - u * h) * t;
    M[m + 7] = joints[k + 1] + s * (y + 2 * (d * f + c * e - a * g));
    M[m + 8] = 2 * (u * w - v * h) * t;
    M[m + 9] = 2 * (v * w + u * h) * t;
    M[m + 10] = (1 - 2 * (u * u + v * v)) * t;
    M[m + 11] = joints[k + 2] + s * (z + 2 * (d * g + a * f - b * e));
  }

  const out = new Float32Array(vertexCount * 3);
  for (let v = 0, h = 0; v < vertexCount * 3; v += 3, h += 8) {
    const x = inputVerts[v];
    const y = inputVerts[v + 1];
    const z = inputVerts[v + 2];
    let X = 0;
    let Y = 0;
    let Z = 0;
    for (let i = h; i < h + 8; i++) {
      const w = weights[i];
      if (w <= 1e-5) break;
      const m = jointIds[i] * 12;
      X += w * (M[m] * x + M[m + 1] * y + M[m + 2] * z + M[m + 3]);
      Y += w * (M[m + 4] * x + M[m + 5] * y + M[m + 6] * z + M[m + 7]);
      Z += w * (M[m + 8] * x + M[m + 9] * y + M[m + 10] * z + M[m + 11]);
    }
    out[v] = X;
    out[v + 1] = Y;
    out[v + 2] = Z;
  }
  return out;
}

/**
 * Build a 127-entry lookup table mapping every MHR joint to one of the 17
 * Mixamo joint indices (0..16) by walking parent chains.
 */
function buildMhrToMixamoTable(parents) {
  const canonicalByMhr = new Map();
  for (let i = 0; i < MIXAMO_JOINT_ORDER.length; i++) {
    canonicalByMhr.set(MIXAMO_TO_MHR_JOINT[MIXAMO_JOINT_ORDER[i]], i);
  }
  const table = new Uint8Array(127);
  for (let j = 0; j < 127; j++) {
    let cur = j;
    let mapped = 0; // fallback to hips
    while (cur >= 0) {
      if (canonicalByMhr.has(cur)) {
        mapped = canonicalByMhr.get(cur);
        break;
      }
      cur = parents[cur];
    }
    table[j] = mapped;
  }
  return table;
}

/**
 * Collapse 8-influence MHR skinning weights into normalized 4-influence
 * Mixamo 17-bone glTF JOINTS_0 / WEIGHTS_0 arrays.
 */
function collapseSkinWeightsToMixamo(model, mhrToMixamo) {
  const n = model.vertexCount;
  const jointsOut = new Uint16Array(n * 4);
  const weightsOut = new Float32Array(n * 4);
  const buckets = new Float32Array(17);
  const topIdx = new Uint16Array(4);
  const topW = new Float32Array(4);

  for (let v = 0; v < n; v++) {
    buckets.fill(0);
    const base8 = v * 8;
    for (let k = 0; k < 8; k++) {
      const w = model.weights[base8 + k];
      if (w <= 1e-6) break;
      const mj = mhrToMixamo[model.jointIds[base8 + k]];
      buckets[mj] += w;
    }

    // Pick top 4 weights
    topIdx.fill(0);
    topW.fill(0);
    for (let j = 0; j < 17; j++) {
      const w = buckets[j];
      if (w <= 1e-6) continue;
      for (let slot = 0; slot < 4; slot++) {
        if (w > topW[slot]) {
          for (let s = 3; s > slot; s--) {
            topW[s] = topW[s - 1];
            topIdx[s] = topIdx[s - 1];
          }
          topW[slot] = w;
          topIdx[slot] = j;
          break;
        }
      }
    }

    const sum = topW[0] + topW[1] + topW[2] + topW[3];
    const base4 = v * 4;
    if (sum > 1e-6) {
      for (let s = 0; s < 4; s++) {
        jointsOut[base4 + s] = topIdx[s];
        weightsOut[base4 + s] = topW[s] / sum;
      }
    } else {
      jointsOut[base4] = 0;
      weightsOut[base4] = 1;
    }
  }

  return { joints: jointsOut, weights: weightsOut };
}

/**
 * Extract per-vertex MHR jaw weight (joint 114) from 8-influence skinning data.
 */
function computeJawWeights(model) {
  const vCount = model.vertexCount;
  const jawIdx = MHR_SPECIAL_JOINTS.jaw;
  const jawWeights = new Float32Array(vCount);
  const { jointIds, weights } = model;
  for (let v = 0; v < vCount; v++) {
    const base8 = v * 8;
    for (let k = 0; k < 8; k++) {
      const w = weights[base8 + k];
      if (w <= 1e-6) break;
      if (jointIds[base8 + k] === jawIdx) {
        jawWeights[v] = w;
        break;
      }
    }
  }
  return jawWeights;
}

const mhrStaticTablesCache = new WeakMap();

/**
 * Lazily compute and cache model-invariant MHR lookup tables keyed by `model`.
 * Returned typed arrays are shared across builds and must be treated as read-only.
 */
export function getMhrStaticTables(model) {
  let cached = mhrStaticTablesCache.get(model);
  if (!cached) {
    const regions = Object.freeze(computeRegionMasks(model));
    const mhrToMixamo = buildMhrToMixamoTable(model.parents);
    const skinning = Object.freeze(collapseSkinWeightsToMixamo(model, mhrToMixamo));
    const jawWeights = computeJawWeights(model);
    cached = Object.freeze({ regions, mhrToMixamo, skinning, jawWeights });
    mhrStaticTablesCache.set(model, cached);
  }
  return cached;
}

/**
 * Compute smooth area-weighted per-vertex normals for a triangle mesh.
 */
export function computeSmoothNormals(positions, indices) {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ax = positions[ia];
    const ay = positions[ia + 1];
    const az = positions[ia + 2];
    const ux = positions[ib] - ax;
    const uy = positions[ib + 1] - ay;
    const uz = positions[ib + 2] - az;
    const vx = positions[ic] - ax;
    const vy = positions[ic + 1] - ay;
    const vz = positions[ic + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    normals[ia] += nx;
    normals[ia + 1] += ny;
    normals[ia + 2] += nz;
    normals[ib] += nx;
    normals[ib + 1] += ny;
    normals[ib + 2] += nz;
    normals[ic] += nx;
    normals[ic + 1] += ny;
    normals[ic + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }
  return normals;
}

/**
 * Evaluate the MHR body for a PortOS avatar spec into meters, grounded at y = 0,
 * scaled to exact spec.body.heightCm, with 17 Mixamo joint positions and
 * 4-weight Mixamo skinning arrays.
 */
export function evaluateMhrBody(model, rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const u = mapSpecToMhrControls(spec);

  const params = new Float64Array(204);
  const identity = new Float32Array(45);
  configureMhrParameters(u, params, identity);

  // 1. Reconstruct identity mesh in bind space (cm)
  const vCount = model.vertexCount;
  const vLen = vCount * 3;
  const bindVerts = new Float32Array(model.base);
  const maxShapes = Math.min(45, model.shapeCount);
  for (let s = 0; s < maxShapes; s++) {
    const coeff = identity[s];
    if (Math.abs(coeff) < 1e-6) continue;
    const offset = s * vLen;
    for (let i = 0; i < vLen; i++) {
      bindVerts[i] += coeff * model.shapeVectors[offset + i];
    }
  }

  // 2. Apply local anatomical sculpting
  const { regions, skinning } = getMhrStaticTables(model);
  sculptBindMesh(bindVerts, model.base, regions, u);

  // 3. Evaluate 127-joint A-pose FK and skin mesh
  const rigState = evaluateJoints(model, params);
  const posedCm = skinMesh(model, rigState, bindVerts);

  // 4. Normalize height to exact spec.body.heightCm (meters) with feet grounded at y = 0
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 1; i < posedCm.length; i += 3) {
    if (posedCm[i] < minY) minY = posedCm[i];
    if (posedCm[i] > maxY) maxY = posedCm[i];
  }
  const rawHeightCm = Math.max(10, maxY - minY);
  const targetHeightM = spec.body.heightCm / 100;
  const scaleToMeters = targetHeightM / rawHeightCm;

  // Center X around hips root
  const centerX = rigState.joints[1 * 3];
  const centerZ = rigState.joints[1 * 3 + 2];

  const positions = new Float32Array(vLen);
  for (let i = 0; i < vLen; i += 3) {
    positions[i] = (posedCm[i] - centerX) * scaleToMeters;
    positions[i + 1] = (posedCm[i + 1] - minY) * scaleToMeters;
    positions[i + 2] = (posedCm[i + 2] - centerZ) * scaleToMeters;
  }

  const toMeters = (mhrJointIdx) => [
    (rigState.joints[mhrJointIdx * 3] - centerX) * scaleToMeters,
    (rigState.joints[mhrJointIdx * 3 + 1] - minY) * scaleToMeters,
    (rigState.joints[mhrJointIdx * 3 + 2] - centerZ) * scaleToMeters,
  ];

  const mixamoJoints = Object.create(null);
  for (const name of MIXAMO_JOINT_ORDER) {
    mixamoJoints[name] = toMeters(MIXAMO_TO_MHR_JOINT[name]);
  }

  const specialJoints = {
    head: toMeters(MHR_SPECIAL_JOINTS.head),
    jaw: toMeters(MHR_SPECIAL_JOINTS.jaw),
    leftEye: toMeters(MHR_SPECIAL_JOINTS.leftEye),
    rightEye: toMeters(MHR_SPECIAL_JOINTS.rightEye),
  };

  const normals = computeSmoothNormals(positions, model.faces);

  return {
    spec,
    controls: u,
    positions,
    normals,
    indices: model.faces,
    joints: skinning.joints,
    weights: skinning.weights,
    mixamoJoints,
    specialJoints,
    scaleToMeters,
    regions,
  };
}
