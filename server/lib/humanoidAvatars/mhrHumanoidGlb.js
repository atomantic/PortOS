/**
 * Meta Momentum Human Rig (MHR v1.2.2, Apache 2.0) realistic humanoid GLB builder.
 *
 * Produces a self-contained binary glTF 2.0 (.glb) with:
 * - Evaluated MHR LOD 2 body mesh (10,661 vertices, 21,318 triangles) mapped from
 *   PortOS avatar spec (height, build, age, presentation, body & face proportions).
 * - Canonical 17-bone Mixamo skeleton (matching `SKELETON_BONE_MAPPINGS.mixamo`)
 *   with collapsed 4-weight normalized skinning.
 * - All 19 OpenXR face morph targets (`RIG_MOUTH_TARGETS`) on the body mesh for
 *   live voice-call lip sync (`inspectVoiceRigGlb`-compatible).
 * - Conformed PBR clothing shells extracted directly from the deformed MHR body
 *   surface so every outfit hugs any body shape cleanly without clipping.
 * - Skull-fitted hair styles and eye accents anchored to evaluated MHR landmarks.
 */

import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import {
  darkenHex,
  hexToLinearRgb,
  HumanoidMeshBuilder,
  MIXAMO_JOINT_INDEX,
  MIXAMO_JOINT_ORDER,
  packHumanoidGlb,
} from './humanoidGlbBuilder.js';
import { loadMhrModel, MHR_LICENSE_LABEL } from './mhrAssets.js';
import {
  computeSmoothNormals,
  evaluateMhrBody,
  getMhrStaticTables,
} from './mhrEvaluator.js';

/**
 * Extract a conformed clothing shell from the evaluated MHR body mesh for all
 * triangles whose vertices match `vertexPredicate(vIdx)`, offset outward along
 * the MHR smooth vertex normals so it hugs the body without clipping.
 */
function extractConformedShell(evaluated, vertexPredicate, offsetMeters) {
  const { positions, normals, indices, joints, weights } = evaluated;
  const vCount = positions.length / 3;
  const keep = new Uint8Array(vCount);
  for (let v = 0; v < vCount; v++) {
    if (vertexPredicate(v)) keep[v] = 1;
  }

  const remap = new Int32Array(vCount).fill(-1);
  const outPos = [];
  const outJoints = [];
  const outWeights = [];
  const outIdx = [];

  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    if (!keep[a] && !keep[b] && !keep[c]) continue;
    // Include triangles where at least 2 of 3 vertices are in the garment region for smooth hems
    if (keep[a] + keep[b] + keep[c] < 2) continue;

    const tri = [a, b, c];
    for (let k = 0; k < 3; k++) {
      const v = tri[k];
      let nv = remap[v];
      if (nv < 0) {
        nv = outPos.length / 3;
        remap[v] = nv;
        const p3 = v * 3;
        const j4 = v * 4;
        outPos.push(
          positions[p3] + normals[p3] * offsetMeters,
          positions[p3 + 1] + normals[p3 + 1] * offsetMeters,
          positions[p3 + 2] + normals[p3 + 2] * offsetMeters,
        );
        outJoints.push(joints[j4], joints[j4 + 1], joints[j4 + 2], joints[j4 + 3]);
        outWeights.push(weights[j4], weights[j4 + 1], weights[j4 + 2], weights[j4 + 3]);
      }
      outIdx.push(nv);
    }
  }

  if (outIdx.length === 0) return null;
  const posArr = new Float32Array(outPos);
  const idxArr = new Uint32Array(outIdx);
  const normArr = computeSmoothNormals(posArr, idxArr);
  return {
    positions: posArr,
    normals: normArr,
    joints: new Uint16Array(outJoints),
    weights: new Float32Array(outWeights),
    indices: idxArr,
  };
}

/**
 * Build a flared skirt shell from waist to knee around the evaluated hips.
 */
