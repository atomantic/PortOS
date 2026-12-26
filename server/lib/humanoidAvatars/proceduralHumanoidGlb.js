/**
 * License-clean (MIT) procedural parametric humanoid GLB generator.
 *
 * Produces a self-contained binary glTF 2.0 (.glb) with:
 * - Canonical 17-bone Mixamo humanoid skeleton matching
 *   `server/lib/rigging/skeletonMapping.js` (`SKELETON_BONE_MAPPINGS.mixamo`
 *   and `HUMANOID_JOINT_PARENTS`), with valid inverseBindMatrices and
 *   per-vertex JOINTS_0 / WEIGHTS_0 skinning.
 * - All 19 OpenXR face morph targets (`RIG_MOUTH_TARGETS` from
 *   `server/lib/voice/riggedAvatar.js`) on the head mesh so generated avatars
 *   pass `inspectVoiceRigGlb` out of the box for voice-call rendering.
 * - Parametric body proportions, face structure, hair styles, outfits, skin &
 *   eye materials, and realistic vs. stylized shading.
 *
 * Exposes `buildHumanoidAvatarGlb(spec, { backend })` as the Phase 1/Phase 2
 * seam so MakeHuman/MPFB2 (CC0 1.0 exports via headless Blender) can plug in
 * behind `backend: 'mpfb2'` without changing callers.
 */

import { HUMANOID_JOINT_PARENTS, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { buildAvatarWithRegistry, registerAvatarBackend } from './avatarBackendRegistry.js';
import { buildMhrHumanoidGlb } from './mhrHumanoidGlb.js';
import { MHR_LICENSE_LABEL } from './mhrAssets.js';

const MIXAMO_JOINTS = Object.freeze([
  'hips', 'spine', 'chest', 'neck', 'head',
  'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
]);

const JOINT_INDEX = Object.freeze(Object.fromEntries(MIXAMO_JOINTS.map((j, i) => [j, i])));

function hexToLinearRgb(hex) {
  const clean = String(hex || '#808080').replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return [toLin(r), toLin(g), toLin(b), 1];
}

function darkenHex(hex, factor = 0.72) {
  const clean = String(hex || '#808080').replace('#', '');
  const ch = (i) => Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(i, i + 2), 16) * factor)));
  return `#${ch(0).toString(16).padStart(2, '0')}${ch(2).toString(16).padStart(2, '0')}${ch(4).toString(16).padStart(2, '0')}`;
}

/**
 * Compute world-space 3D positions for the 17 Mixamo joints in meters,
 * scaled to the spec's height, shoulder/hip width, limb length, and style.
 */
export function computeJointPositions(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const scale = spec.body.heightCm / 172;
  const stylized = spec.style === 'stylized';
  const legBoost = 0.94 + spec.body.limbLength * 0.12 + (stylized ? 0.03 : 0);
  const armBoost = 0.92 + spec.body.limbLength * 0.16;
  const shoulderHalf = (0.145 + spec.body.shoulders * 0.048) * scale;
  const hipHalf = (0.082 + spec.body.hips * 0.034) * scale;

  const hipsY = 0.93 * scale * legBoost;
  const spineY = hipsY + 0.14 * scale;
  const chestY = hipsY + 0.34 * scale;
  const neckY = hipsY + 0.49 * scale;
  const headY = hipsY + 0.59 * scale;
  const shoulderY = chestY + 0.09 * scale;

  const upperArmLen = 0.27 * scale * armBoost;
  const lowerArmLen = 0.24 * scale * armBoost;
  const kneeY = hipsY * 0.52;
  const footY = 0.06 * scale;

  // A-pose: arms angled down ~32 degrees for clean deformation & natural silhouette.
  const cosA = 0.85;
  const sinA = 0.52;

  return {
    hips: [0, hipsY, 0],
    spine: [0, spineY, 0],
    chest: [0, chestY, 0],
    neck: [0, neckY, 0],
    head: [0, headY, 0],
    leftUpperArm: [shoulderHalf, shoulderY, 0],
    leftLowerArm: [shoulderHalf + upperArmLen * cosA, shoulderY - upperArmLen * sinA, 0],
    leftHand: [shoulderHalf + (upperArmLen + lowerArmLen) * cosA, shoulderY - (upperArmLen + lowerArmLen) * sinA, 0],
    rightUpperArm: [-shoulderHalf, shoulderY, 0],
    rightLowerArm: [-(shoulderHalf + upperArmLen * cosA), shoulderY - upperArmLen * sinA, 0],
    rightHand: [-(shoulderHalf + (upperArmLen + lowerArmLen) * cosA), shoulderY - (upperArmLen + lowerArmLen) * sinA, 0],
    leftUpperLeg: [hipHalf, hipsY - 0.04 * scale, 0],
    leftLowerLeg: [hipHalf * 0.94, kneeY, 0.01 * scale],
    leftFoot: [hipHalf * 0.92, footY, 0.03 * scale],
    rightUpperLeg: [-hipHalf, hipsY - 0.04 * scale, 0],
    rightLowerLeg: [-hipHalf * 0.94, kneeY, 0.01 * scale],
    rightFoot: [-hipHalf * 0.92, footY, 0.03 * scale],
  };
}

class MeshBuilder {
  constructor() {
    this.positions = [];
    this.normals = [];
    this.joints = [];
    this.weights = [];
    this.indices = [];
  }

  addVertex(px, py, pz, nx, ny, nz, j0, j1 = 0, w0 = 1, w1 = 0) {
    const len = Math.hypot(nx, ny, nz) || 1;
    const idx = this.positions.length / 3;
    this.positions.push(px, py, pz);
    this.normals.push(nx / len, ny / len, nz / len);
    this.joints.push(j0, j1, 0, 0);
    this.weights.push(w0, w1, 0, 0);
    return idx;
  }

  /** Add an ellipsoid centered at (cx, cy, cz) with radii (rx, ry, rz). */
  addEllipsoid(cx, cy, cz, rx, ry, rz, j0, { segU = 16, segV = 12, deform = null } = {}) {
    const start = this.positions.length / 3;
    for (let iv = 0; iv <= segV; iv++) {
      const v = (iv / segV) * Math.PI;
      const sinV = Math.sin(v);
      const cosV = Math.cos(v);
      for (let iu = 0; iu <= segU; iu++) {
        const u = (iu / segU) * Math.PI * 2;
        const cosU = Math.cos(u);
        const sinU = Math.sin(u);
        let lx = sinV * cosU * rx;
        let ly = cosV * ry;
        let lz = sinV * sinU * rz;
        if (deform) {
          const out = deform(lx, ly, lz, sinV * cosU, cosV, sinV * sinU);
          lx = out[0];
          ly = out[1];
          lz = out[2];
        }
        this.addVertex(cx + lx, cy + ly, cz + lz, lx / (rx || 1), ly / (ry || 1), lz / (rz || 1), j0, 0, 1, 0);
      }
    }
    const stride = segU + 1;
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = start + iv * stride + iu;
        const b = a + stride;
        const c = b + 1;
        const d = a + 1;
        this.indices.push(a, d, b, b, d, c);
      }
    }
  }

  /** Add a tapered skinned limb/torso tube between points p0 and p1. */
  addTaperedSegment(p0, p1, r0x, r0z, r1x, r1z, j0, j1, { segU = 14, segV = 6, profile = null } = {}) {
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const dz = p1[2] - p0[2];
    const len = Math.hypot(dx, dy, dz) || 1e-4;
    const tx = dx / len;
    const ty = dy / len;
    const tz = dz / len;
    // Build orthonormal basis (side, forward) perpendicular to segment axis.
    const refX = Math.abs(ty) < 0.9 ? 0 : 1;
    const refY = Math.abs(ty) < 0.9 ? 1 : 0;
    const refZ = 0;
    let sx = ty * refZ - tz * refY;
    let sy = tz * refX - tx * refZ;
    let sz = tx * refY - ty * refX;
    const sLen = Math.hypot(sx, sy, sz) || 1;
    sx /= sLen; sy /= sLen; sz /= sLen;
    const fx = ty * sz - tz * sy;
    const fy = tz * sx - tx * sz;
    const fz = tx * sy - ty * sx;

    const start = this.positions.length / 3;
    for (let iv = 0; iv <= segV; iv++) {
      const t = iv / segV;
      const cx = p0[0] + dx * t;
      const cy = p0[1] + dy * t;
      const cz = p0[2] + dz * t;
      // Optional radius multiplier along the segment, so a limb can swell at
      // the muscle and narrow at the joint instead of staying a straight tube.
      const shape = profile ? profile(t) : 1;
      const rx = (r0x + (r1x - r0x) * t) * shape;
      const rz = (r0z + (r1z - r0z) * t) * shape;
      const w1 = t;
      const w0 = 1 - t;
      for (let iu = 0; iu <= segU; iu++) {
        const u = (iu / segU) * Math.PI * 2;
        const cu = Math.cos(u);
        const su = Math.sin(u);
        const nx = sx * cu + fx * su;
        const ny = sy * cu + fy * su;
        const nz = sz * cu + fz * su;
        this.addVertex(
          cx + sx * cu * rx + fx * su * rz,
          cy + sy * cu * rx + fy * su * rz,
          cz + sz * cu * rx + fz * su * rz,
          nx, ny, nz, j0, j1, w0, w1,
        );
      }
    }
    const stride = segU + 1;
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = start + iv * stride + iu;
        const b = a + stride;
        const c = b + 1;
        const d = a + 1;
        this.indices.push(a, d, b, b, d, c);
      }
    }
    // End caps
    const c0 = this.addVertex(p0[0], p0[1], p0[2], -tx, -ty, -tz, j0, j1, 1, 0);
    const c1 = this.addVertex(p1[0], p1[1], p1[2], tx, ty, tz, j0, j1, 0, 1);
    for (let iu = 0; iu < segU; iu++) {
      this.indices.push(c0, start + iu + 1, start + iu);
      const topRow = start + segV * stride;
      this.indices.push(c1, topRow + iu, topRow + iu + 1);
    }
  }
}

/**
 * Compute all 19 OpenXR morph target position deltas for the head mesh so
 * voice-call HeadAudio speech & blinks animate the mouth, jaw, tongue, and lids.
 */