function buildSkirtShell(evaluated, lengthFactor = 1.0) {
  const { mixamoJoints, positions, regions } = evaluated;
  const waistY = mixamoJoints.spine[1] + (mixamoJoints.chest[1] - mixamoJoints.spine[1]) * 0.25;
  const hipsY = mixamoJoints.hips[1];
  const kneeY = mixamoJoints.leftLowerLeg[1];
  const hemY = hipsY - (hipsY - kneeY) * (0.85 * lengthFactor);

  // Measure waist radius from torso vertices near waistY
  let maxRx = 0.13;
  let maxRz = 0.11;
  for (let i = 0, v = 0; i < positions.length; i += 3, v++) {
    if (regions.arms[v] > 0.2) continue;
    const y = positions[i + 1];
    if (Math.abs(y - waistY) < 0.04) {
      maxRx = Math.max(maxRx, Math.abs(positions[i]));
      maxRz = Math.max(maxRz, Math.abs(positions[i + 2]));
    }
  }

  const builder = new HumanoidMeshBuilder({ winding: 'cw' });
  const segU = 28;
  const rings = 10;
  const base = 0;
  for (let r = 0; r <= rings; r++) {
    const t = r / rings;
    const y = waistY + (hemY - waistY) * t;
    const flare = 1 + t * 0.42;
    const rx = (maxRx + 0.012) * flare;
    const rz = (maxRz + 0.014) * flare;
    for (let s = 0; s <= segU; s++) {
      const ang = (s / segU) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const x = rx * ca;
      const z = rz * sa;
      const legJoint = x >= 0 ? MIXAMO_JOINT_INDEX.leftUpperLeg : MIXAMO_JOINT_INDEX.rightUpperLeg;
      builder.addVertex(x, y, z, ca / rx, 0.12, sa / rz, MIXAMO_JOINT_INDEX.hips, 1 - t * 0.55, legJoint, t * 0.55);
    }
  }
  const stride = segU + 1;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segU; s++) {
      const a = base + r * stride + s;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      builder.addTri(a, c, b);
      builder.addTri(b, c, d);
    }
  }
  return builder.toArrays();
}

/**
 * Build all 19 OpenXR face morph targets (`RIG_MOUTH_TARGETS`) directly on the
 * evaluated MHR body vertices using MHR's jaw weights + anatomical lip/eyelid coordinates.
 */