function buildHeadMorphTargets(headPositions, headCenter, headRx, headRy, headRz) {
  const vertexCount = headPositions.length / 3;
  const targets = {};
  for (const name of RIG_MOUTH_TARGETS) {
    const deltas = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      const lx = (headPositions[i * 3] - headCenter[0]) / (headRx || 1);
      const ly = (headPositions[i * 3 + 1] - headCenter[1]) / (headRy || 1);
      const lz = (headPositions[i * 3 + 2] - headCenter[2]) / (headRz || 1);
      if (lz < 0.15) continue; // front of face only

      const inMouth = ly < -0.1 && ly > -0.78 && Math.abs(lx) < 0.55;
      const inUpperLip = ly < -0.12 && ly > -0.45 && Math.abs(lx) < 0.48;
      const inLowerLip = ly <= -0.35 && ly > -0.82 && Math.abs(lx) < 0.52;
      const inLeftEye = ly > 0.05 && ly < 0.48 && lx > 0.06 && lx < 0.65;
      const inRightEye = ly > 0.05 && ly < 0.48 && lx < -0.06 && lx > -0.65;
      const leftWeight = lx >= 0 ? Math.min(1, lx * 2.2) : 0;
      const rightWeight = lx <= 0 ? Math.min(1, -lx * 2.2) : 0;

      let dx = 0; let dy = 0; let dz = 0;
      switch (name) {
        case 'jaw_drop':
          if (ly < -0.22) { dy = -0.024 * Math.min(1, (-ly - 0.22) * 2); dz = -0.004; }
          break;
        case 'lip_pressor_l':
          if (inMouth) dy = (ly < -0.36 ? 0.006 : -0.006) * leftWeight;
          break;
        case 'lip_pressor_r':
          if (inMouth) dy = (ly < -0.36 ? 0.006 : -0.006) * rightWeight;
          break;
        case 'lip_pucker_l':
          if (inMouth) { dx = -0.008 * leftWeight; dz = 0.012 * leftWeight; }
          break;
        case 'lip_pucker_r':
          if (inMouth) { dx = 0.008 * rightWeight; dz = 0.012 * rightWeight; }
          break;
        case 'lip_stretcher_l':
          if (inMouth) dx = 0.01 * leftWeight;
          break;
        case 'lip_stretcher_r':
          if (inMouth) dx = -0.01 * rightWeight;
          break;
        case 'lip_funneler_lb':
          if (inLowerLip) { dz = 0.01 * leftWeight; dy = -0.005 * leftWeight; }
          break;
        case 'lip_funneler_rb':
          if (inLowerLip) { dz = 0.01 * rightWeight; dy = -0.005 * rightWeight; }
          break;
        case 'lip_funneler_lt':
          if (inUpperLip) { dz = 0.01 * leftWeight; dy = 0.005 * leftWeight; }
          break;
        case 'lip_funneler_rt':
          if (inUpperLip) { dz = 0.01 * rightWeight; dy = 0.005 * rightWeight; }
          break;
        case 'lip_corner_puller_l':
          if (inMouth && lx > 0.12) { dy = 0.009 * leftWeight; dx = 0.006 * leftWeight; }
          break;
        case 'lip_corner_puller_r':
          if (inMouth && lx < -0.12) { dy = 0.009 * rightWeight; dx = -0.006 * rightWeight; }
          break;
        case 'lip_suck_lb':
          if (inLowerLip) { dz = -0.008 * leftWeight; dy = 0.004 * leftWeight; }
          break;
        case 'lip_suck_rb':
          if (inLowerLip) { dz = -0.008 * rightWeight; dy = 0.004 * rightWeight; }
          break;
        case 'tongue_out':
          if (inMouth && Math.abs(lx) < 0.25) dz = 0.012;
          break;
        case 'tongue_up':
          if (inMouth && Math.abs(lx) < 0.25) dy = 0.008;
          break;
        case 'eyes_closed_l':
          if (inLeftEye) dy = -0.012;
          break;
        case 'eyes_closed_r':
          if (inRightEye) dy = -0.012;
          break;
        default:
          break;
      }
      deltas[i * 3] = dx;
      deltas[i * 3 + 1] = dy;
      deltas[i * 3 + 2] = dz;
    }
    targets[name] = deltas;
  }
  return targets;
}