function buildMhrFaceMorphTargets(model, evaluated) {
  const { positions, specialJoints, scaleToMeters } = evaluated;
  const vCount = positions.length / 3;
  const { jawWeights } = getMhrStaticTables(model);

  const leftEye = specialJoints.leftEye;
  const rightEye = specialJoints.rightEye;
  const head = specialJoints.head;
  const eyeY = (leftEye[1] + rightEye[1]) * 0.5;
  const eyeSpan = Math.max(0.04, Math.abs(leftEye[0] - rightEye[0]));
  const mouthY = head[1] + (eyeY - head[1]) * 0.28;
  const mouthHalfW = eyeSpan * 0.45;
  const deltaScale = scaleToMeters * 100; // ~1.0 at 172 cm

  const headMinY = head[1] - 0.1;
  const headFrontZ = head[2] + 0.02;
  const mouthScaleX = mouthHalfW * 1.4;
  const sideScaleX = mouthHalfW * 0.6;
  const leftEyeX = leftEye[0];
  const leftEyeY = leftEye[1] + 0.006;
  const leftEyeMinZ = leftEye[2] - 0.015;
  const rightEyeX = rightEye[0];
  const rightEyeY = rightEye[1] + 0.006;
  const rightEyeMinZ = rightEye[2] - 0.015;

  const targets = Object.create(null);
  for (const name of RIG_MOUTH_TARGETS) {
    targets[name] = new Float32Array(vCount * 3);
  }

  const jawDrop = targets.jaw_drop;
  const lipPressorL = targets.lip_pressor_l;
  const lipPressorR = targets.lip_pressor_r;
  const lipPuckerL = targets.lip_pucker_l;
  const lipPuckerR = targets.lip_pucker_r;
  const lipStretcherL = targets.lip_stretcher_l;
  const lipStretcherR = targets.lip_stretcher_r;
  const lipFunnelerLb = targets.lip_funneler_lb;
  const lipFunnelerRb = targets.lip_funneler_rb;
  const lipFunnelerLt = targets.lip_funneler_lt;
  const lipFunnelerRt = targets.lip_funneler_rt;
  const lipCornerPullerL = targets.lip_corner_puller_l;
  const lipCornerPullerR = targets.lip_corner_puller_r;
  const lipSuckLb = targets.lip_suck_lb;
  const lipSuckRb = targets.lip_suck_rb;
  const tongueOut = targets.tongue_out;
  const tongueUp = targets.tongue_up;
  const eyesClosedL = targets.eyes_closed_l;
  const eyesClosedR = targets.eyes_closed_r;

  for (let v = 0; v < vCount; v++) {
    const i = v * 3;
    const y = positions[i + 1];

    // Only touch head/face region
    if (y < headMinY) continue;

    const x = positions[i];
    const z = positions[i + 2];
    const frontMask = z > headFrontZ ? 1 : 0;
    let lowerLip = 0;

    if (frontMask) {
      const mouthDist = Math.hypot(x / mouthScaleX, (y - mouthY) / 0.032);
      const lipMask = Math.max(0, 1 - mouthDist);
      if (lipMask > 0) {
        const isUpper = y >= mouthY;
        const upperLip = isUpper ? lipMask : 0;
        lowerLip = isUpper ? 0 : lipMask;
        const leftMask = x > 0 ? Math.min(1, x / sideScaleX) : 0;
        const rightMask = x < 0 ? Math.min(1, -x / sideScaleX) : 0;
        const pressorSign = isUpper ? -0.004 : 0.004;

        if (leftMask > 0) {
          lipPressorL[i + 1] = pressorSign * lipMask * leftMask * deltaScale;
          lipPuckerL[i] = -0.008 * lipMask * leftMask * deltaScale;
          lipPuckerL[i + 2] = 0.011 * lipMask * leftMask * deltaScale;
          lipStretcherL[i] = 0.01 * lipMask * leftMask * deltaScale;
          lipCornerPullerL[i] = 0.008 * lipMask * leftMask * deltaScale;
          lipCornerPullerL[i + 1] = 0.009 * lipMask * leftMask * deltaScale;
          if (lowerLip > 0) {
            lipFunnelerLb[i + 1] = -0.005 * lowerLip * leftMask * deltaScale;
            lipFunnelerLb[i + 2] = 0.01 * lowerLip * leftMask * deltaScale;
            lipSuckLb[i + 1] = 0.004 * lowerLip * leftMask * deltaScale;
            lipSuckLb[i + 2] = -0.008 * lowerLip * leftMask * deltaScale;
          } else {
            lipFunnelerLt[i + 1] = 0.005 * upperLip * leftMask * deltaScale;
            lipFunnelerLt[i + 2] = 0.01 * upperLip * leftMask * deltaScale;
          }
        } else if (rightMask > 0) {
          lipPressorR[i + 1] = pressorSign * lipMask * rightMask * deltaScale;
          lipPuckerR[i] = 0.008 * lipMask * rightMask * deltaScale;
          lipPuckerR[i + 2] = 0.011 * lipMask * rightMask * deltaScale;
          lipStretcherR[i] = -0.01 * lipMask * rightMask * deltaScale;
          lipCornerPullerR[i] = -0.008 * lipMask * rightMask * deltaScale;
          lipCornerPullerR[i + 1] = 0.009 * lipMask * rightMask * deltaScale;
          if (lowerLip > 0) {
            lipFunnelerRb[i + 1] = -0.005 * lowerLip * rightMask * deltaScale;
            lipFunnelerRb[i + 2] = 0.01 * lowerLip * rightMask * deltaScale;
            lipSuckRb[i + 1] = 0.004 * lowerLip * rightMask * deltaScale;
            lipSuckRb[i + 2] = -0.008 * lowerLip * rightMask * deltaScale;
          } else {
            lipFunnelerRt[i + 1] = 0.005 * upperLip * rightMask * deltaScale;
            lipFunnelerRt[i + 2] = 0.01 * upperLip * rightMask * deltaScale;
          }
        }
      }

      const inner = Math.max(0, 1 - Math.hypot(x / 0.02, (y - mouthY) / 0.015));
      if (inner > 0) {
        tongueOut[i + 2] = 0.012 * inner * deltaScale;
        tongueUp[i + 1] = 0.007 * inner * deltaScale;
      }
    }

    const jawW = Math.max(jawWeights[v], lowerLip * 0.85);
    if (jawW > 0) {
      jawDrop[i + 1] = -0.022 * jawW * deltaScale;
      jawDrop[i + 2] = -0.005 * jawW * deltaScale;
    }

    if (z > leftEyeMinZ) {
      const dL = Math.hypot((x - leftEyeX) / 0.022, (y - leftEyeY) / 0.014);
      if (dL < 1) {
        eyesClosedL[i + 1] = -0.011 * (1 - dL) * deltaScale;
      }
    }
    if (z > rightEyeMinZ) {
      const dR = Math.hypot((x - rightEyeX) / 0.022, (y - rightEyeY) / 0.014);
      if (dR < 1) {
        eyesClosedR[i + 1] = -0.011 * (1 - dR) * deltaScale;
      }
    }
  }

  return targets;
}