function buildAvatarGeometry(spec) {
  const joints = computeJointPositions(spec);
  const scale = spec.body.heightCm / 172;
  const stylized = spec.style === 'stylized';
  const buildFactor = 0.78 + spec.body.build * 0.44;
  const headScale = (stylized ? 1.12 : 1.0) * scale;

  const skinMesh = new MeshBuilder();
  const topMesh = new MeshBuilder();
  const bottomMesh = new MeshBuilder();
  const footwearMesh = new MeshBuilder();
  const hairMesh = new MeshBuilder();
  const eyeWhiteMesh = new MeshBuilder();
  const eyeIrisMesh = new MeshBuilder();
  const headMesh = new MeshBuilder();

  // --- Head (with facial proportions + OpenXR morph targets) ---
  const headCenter = [joints.head[0], joints.head[1] + 0.065 * headScale, joints.head[2] + 0.005 * headScale];
  const headRx = (0.088 + (spec.face.jawWidth - 0.5) * 0.016) * headScale;
  const headRy = 0.115 * headScale;
  const headRz = 0.098 * headScale;

  headMesh.addEllipsoid(headCenter[0], headCenter[1], headCenter[2], headRx, headRy, headRz, JOINT_INDEX.head, {
    segU: 20,
    segV: 14,
    deform: (lx, ly, lz, ux, uy, uz) => {
      let x = lx; let y = ly; let z = lz;
      // Jaw taper vs square jaw
      if (uy < -0.25) {
        const jawScale = 0.72 + spec.face.jawWidth * 0.34;
        x *= 1 + (jawScale - 1) * Math.min(1, (-uy - 0.25) * 1.4);
      }
      // Cheekbone definition
      if (uy > -0.2 && uy < 0.2 && uz > 0.25 && Math.abs(ux) > 0.35) {
        const cheek = (spec.face.cheekbones - 0.5) * 0.014 * headScale;
        x += Math.sign(ux) * cheek;
        z += cheek * 0.6;
      }
      // Brow ridge
      if (uy > 0.22 && uy < 0.42 && uz > 0.5) {
        z += (spec.face.browDepth - 0.4) * 0.012 * headScale;
      }
      // Nose bridge protrusion
      if (uz > 0.75 && Math.abs(ux) < 0.2 && uy > -0.24 && uy < 0.18) {
        z += (0.014 + spec.face.noseLength * 0.014) * headScale;
      }
      return [x, y, z];
    },
  });

  // Eyes (sclera + colored iris)
  const eyeRadius = (0.013 + spec.face.eyeSize * 0.006 + (stylized ? 0.003 : 0)) * headScale;
  const eyeY = headCenter[1] + 0.004 * headScale;
  const eyeZ = headCenter[2] + headRz * 0.86;
  const eyeXOff = headRx * 0.42;
  for (const sign of [-1, 1]) {
    eyeWhiteMesh.addEllipsoid(sign * eyeXOff, eyeY, eyeZ, eyeRadius, eyeRadius * 0.82, eyeRadius * 0.6, JOINT_INDEX.head, { segU: 10, segV: 8 });
    eyeIrisMesh.addEllipsoid(sign * eyeXOff, eyeY, eyeZ + eyeRadius * 0.42, eyeRadius * 0.52, eyeRadius * 0.52, eyeRadius * 0.3, JOINT_INDEX.head, { segU: 10, segV: 8 });
  }

  // --- Hair ---
  const vol = 0.85 + spec.hair.volume * 0.35;
  if (spec.hair.style !== 'bald') {
    const capRy = spec.hair.style === 'buzz' ? headRy * 0.88 : headRy * (0.94 * vol);
    const capRx = spec.hair.style === 'buzz' ? headRx * 1.03 : headRx * (1.08 * vol);
    const capRz = spec.hair.style === 'buzz' ? headRz * 1.03 : headRz * (1.08 * vol);
    const capY = headCenter[1] + 0.025 * headScale;
    const capZ = headCenter[2] - 0.014 * headScale;

    if (spec.hair.style === 'afro') {
      hairMesh.addEllipsoid(headCenter[0], headCenter[1] + 0.045 * headScale, headCenter[2] - 0.01 * headScale, headRx * 1.55 * vol, headRy * 1.32 * vol, headRz * 1.48 * vol, JOINT_INDEX.head, { segU: 18, segV: 12 });
    } else {
      hairMesh.addEllipsoid(headCenter[0], capY, capZ, capRx, capRy, capRz, JOINT_INDEX.head, { segU: 16, segV: 10 });
      if (spec.hair.style === 'medium' || spec.hair.style === 'bob') {
        const drop = spec.hair.style === 'bob' ? 0.14 : 0.2;
        hairMesh.addTaperedSegment(
          [headCenter[0], headCenter[1] + 0.02 * headScale, headCenter[2] - 0.02 * headScale],
          [headCenter[0], headCenter[1] - drop * headScale, headCenter[2] - 0.03 * headScale],
          headRx * 1.12 * vol, headRz * 0.92 * vol, headRx * 1.04 * vol, headRz * 0.82 * vol,
          JOINT_INDEX.head, JOINT_INDEX.neck, { segU: 14, segV: 4 },
        );
      } else if (spec.hair.style === 'long') {
        hairMesh.addTaperedSegment(
          [headCenter[0], headCenter[1] + 0.01 * headScale, headCenter[2] - 0.025 * headScale],
          [headCenter[0], headCenter[1] - 0.36 * headScale, headCenter[2] - 0.055 * headScale],
          headRx * 1.15 * vol, headRz * 0.88 * vol, headRx * 1.22 * vol, headRz * 0.55 * vol,
          JOINT_INDEX.head, JOINT_INDEX.chest, { segU: 14, segV: 6 },
        );
      } else if (spec.hair.style === 'ponytail') {
        hairMesh.addTaperedSegment(
          [headCenter[0], headCenter[1] + 0.01 * headScale, headCenter[2] - headRz * 0.95],
          [headCenter[0], headCenter[1] - 0.26 * headScale, headCenter[2] - headRz * 1.45],
          0.036 * headScale * vol, 0.036 * headScale * vol, 0.022 * headScale * vol, 0.022 * headScale * vol,
          JOINT_INDEX.head, JOINT_INDEX.neck, { segU: 10, segV: 5 },
        );
      }
    }
  }

  // --- Neck & Hands (skin) ---
  skinMesh.addTaperedSegment(joints.neck, joints.head, 0.052 * scale * buildFactor, 0.052 * scale * buildFactor, 0.048 * scale * buildFactor, 0.048 * scale * buildFactor, JOINT_INDEX.neck, JOINT_INDEX.head);

  // --- Torso / Top outfit ---
  const hipRx = (0.125 + spec.body.hips * 0.05) * scale * buildFactor;
  const hipRz = (0.092 + spec.body.hips * 0.028) * scale * buildFactor;
  const waistRx = (0.105 + spec.body.waist * 0.055) * scale * buildFactor;
  const waistRz = (0.082 + spec.body.waist * 0.032) * scale * buildFactor;
  const chestRx = (0.155 + spec.body.shoulders * 0.058) * scale * buildFactor;
  const chestRz = (0.098 + spec.body.build * 0.035) * scale * buildFactor;

  const isOuterwear = spec.outfit.top === 'leather_jacket' || spec.outfit.top === 'jacket' || spec.outfit.top === 'suit' || spec.outfit.top === 'hoodie';
  const topPad = isOuterwear ? 1.1 : 1.02;

  // Waist pinch and chest swell, stronger on a feminine presentation.
  const feminine = spec.body.presentation === 'feminine' ? 1 : spec.body.presentation === 'masculine' ? 0 : 0.5;
  const waistPinch = 0.94 - feminine * 0.05;
  topMesh.addTaperedSegment(joints.hips, joints.spine, hipRx * topPad, hipRz * topPad, waistRx * topPad * waistPinch, waistRz * topPad * waistPinch, JOINT_INDEX.hips, JOINT_INDEX.spine, { profile: (t) => 1 - 0.04 * Math.sin(Math.PI * t) });
  topMesh.addTaperedSegment(joints.spine, joints.chest, waistRx * topPad * waistPinch, waistRz * topPad * waistPinch, chestRx * topPad, chestRz * topPad * (1.02 + feminine * 0.06), JOINT_INDEX.spine, JOINT_INDEX.chest, { segV: 8, profile: (t) => 1 + 0.05 * Math.sin(Math.PI * t) });
  topMesh.addTaperedSegment(joints.chest, joints.neck, chestRx * topPad * 0.94, chestRz * topPad * 0.92, 0.072 * scale * topPad, 0.066 * scale * topPad, JOINT_INDEX.chest, JOINT_INDEX.neck, { profile: (t) => 1 - 0.06 * t * t });

  // Collar / hoodie accent
  if (spec.outfit.top === 'leather_jacket' || spec.outfit.top === 'suit') {
    topMesh.addEllipsoid(joints.neck[0], joints.neck[1] - 0.01 * scale, joints.neck[2], 0.088 * scale * topPad, 0.036 * scale, 0.078 * scale * topPad, JOINT_INDEX.neck, { segU: 12, segV: 6 });
  } else if (spec.outfit.top === 'hoodie') {
    topMesh.addEllipsoid(joints.neck[0], joints.neck[1] + 0.01 * scale, joints.neck[2] - 0.04 * scale, 0.1 * scale, 0.065 * scale, 0.09 * scale, JOINT_INDEX.neck, { segU: 12, segV: 8 });
  }

  // Arms: short sleeves for tee/dress, full sleeves for jackets/hoodie/suit/jumpsuit
  const shortSleeves = spec.outfit.top === 'tee' || spec.outfit.top === 'dress';
  const armR = 0.048 * scale * buildFactor;
  const wristR = 0.032 * scale * buildFactor;
  for (const side of ['left', 'right']) {
    const uJoint = JOINT_INDEX[`${side}UpperArm`];
    const lJoint = JOINT_INDEX[`${side}LowerArm`];
    const hJoint = JOINT_INDEX[`${side}Hand`];
    const pU = joints[`${side}UpperArm`];
    const pL = joints[`${side}LowerArm`];
    const pH = joints[`${side}Hand`];
    // Shoulder cap
    topMesh.addEllipsoid(pU[0], pU[1], pU[2], armR * 1.22 * topPad, armR * 1.15 * topPad, armR * 1.15 * topPad, uJoint, { segU: 10, segV: 8 });
    const upperTarget = shortSleeves ? skinMesh : topMesh;
    const lowerTarget = shortSleeves ? skinMesh : topMesh;
    const sleevePad = shortSleeves ? 1.0 : topPad;
    if (shortSleeves) {
      const mid = [(pU[0] + pL[0]) * 0.5, (pU[1] + pL[1]) * 0.5, (pU[2] + pL[2]) * 0.5];
      topMesh.addTaperedSegment(pU, mid, armR * 1.1, armR * 1.1, armR * 1.02, armR * 1.02, uJoint, uJoint, { segU: 10, segV: 3 });
      upperTarget.addTaperedSegment(mid, pL, armR * 0.9, armR * 0.9, armR * 0.78, armR * 0.78, uJoint, lJoint, { segU: 10, segV: 4 });
    } else {
      upperTarget.addTaperedSegment(pU, pL, armR * 1.04 * sleevePad, armR * 1.04 * sleevePad, armR * 0.8 * sleevePad, armR * 0.8 * sleevePad, uJoint, lJoint, { segU: 10, segV: 6, profile: (t) => 1 + 0.08 * Math.sin(Math.PI * Math.min(1, t * 1.6)) * (1 - t) });
    }
    lowerTarget.addTaperedSegment(pL, pH, armR * 0.84 * sleevePad, armR * 0.84 * sleevePad, wristR * sleevePad, wristR * sleevePad, lJoint, hJoint, { segU: 10, segV: 6, profile: (t) => 1 + 0.1 * Math.sin(Math.PI * t) * (1 - t * 0.6) });
    // Hand
    skinMesh.addEllipsoid(pH[0], pH[1] - 0.02 * scale, pH[2], wristR * 1.15, 0.048 * scale, wristR * 0.82, hJoint, { segU: 10, segV: 8 });
  }

  // --- Pelvis / Bottom outfit / Legs ---
  const useTopForBottom = spec.outfit.top === 'dress' || spec.outfit.top === 'jumpsuit';
  const legOutfitTarget = useTopForBottom ? topMesh : bottomMesh;
  const thighR = (0.072 + spec.body.hips * 0.024) * scale * buildFactor;
  const kneeR = 0.052 * scale * buildFactor;
  const ankleR = 0.038 * scale * buildFactor;

  if (spec.outfit.top === 'dress' || spec.outfit.bottom === 'skirt') {
    const skirtTarget = spec.outfit.top === 'dress' ? topMesh : bottomMesh;
    const skirtBottomY = joints.leftLowerLeg[1] + (spec.outfit.top === 'dress' ? -0.04 : 0.08) * scale;
    skirtTarget.addTaperedSegment(
      joints.hips,
      [0, skirtBottomY, 0],
      hipRx * 1.08, hipRz * 1.08, hipRx * 1.42, hipRz * 1.32,
      JOINT_INDEX.hips, JOINT_INDEX.leftUpperLeg, { segU: 16, segV: 6 },
    );
  } else {
    legOutfitTarget.addEllipsoid(joints.hips[0], joints.hips[1] - 0.02 * scale, joints.hips[2], hipRx * 1.04, 0.095 * scale, hipRz * 1.04, JOINT_INDEX.hips, { segU: 14, segV: 8 });
  }

  const bareLowerLegs = spec.outfit.top === 'dress' || spec.outfit.bottom === 'skirt' || spec.outfit.bottom === 'shorts';
  for (const side of ['left', 'right']) {
    const uJoint = JOINT_INDEX[`${side}UpperLeg`];
    const lJoint = JOINT_INDEX[`${side}LowerLeg`];
    const fJoint = JOINT_INDEX[`${side}Foot`];
    const pU = joints[`${side}UpperLeg`];
    const pL = joints[`${side}LowerLeg`];
    const pF = joints[`${side}Foot`];

    const upperLegTarget = (spec.outfit.top === 'dress' || spec.outfit.bottom === 'skirt') ? skinMesh : legOutfitTarget;
    upperLegTarget.addTaperedSegment(pU, pL, thighR * 1.06, thighR * 1.02, kneeR, kneeR * 0.96, uJoint, lJoint, { segU: 12, segV: 6, profile: (t) => 1 + 0.05 * Math.sin(Math.PI * t) });

    const lowerLegTarget = bareLowerLegs ? skinMesh : legOutfitTarget;
    const bootTop = [pF[0], pF[1] + (spec.outfit.footwear === 'boots' ? 0.16 : 0.06) * scale, pF[2] * 0.6];
    lowerLegTarget.addTaperedSegment(pL, bootTop, kneeR * 0.96, kneeR * 0.96, ankleR * 1.02, ankleR * 1.02, lJoint, fJoint, { segU: 12, segV: 7, profile: (t) => 1 + 0.16 * Math.sin(Math.PI * Math.min(1, t * 1.5)) * (1 - t * 0.5) });

    // Footwear
    footwearMesh.addTaperedSegment(bootTop, pF, ankleR * 1.16, ankleR * 1.16, ankleR * 1.22, ankleR * 1.22, lJoint, fJoint, { segU: 10, segV: 3 });
    footwearMesh.addEllipsoid(pF[0], pF[1] - 0.025 * scale, pF[2] + 0.045 * scale, 0.048 * scale, 0.036 * scale, 0.105 * scale, fJoint, { segU: 10, segV: 8 });
  }

  const headMorphTargets = buildHeadMorphTargets(headMesh.positions, headCenter, headRx, headRy, headRz);

  return {
    joints,
    headCenter,
    parts: [
      { name: 'Head', builder: headMesh, materialIndex: 0, morphTargets: headMorphTargets },
      { name: 'BodySkin', builder: skinMesh, materialIndex: 0 },
      { name: 'TopOutfit', builder: topMesh, materialIndex: 1 },
      { name: 'BottomOutfit', builder: bottomMesh, materialIndex: 2 },
      { name: 'Footwear', builder: footwearMesh, materialIndex: 3 },
      { name: 'Hair', builder: hairMesh, materialIndex: 4 },
      { name: 'EyeSclera', builder: eyeWhiteMesh, materialIndex: 5 },
      { name: 'EyeIris', builder: eyeIrisMesh, materialIndex: 6 },
    ],
  };
}

/**
 * Pack geometry, 17-bone Mixamo skin, and 19 OpenXR face morph targets into a
 * single-buffer binary glTF 2.0 (.glb) Uint8Array.
 */
export function buildProceduralHumanoidGlb(rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const { joints, headCenter, parts } = buildAvatarGeometry(spec);
  const stylized = spec.style === 'stylized';

  const chunks = [];
  let byteOffset = 0;
  const bufferViews = [];
  const accessors = [];

  const appendTypedArray = (typedArray, target = undefined) => {
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      byteOffset += pad;
    }
    const bytes = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const viewIndex = bufferViews.length;
    const view = { buffer: 0, byteOffset, byteLength: bytes.byteLength };
    if (target !== undefined) view.target = target;
    bufferViews.push(view);
    chunks.push(bytes);
    byteOffset += bytes.byteLength;
    return viewIndex;
  };

  const pushAccessor = (typedArray, componentType, type, count, { target, min, max } = {}) => {
    const bufferView = appendTypedArray(typedArray, target);
    const acc = { bufferView, componentType, count, type };
    if (min) acc.min = min;
    if (max) acc.max = max;
    const idx = accessors.length;
    accessors.push(acc);
    return idx;
  };

  const bounds3 = (arr) => {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < arr.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (arr[i + k] < min[k]) min[k] = arr[i + k];
        if (arr[i + k] > max[k]) max[k] = arr[i + k];
      }
    }
    return { min, max };
  };

  // Materials
  const isLeather = spec.outfit.top === 'leather_jacket';
  const materials = [
    {
      name: 'Skin',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.skin.tone),
        metallicFactor: 0,
        roughnessFactor: stylized ? Math.max(0.35, spec.skin.roughness - 0.1) : spec.skin.roughness,
      },
    },
    {
      name: 'TopOutfit',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.outfit.topColor),
        metallicFactor: isLeather ? 0.15 : 0.02,
        roughnessFactor: isLeather ? 0.36 : (stylized ? 0.65 : 0.8),
      },
    },
    {
      name: 'BottomOutfit',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.outfit.bottomColor),
        metallicFactor: 0.02,
        roughnessFactor: stylized ? 0.72 : 0.86,
      },
    },
    {
      name: 'Footwear',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.outfit.footwearColor),
        metallicFactor: 0.08,
        roughnessFactor: 0.48,
      },
    },
    {
      name: 'Hair',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.hair.color),
        metallicFactor: 0.05,
        roughnessFactor: stylized ? 0.42 : 0.56,
      },
    },
    {
      name: 'EyeSclera',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb('#f4f4f2'),
        metallicFactor: 0,
        roughnessFactor: 0.18,
      },
    },
    {
      name: 'EyeIris',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(spec.face.eyeColor),
        metallicFactor: 0.05,
        roughnessFactor: 0.16,
      },
    },
    {
      name: 'Accent',
      pbrMetallicRoughness: {
        baseColorFactor: hexToLinearRgb(darkenHex(spec.outfit.topColor, 0.7)),
        metallicFactor: 0.1,
        roughnessFactor: 0.5,
      },
    },
  ];

  // Build skeleton nodes (indices 1..17, node 0 is AvatarRoot)
  const nodes = [{ name: 'AvatarRoot', children: [1] }];
  const jointNodeIndices = [];
  const childrenByJoint = Object.fromEntries(MIXAMO_JOINTS.map((j) => [j, []]));
  for (const joint of MIXAMO_JOINTS) {
    const parent = HUMANOID_JOINT_PARENTS[joint];
    if (parent) childrenByJoint[parent].push(joint);
  }

  // Reserve node indices 1..17 for the 17 Mixamo bones
  const nodeIndexOfJoint = Object.fromEntries(MIXAMO_JOINTS.map((j, i) => [j, i + 1]));
  const ibmArray = new Float32Array(MIXAMO_JOINTS.length * 16);

  for (let i = 0; i < MIXAMO_JOINTS.length; i++) {
    const joint = MIXAMO_JOINTS[i];
    const parent = HUMANOID_JOINT_PARENTS[joint];
    const pos = joints[joint];
    const parentPos = parent ? joints[parent] : [0, 0, 0];
    const localT = [pos[0] - parentPos[0], pos[1] - parentPos[1], pos[2] - parentPos[2]];
    const node = {
      name: SKELETON_BONE_MAPPINGS.mixamo[joint],
      translation: localT,
    };
    if (childrenByJoint[joint].length) {
      node.children = childrenByJoint[joint].map((c) => nodeIndexOfJoint[c]);
    }
    nodes.push(node);
    jointNodeIndices.push(nodeIndexOfJoint[joint]);

    // Column-major inverse bind matrix: pure translation by -worldPos
    const m = i * 16;
    ibmArray[m + 0] = 1;
    ibmArray[m + 5] = 1;
    ibmArray[m + 10] = 1;
    ibmArray[m + 15] = 1;
    ibmArray[m + 12] = -pos[0];
    ibmArray[m + 13] = -pos[1];
    ibmArray[m + 14] = -pos[2];
  }

  const ibmAccessor = pushAccessor(ibmArray, 5126, 'MAT4', MIXAMO_JOINTS.length);
  const skins = [{
    name: 'HumanoidRig',
    inverseBindMatrices: ibmAccessor,
    skeleton: nodeIndexOfJoint.hips,
    joints: jointNodeIndices,
  }];

  // Build meshes
  const meshes = [];
  for (const part of parts) {
    if (part.builder.positions.length === 0) continue;
    const posArr = new Float32Array(part.builder.positions);
    const normArr = new Float32Array(part.builder.normals);
    const jointsArr = new Uint16Array(part.builder.joints);
    const weightsArr = new Float32Array(part.builder.weights);
    const idxArr = new Uint32Array(part.builder.indices);
    const vCount = posArr.length / 3;
    const posBounds = bounds3(posArr);

    const primitive = {
      attributes: {
        POSITION: pushAccessor(posArr, 5126, 'VEC3', vCount, { target: 34962, ...posBounds }),
        NORMAL: pushAccessor(normArr, 5126, 'VEC3', vCount, { target: 34962 }),
        JOINTS_0: pushAccessor(jointsArr, 5123, 'VEC4', vCount, { target: 34962 }),
        WEIGHTS_0: pushAccessor(weightsArr, 5126, 'VEC4', vCount, { target: 34962 }),
      },
      indices: pushAccessor(idxArr, 5125, 'SCALAR', idxArr.length, { target: 34963 }),
      material: part.materialIndex,
    };

    const meshDef = { name: part.name, primitives: [primitive] };
    if (part.morphTargets) {
      primitive.targets = RIG_MOUTH_TARGETS.map((name) => {
        const deltaArr = part.morphTargets[name];
        const b = bounds3(deltaArr);
        return { POSITION: pushAccessor(deltaArr, 5126, 'VEC3', vCount, { target: 34962, ...b }) };
      });
      meshDef.weights = RIG_MOUTH_TARGETS.map(() => 0);
      meshDef.extras = { targetNames: [...RIG_MOUTH_TARGETS] };
    }

    const meshIdx = meshes.length;
    meshes.push(meshDef);
    const nodeIdx = nodes.length;
    nodes.push({ name: part.name, mesh: meshIdx, skin: 0 });
    nodes[0].children.push(nodeIdx);
  }

  // Pad binary chunk to 4-byte boundary
  const binPad = (4 - (byteOffset % 4)) % 4;
  if (binPad) {
    chunks.push(new Uint8Array(binPad));
    byteOffset += binPad;
  }

  const gltf = {
    asset: {
      version: '2.0',
      generator: 'PortOS Procedural Humanoid Avatar Builder (MIT)',
      extras: {
        avatarSpecVersion: spec.version,
        style: spec.style,
        portraitCamera: {
          height: 0.42,
          target: headCenter,
        },
      },
    },
    scene: 0,
    scenes: [{ name: 'HumanoidAvatar', nodes: [0] }],
    nodes,
    meshes,
    skins,
    materials,
    bufferViews,
    accessors,
    buffers: [{ byteLength: byteOffset }],
  };

  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytesRaw.length % 4)) % 4;
  const jsonLength = jsonBytesRaw.length + jsonPad;
  const totalLength = 12 + 8 + jsonLength + 8 + byteOffset;

  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);
  // GLB Header
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);          // version 2
  view.setUint32(8, totalLength, true);
  // JSON Chunk
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  glb.set(jsonBytesRaw, 20);
  for (let i = 0; i < jsonPad; i++) glb[20 + jsonBytesRaw.length + i] = 0x20;
  // BIN Chunk
  const binStart = 20 + jsonLength;
  view.setUint32(binStart, byteOffset, true);
  view.setUint32(binStart + 4, 0x004e4942, true); // 'BIN\0'
  let cursor = binStart + 8;
  for (const chunk of chunks) {
    glb.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return {
    glb,
    backendUsed: 'procedural',
    license: 'MIT',
    skeleton: 'mixamo',
    boneCount: MIXAMO_JOINTS.length,
    morphCount: RIG_MOUTH_TARGETS.length,
    portraitCamera: { height: 0.42, target: headCenter },
    byteLength: glb.byteLength,
  };
}