/**
 * Measure the evaluated MHR skull bounds so hair meshes fit tightly without floating.
 */
function measureSkullBounds(evaluated) {
  const { positions, specialJoints } = evaluated;
  const eyeY = (specialJoints.leftEye[1] + specialJoints.rightEye[1]) * 0.5;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const y = positions[i + 1];
    if (y < eyeY) continue;
    const x = positions[i];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    if (y > maxY) maxY = y;
  }
  const cx = (minX + maxX) * 0.5;
  const rx = Math.max(0.068, (maxX - minX) * 0.5);
  const rz = Math.max(0.082, (maxZ - minZ) * 0.5);
  const cz = (minZ + maxZ) * 0.5;
  const crownY = maxY;
  return { cx, cz, rx, rz, crownY, eyeY, minZ, maxZ };
}

/**
 * Build fitted hair geometry anchored to the evaluated MHR skull.
 */
function buildMhrHair(evaluated, spec) {
  const style = spec.hair.style;
  if (style === 'bald') return null;

  const skull = measureSkullBounds(evaluated);
  const vol = 0.88 + spec.hair.volume * 0.28;
  const headJ = MIXAMO_JOINT_INDEX.head;

  // Conformed scalp cap extracted from upper/back MHR head vertices
  const scalpOffset = style === 'buzz' ? 0.004 : 0.009 * vol;
  const cap = extractConformedShell(
    evaluated,
    (v) => {
      const i = v * 3;
      const y = evaluated.positions[i + 1];
      const z = evaluated.positions[i + 2];
      // Cover crown above forehead and back of skull down to nape, leaving face/ears clear
      const aboveBrow = y > skull.eyeY + 0.032;
      const backOfHead = y > evaluated.mixamoJoints.neck[1] + 0.045 && z < skull.cz + 0.005;
      return aboveBrow || backOfHead;
    },
    scalpOffset,
  );

  if (style === 'buzz') return cap;

  const extra = new HumanoidMeshBuilder({ winding: 'cw', ellipsoidNormals: 'inverse-radius' });
  const { cx, cz, rx, rz, crownY, eyeY } = skull;
  const topY = crownY - rx * 0.28;

  if (style === 'short') {
    extra.addEllipsoid(cx, crownY - rx * 0.32, cz - 0.012, rx * 0.98 * Math.min(1.08, vol), rx * 0.46 * vol, rz * 0.92 * Math.min(1.08, vol), headJ, { segU: 18, segV: 12 });
  } else if (style === 'afro') {
    extra.addEllipsoid(cx, crownY - rx * 0.06, cz - 0.032, rx * 1.34 * vol, rx * 1.12 * vol, rz * 1.24 * vol, headJ, { segU: 22, segV: 16 });
  } else if (style === 'bob') {
    extra.addEllipsoid(cx, topY + 0.006, cz - 0.01, rx * 1.12 * vol, rx * 0.72 * vol, rz * 1.06 * vol, headJ, { segU: 18, segV: 12 });
    for (const side of [-1, 1]) {
      extra.addTube(
        [cx + side * rx * 0.84, topY - 0.01, cz - 0.005],
        [cx + side * rx * 1.02, eyeY - 0.11, cz - 0.012],
        0.042 * vol, 0.034 * vol, headJ, headJ, 12, 5,
      );
    }
    extra.addTube(
      [cx, topY - 0.01, cz - rz * 0.72],
      [cx, eyeY - 0.11, cz - rz * 0.84],
      rx * 0.86 * vol, rx * 0.94 * vol, headJ, headJ, 14, 5,
    );
  } else if (style === 'medium' || style === 'long') {
    const drop = style === 'long' ? 0.34 : 0.2;
    extra.addEllipsoid(cx, topY + 0.006, cz - 0.01, rx * 1.12 * vol, rx * 0.74 * vol, rz * 1.06 * vol, headJ, { segU: 18, segV: 12 });
    for (const side of [-1, 1]) {
      extra.addTube(
        [cx + side * rx * 0.86, topY - 0.01, cz - 0.012],
        [cx + side * rx * 1.08, eyeY - drop, cz - 0.032],
        0.044 * vol, 0.032 * vol, headJ, MIXAMO_JOINT_INDEX.chest, 12, 6,
      );
    }
    extra.addTube(
      [cx, topY - 0.01, cz - rz * 0.72],
      [cx, eyeY - drop - 0.03, cz - rz * 0.95],
      rx * 0.88 * vol, rx * 0.96 * vol, headJ, MIXAMO_JOINT_INDEX.chest, 14, 7,
    );
  } else if (style === 'ponytail') {
    extra.addEllipsoid(cx, topY + 0.004, cz - 0.01, rx * 1.04 * vol, rx * 0.64 * vol, rz * 1.0 * vol, headJ, { segU: 16, segV: 12 });
    extra.addTube(
      [cx, eyeY + 0.01, cz - rz * 0.92],
      [cx, eyeY - 0.24, cz - rz * 1.38],
      0.036 * vol, 0.02 * vol, headJ, MIXAMO_JOINT_INDEX.chest, 12, 6,
    );
  }

  const extraArr = extra.toArrays();
  if (!cap) return extraArr;

  // Merge conformed scalp cap + sculpted volume
  const capV = cap.positions.length / 3;
  const positions = new Float32Array(cap.positions.length + extraArr.positions.length);
  positions.set(cap.positions, 0);
  positions.set(extraArr.positions, cap.positions.length);

  const normals = new Float32Array(cap.normals.length + extraArr.normals.length);
  normals.set(cap.normals, 0);
  normals.set(extraArr.normals, cap.normals.length);

  const joints = new Uint16Array(cap.joints.length + extraArr.joints.length);
  joints.set(cap.joints, 0);
  joints.set(extraArr.joints, cap.joints.length);

  const weights = new Float32Array(cap.weights.length + extraArr.weights.length);
  weights.set(cap.weights, 0);
  weights.set(extraArr.weights, cap.weights.length);

  const indices = new Uint32Array(cap.indices.length + extraArr.indices.length);
  indices.set(cap.indices, 0);
  for (let i = 0; i < extraArr.indices.length; i++) {
    indices[cap.indices.length + i] = extraArr.indices[i] + capV;
  }
  return { positions, normals, joints, weights, indices };
}

/**
 * Build eye iris/sclera accents seated on the front of MHR's eye sockets.
 */
function buildMhrEyes(evaluated, spec) {
  const { positions, specialJoints, scaleToMeters } = evaluated;
  const headJ = MIXAMO_JOINT_INDEX.head;
  const irisBuilder = new HumanoidMeshBuilder({ winding: 'cw', ellipsoidNormals: 'inverse-radius' });
  const eyeScale = (0.88 + spec.face.eyeSize * 0.24) * (scaleToMeters * 100);

  for (const eye of [specialJoints.leftEye, specialJoints.rightEye]) {
    // Find front-most Z of MHR face mesh near (eye.x, eye.y) so iris sits cleanly on the surface
    let frontZ = eye[2] + 0.008;
    for (let i = 0; i < positions.length; i += 3) {
      if (Math.abs(positions[i] - eye[0]) < 0.01 && Math.abs(positions[i + 1] - eye[1]) < 0.008) {
        if (positions[i + 2] > frontZ) frontZ = positions[i + 2];
      }
    }
    irisBuilder.addEllipsoid(
      eye[0],
      eye[1],
      frontZ + 0.001,
      0.0062 * eyeScale,
      0.0062 * eyeScale,
      0.0025 * eyeScale,
      headJ,
      { segU: 12, segV: 8 },
    );
  }
  return irisBuilder.toArrays();
}

/**
 * Build conformed outfit parts (top, bottom, footwear) from the evaluated MHR body.
 */