registerAvatarBackend('procedural', {
  label: 'Procedural (MIT)',
  license: 'MIT',
  available: true,
  description: 'Fast built-in MIT parametric humanoid generator (default for stylized avatars).',
  build: async (spec) => buildProceduralHumanoidGlb(spec),
});

registerAvatarBackend('mhr', {
  label: 'Meta MHR v1.2.2 (Apache 2.0)',
  license: MHR_LICENSE_LABEL,
  available: true,
  description: 'Realistic Meta Momentum Human Rig body downloaded on first use (default for realistic avatars).',
  build: (spec, options) => buildMhrHumanoidGlb(spec, options),
});

registerAvatarBackend('metahuman', {
  label: 'Epic MetaHuman Import',
  license: 'Epic MetaHuman EULA',
  available: false,
  description: 'Epic MetaHuman DCC import workflow (provided by MetaHuman import backend).',
});

registerAvatarBackend('makehuman', {
  label: 'MakeHuman / MPFB2 (Optional)',
  license: 'CC0-1.0',
  available: false,
  description: 'Optional headless Blender MakeHuman/MPFB2 backend (#27027).',
});

/**
 * Unified build seam for humanoid avatars via the backend registry.
 * - `auto` uses `mhr` for `realistic` style and `procedural` for `stylized`.
 * - Explicit backends (`mhr`, `procedural`, `metahuman`, `makehuman`/`mpfb2`) dispatch directly.
 */
export async function buildHumanoidAvatarGlb(spec, options = {}) {
  return buildAvatarWithRegistry(spec, options);
}