function buildMhrOutfits(evaluated, spec) {
  const { positions, regions, mixamoJoints } = evaluated;
  const hipsY = mixamoJoints.hips[1];
  const spineY = mixamoJoints.spine[1];
  const chestY = mixamoJoints.chest[1];
  const neckY = mixamoJoints.neck[1];
  const kneeY = (mixamoJoints.leftLowerLeg[1] + mixamoJoints.rightLowerLeg[1]) * 0.5;
  const ankleY = (mixamoJoints.leftFoot[1] + mixamoJoints.rightFoot[1]) * 0.5;
  const waistY = spineY + (chestY - spineY) * 0.25;

  const lShoulder = mixamoJoints.leftUpperArm;
  const lWrist = mixamoJoints.leftHand;
  const rShoulder = mixamoJoints.rightUpperArm;
  const rWrist = mixamoJoints.rightHand;

  const armProgress = (v) => {
    const i = v * 3;
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    const sh = x >= 0 ? lShoulder : rShoulder;
    const wr = x >= 0 ? lWrist : rWrist;
    const dx = wr[0] - sh[0];
    const dy = wr[1] - sh[1];
    const dz = wr[2] - sh[2];
    const len2 = dx * dx + dy * dy + dz * dz || 1e-5;
    return ((x - sh[0]) * dx + (y - sh[1]) * dy + (z - sh[2]) * dz) / len2;
  };

  const parts = [];
  const topType = spec.outfit.top;
  const isShortSleeve = topType === 'tee' || topType === 'dress';
  const isJumpsuit = topType === 'jumpsuit';
  const topOffset = topType === 'tee' ? 0.0045 : 0.0072;
  const topRoughness = topType === 'leather_jacket' ? 0.36 : topType === 'suit' ? 0.7 : 0.82;
  const topMetal = topType === 'leather_jacket' ? 0.08 : 0.0;

  // 1. Top shell
  const topShell = extractConformedShell(
    evaluated,
    (v) => {
      const y = positions[v * 3 + 1];
      const arm = regions.arms[v];
      if (arm > 0.35) {
        const t = armProgress(v);
        const maxT = isShortSleeve ? 0.36 : 0.92;
        return t >= -0.05 && t <= maxT;
      }
      if (isJumpsuit) {
        return y >= ankleY + 0.025 && y <= neckY - 0.005;
      }
      const hemY = topType === 'jacket' || topType === 'leather_jacket' || topType === 'suit'
        ? hipsY - 0.075
        : hipsY - 0.035;
      return y >= hemY && y <= neckY - 0.012;
    },
    topOffset,
  );
  if (topShell) {
    parts.push({
      name: 'OutfitTop',
      arrays: topShell,
      material: {
        name: 'TopMaterial',
        pbrMetallicRoughness: {
          baseColorFactor: hexToLinearRgb(spec.outfit.topColor),
          metallicFactor: topMetal,
          roughnessFactor: topRoughness,
        },
        doubleSided: true,
      },
    });
  }

  // Dress skirt extension
  if (topType === 'dress') {
    parts.push({
      name: 'OutfitDressSkirt',
      arrays: buildSkirtShell(evaluated, 1.05),
      material: {
        name: 'DressSkirtMaterial',
        pbrMetallicRoughness: {
          baseColorFactor: hexToLinearRgb(spec.outfit.topColor),
          metallicFactor: 0,
          roughnessFactor: 0.82,
        },
        doubleSided: true,
      },
    });
  }

  // 2. Bottom shell
  const bottomType = spec.outfit.bottom;
  if (!isJumpsuit && bottomType !== 'none') {
    if (bottomType === 'skirt') {
      parts.push({
        name: 'OutfitBottom',
        arrays: buildSkirtShell(evaluated, 0.95),
        material: {
          name: 'BottomMaterial',
          pbrMetallicRoughness: {
            baseColorFactor: hexToLinearRgb(spec.outfit.bottomColor),
            metallicFactor: 0,
            roughnessFactor: 0.84,
          },
          doubleSided: true,
        },
      });
    } else {
      const minY = bottomType === 'shorts' ? kneeY + 0.07 : ankleY + 0.025;
      const bottomShell = extractConformedShell(
        evaluated,
        (v) => {
          const y = positions[v * 3 + 1];
          if (regions.arms[v] > 0.3) return false;
          return y >= minY && y <= waistY - 0.015;
        },
        0.0055,
      );
      if (bottomShell) {
        parts.push({
          name: 'OutfitBottom',
          arrays: bottomShell,
          material: {
            name: 'BottomMaterial',
            pbrMetallicRoughness: {
              baseColorFactor: hexToLinearRgb(spec.outfit.bottomColor),
              metallicFactor: 0,
              roughnessFactor: bottomType === 'trousers' ? 0.78 : 0.88,
            },
            doubleSided: true,
          },
        });
      }
    }
  }

  // 3. Footwear shell
  const footTopY = spec.outfit.footwear === 'boots' ? ankleY + 0.14 : ankleY + 0.032;
  const footShell = extractConformedShell(
    evaluated,
    (v) => positions[v * 3 + 1] <= footTopY,
    spec.outfit.footwear === 'boots' ? 0.0068 : 0.0055,
  );
  if (footShell) {
    parts.push({
      name: 'OutfitFootwear',
      arrays: footShell,
      material: {
        name: 'FootwearMaterial',
        pbrMetallicRoughness: {
          baseColorFactor: hexToLinearRgb(spec.outfit.footwearColor),
          metallicFactor: spec.outfit.footwear === 'boots' ? 0.08 : 0.02,
          roughnessFactor: spec.outfit.footwear === 'boots' ? 0.44 : 0.62,
        },
        doubleSided: true,
      },
    });
  }

  return parts;
}

/**
 * Build a realistic humanoid avatar GLB from a PortOS avatar spec using Meta's
 * Momentum Human Rig (MHR v1.2.2).
 *
 * Accepts an optional pre-loaded `model` (for fast unit tests) or loads/caches
 * MHR v1.2.2 from `assetsDir`.
 */
export async function buildMhrHumanoidGlb(rawSpec, options = {}) {
  options.signal?.throwIfAborted();
  const spec = normalizeAvatarSpec(rawSpec);
  const model = options.model || (await loadMhrModel({
    assetsDir: options.mhrAssetsDir || options.assetsDir,
    allowDownload: options.allowDownload,
    fetchFn: options.fetchFn,
    signal: options.signal,
  }));
  options.signal?.throwIfAborted();

  const evaluated = evaluateMhrBody(model, spec);
  const morphTargets = buildMhrFaceMorphTargets(model, evaluated);

  const parts = [
    {
      name: 'MhrBody',
      arrays: {
        positions: evaluated.positions,
        normals: evaluated.normals,
        joints: evaluated.joints,
        weights: evaluated.weights,
        indices: evaluated.indices,
      },
      morphTargets,
      material: {
        name: 'SkinMaterial',
        pbrMetallicRoughness: {
          baseColorFactor: hexToLinearRgb(spec.skin.tone),
          metallicFactor: 0,
          roughnessFactor: spec.skin.roughness,
        },
      },
    },
    {
      name: 'MhrEyes',
      arrays: buildMhrEyes(evaluated, spec),
      material: {
        name: 'EyeIrisMaterial',
        pbrMetallicRoughness: {
          baseColorFactor: hexToLinearRgb(spec.face.eyeColor),
          metallicFactor: 0.05,
          roughnessFactor: 0.16,
        },
      },
    },
  ];

  const hairArrays = buildMhrHair(evaluated, spec);
  if (hairArrays) {
    parts.push({
      name: 'MhrHair',
      arrays: hairArrays,
      material: {
        name: 'HairMaterial',
        pbrMetallicRoughness: {
          baseColorFactor: hexToLinearRgb(darkenHex(spec.hair.color, 0.94)),
          metallicFactor: 0.04,
          roughnessFactor: 0.68,
        },
        doubleSided: true,
      },
    });
  }

  parts.push(...buildMhrOutfits(evaluated, spec));

  const headCenter = [
    evaluated.specialJoints.head[0],
    (evaluated.specialJoints.leftEye[1] + evaluated.specialJoints.rightEye[1]) * 0.5,
    evaluated.specialJoints.head[2],
  ];

  const glb = packHumanoidGlb({
    spec,
    mixamoJoints: evaluated.mixamoJoints,
    headCenter,
    parts,
    generator: 'PortOS MHR Humanoid Avatar Builder (Apache-2.0 MHR v1.2.2 + MIT)',
    assetExtras: { backend: 'mhr' },
  });

  return {
    glb,
    byteLength: glb.byteLength,
    backendUsed: 'mhr',
    license: MHR_LICENSE_LABEL,
    skeleton: 'mixamo',
    boneCount: MIXAMO_JOINT_ORDER.length,
    morphCount: RIG_MOUTH_TARGETS.length,
    portraitCamera: { height: 0.42, target: headCenter },
    spec,
  };
}
