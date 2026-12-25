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

import { HUMANOID_JOINT_PARENTS, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { loadMhrModel, MHR_LICENSE_LABEL } from './mhrAssets.js';
import {
  computeSmoothNormals,
  evaluateMhrBody,
  MHR_SPECIAL_JOINTS,
  MIXAMO_JOINT_ORDER,
} from './mhrEvaluator.js';

const JOINT_INDEX = Object.freeze(Object.fromEntries(MIXAMO_JOINT_ORDER.map((j, i) => [j, i])));

function hexToLinearRgb(hex) {
  const clean = String(hex || '#808080').replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return [toLin(r), toLin(g), toLin(b), 1];
}

function darkenHex(hex, factor = 0.72) {
  const clean = String(hex || '#808080').replace('#', '');
  const ch = (i) => Math.max(0, Math.min(255, Math.round(Number.parseInt(clean.slice(i, i + 2), 16) * factor)));
  return `#${ch(0).toString(16).padStart(2, '0')}${ch(2).toString(16).padStart(2, '0')}${ch(4).toString(16).padStart(2, '0')}`;
}

function pad4(buf) {
  const rem = buf.byteLength % 4;
  if (rem === 0) return buf;
  const out = new Uint8Array(buf.byteLength + (4 - rem));
  out.set(buf);
  return out;
}

function bounds3(arr) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < arr.length; i += 3) {
    const x = arr[i];
    const y = arr[i + 1];
    const z = arr[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

class SimpleMeshBuilder {
  constructor() {
    this.positions = [];
    this.normals = [];
    this.joints = [];
    this.weights = [];
    this.indices = [];
  }

  addVertex(x, y, z, nx, ny, nz, j0, w0 = 1, j1 = 0, w1 = 0) {
    const idx = this.positions.length / 3;
    this.positions.push(x, y, z);
    const len = Math.hypot(nx, ny, nz) || 1;
    this.normals.push(nx / len, ny / len, nz / len);
    const sum = w0 + w1 || 1;
    this.joints.push(j0, j1, 0, 0);
    this.weights.push(w0 / sum, w1 / sum, 0, 0);
    return idx;
  }

  addTri(a, b, c) {
    this.indices.push(a, b, c);
  }

  addEllipsoid(cx, cy, cz, rx, ry, rz, j0, segU = 18, segV = 12) {
    const base = this.positions.length / 3;
    for (let iv = 0; iv <= segV; iv++) {
      const v = (iv / segV) * Math.PI;
      const sinV = Math.sin(v);
      const cosV = Math.cos(v);
      for (let iu = 0; iu <= segU; iu++) {
        const u = (iu / segU) * Math.PI * 2;
        const nx = sinV * Math.cos(u);
        const ny = cosV;
        const nz = sinV * Math.sin(u);
        this.addVertex(cx + rx * nx, cy + ry * ny, cz + rz * nz, nx / (rx || 1), ny / (ry || 1), nz / (rz || 1), j0, 1);
      }
    }
    const stride = segU + 1;
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = base + iv * stride + iu;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        this.addTri(a, c, b);
        this.addTri(b, c, d);
      }
    }
  }

  addTube(a, b, rA, rB, jA, jB = jA, radialSegs = 16, rings = 6) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const len = Math.hypot(dx, dy, dz) || 1e-5;
    const tx = dx / len;
    const ty = dy / len;
    const tz = dz / len;
    const ref = Math.abs(ty) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = ty * ref[2] - tz * ref[1];
    let uy = tz * ref[0] - tx * ref[2];
    let uz = tx * ref[1] - ty * ref[0];
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
    const vx = ty * uz - tz * uy;
    const vy = tz * ux - tx * uz;
    const vz = tx * uy - ty * ux;

    const base = this.positions.length / 3;
    for (let ir = 0; ir <= rings; ir++) {
      const t = ir / rings;
      const cx = a[0] + dx * t;
      const cy = a[1] + dy * t;
      const cz = a[2] + dz * t;
      const r = rA + (rB - rA) * t;
      const wB = jA === jB ? 0 : t;
      const wA = 1 - wB;
      for (let is = 0; is <= radialSegs; is++) {
        const ang = (is / radialSegs) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const nx = ux * ca + vx * sa;
        const ny = uy * ca + vy * sa;
        const nz = uz * ca + vz * sa;
        this.addVertex(cx + nx * r, cy + ny * r, cz + nz * r, nx, ny, nz, jA, wA, jB, wB);
      }
    }
    const stride = radialSegs + 1;
    for (let ir = 0; ir < rings; ir++) {
      for (let is = 0; is < radialSegs; is++) {
        const i0 = base + ir * stride + is;
        const i1 = i0 + 1;
        const i2 = i0 + stride;
        const i3 = i2 + 1;
        this.addTri(i0, i2, i1);
        this.addTri(i1, i2, i3);
      }
    }
  }

  toArrays() {
    return {
      positions: new Float32Array(this.positions),
      normals: new Float32Array(this.normals),
      joints: new Uint16Array(this.joints),
      weights: new Float32Array(this.weights),
      indices: new Uint32Array(this.indices),
    };
  }
}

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

  const builder = new SimpleMeshBuilder();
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
      const legJoint = x >= 0 ? JOINT_INDEX.leftUpperLeg : JOINT_INDEX.rightUpperLeg;
      builder.addVertex(x, y, z, ca / rx, 0.12, sa / rz, JOINT_INDEX.hips, 1 - t * 0.55, legJoint, t * 0.55);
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
  const jawIdx = MHR_SPECIAL_JOINTS.jaw;

  // Extract per-vertex MHR jaw weight (joint 114)
  const jawWeights = new Float32Array(vCount);
  for (let v = 0; v < vCount; v++) {
    const base8 = v * 8;
    for (let k = 0; k < 8; k++) {
      const w = model.weights[base8 + k];
      if (w <= 1e-6) break;
      if (model.jointIds[base8 + k] === jawIdx) {
        jawWeights[v] = w;
        break;
      }
    }
  }

  const leftEye = specialJoints.leftEye;
  const rightEye = specialJoints.rightEye;
  const head = specialJoints.head;
  const eyeY = (leftEye[1] + rightEye[1]) * 0.5;
  const eyeSpan = Math.max(0.04, Math.abs(leftEye[0] - rightEye[0]));
  const mouthY = head[1] + (eyeY - head[1]) * 0.28;
  const mouthZ = leftEye[2] + 0.015;
  const mouthHalfW = eyeSpan * 0.45;
  const deltaScale = scaleToMeters * 100; // ~1.0 at 172 cm

  const targets = Object.create(null);
  for (const name of RIG_MOUTH_TARGETS) {
    const delta = new Float32Array(vCount * 3);
    for (let v = 0; v < vCount; v++) {
      const i = v * 3;
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];

      // Only touch head/face region
      if (y < head[1] - 0.1) continue;

      const jw = jawWeights[v];
      const frontMask = z > head[2] + 0.02 ? 1 : 0;
      const mouthDist = Math.hypot((x / (mouthHalfW * 1.4)), (y - mouthY) / 0.032);
      const lipMask = frontMask * Math.max(0, 1 - mouthDist);
      const upperLip = lipMask * (y >= mouthY ? 1 : 0);
      const lowerLip = lipMask * (y < mouthY ? 1 : 0);
      const leftMask = x > 0 ? Math.min(1, x / (mouthHalfW * 0.6)) : 0;
      const rightMask = x < 0 ? Math.min(1, -x / (mouthHalfW * 0.6)) : 0;

      let dx = 0;
      let dy = 0;
      let dz = 0;

      if (name === 'jaw_drop') {
        const w = Math.max(jw, lowerLip * 0.85);
        dy = -0.022 * w * deltaScale;
        dz = -0.005 * w * deltaScale;
      } else if (name === 'lip_pressor_l') {
        dy = (y >= mouthY ? -0.004 : 0.004) * lipMask * leftMask * deltaScale;
      } else if (name === 'lip_pressor_r') {
        dy = (y >= mouthY ? -0.004 : 0.004) * lipMask * rightMask * deltaScale;
      } else if (name === 'lip_pucker_l') {
        dx = -0.008 * lipMask * leftMask * deltaScale;
        dz = 0.011 * lipMask * leftMask * deltaScale;
      } else if (name === 'lip_pucker_r') {
        dx = 0.008 * lipMask * rightMask * deltaScale;
        dz = 0.011 * lipMask * rightMask * deltaScale;
      } else if (name === 'lip_stretcher_l') {
        dx = 0.01 * lipMask * leftMask * deltaScale;
      } else if (name === 'lip_stretcher_r') {
        dx = -0.01 * lipMask * rightMask * deltaScale;
      } else if (name === 'lip_funneler_lb') {
        dz = 0.01 * lowerLip * leftMask * deltaScale;
        dy = -0.005 * lowerLip * leftMask * deltaScale;
      } else if (name === 'lip_funneler_rb') {
        dz = 0.01 * lowerLip * rightMask * deltaScale;
        dy = -0.005 * lowerLip * rightMask * deltaScale;
      } else if (name === 'lip_funneler_lt') {
        dz = 0.01 * upperLip * leftMask * deltaScale;
        dy = 0.005 * upperLip * leftMask * deltaScale;
      } else if (name === 'lip_funneler_rt') {
        dz = 0.01 * upperLip * rightMask * deltaScale;
        dy = 0.005 * upperLip * rightMask * deltaScale;
      } else if (name === 'lip_corner_puller_l') {
        dx = 0.008 * lipMask * leftMask * deltaScale;
        dy = 0.009 * lipMask * leftMask * deltaScale;
      } else if (name === 'lip_corner_puller_r') {
        dx = -0.008 * lipMask * rightMask * deltaScale;
        dy = 0.009 * lipMask * rightMask * deltaScale;
      } else if (name === 'lip_suck_lb') {
        dz = -0.008 * lowerLip * leftMask * deltaScale;
        dy = 0.004 * lowerLip * leftMask * deltaScale;
      } else if (name === 'lip_suck_rb') {
        dz = -0.008 * lowerLip * rightMask * deltaScale;
        dy = 0.004 * lowerLip * rightMask * deltaScale;
      } else if (name === 'tongue_out') {
        const inner = frontMask * Math.max(0, 1 - Math.hypot(x / 0.02, (y - mouthY) / 0.015));
        dz = 0.012 * inner * deltaScale;
      } else if (name === 'tongue_up') {
        const inner = frontMask * Math.max(0, 1 - Math.hypot(x / 0.02, (y - mouthY) / 0.015));
        dy = 0.007 * inner * deltaScale;
      } else if (name === 'eyes_closed_l' || name === 'eyes_closed_r') {
        const eye = name === 'eyes_closed_l' ? leftEye : rightEye;
        const d = Math.hypot((x - eye[0]) / 0.022, (y - (eye[1] + 0.006)) / 0.014);
        if (d < 1 && z > eye[2] - 0.015) {
          dy = -0.011 * (1 - d) * deltaScale;
        }
      }

      if (dx || dy || dz) {
        delta[i] = dx;
        delta[i + 1] = dy;
        delta[i + 2] = dz;
      }
    }
    targets[name] = delta;
  }
  return targets;
}

/**
 * Measure the evaluated MHR skull bounds so hair meshes fit tightly without floating.
 */
function measureSkullBounds(evaluated) {
  const { positions, specialJoints, mixamoJoints } = evaluated;
  const neckY = mixamoJoints.neck[1];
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
  const headJ = JOINT_INDEX.head;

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

  const extra = new SimpleMeshBuilder();
  const { cx, cz, rx, rz, crownY, eyeY } = skull;
  const topY = crownY - rx * 0.28;

  if (style === 'short') {
    extra.addEllipsoid(cx, crownY - rx * 0.32, cz - 0.012, rx * 0.98 * Math.min(1.08, vol), rx * 0.46 * vol, rz * 0.92 * Math.min(1.08, vol), headJ, 18, 12);
  } else if (style === 'afro') {
    extra.addEllipsoid(cx, crownY - rx * 0.06, cz - 0.032, rx * 1.34 * vol, rx * 1.12 * vol, rz * 1.24 * vol, headJ, 22, 16);
  } else if (style === 'bob') {
    extra.addEllipsoid(cx, topY + 0.006, cz - 0.01, rx * 1.12 * vol, rx * 0.72 * vol, rz * 1.06 * vol, headJ, 18, 12);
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
    extra.addEllipsoid(cx, topY + 0.006, cz - 0.01, rx * 1.12 * vol, rx * 0.74 * vol, rz * 1.06 * vol, headJ, 18, 12);
    for (const side of [-1, 1]) {
      extra.addTube(
        [cx + side * rx * 0.86, topY - 0.01, cz - 0.012],
        [cx + side * rx * 1.08, eyeY - drop, cz - 0.032],
        0.044 * vol, 0.032 * vol, headJ, JOINT_INDEX.chest, 12, 6,
      );
    }
    extra.addTube(
      [cx, topY - 0.01, cz - rz * 0.72],
      [cx, eyeY - drop - 0.03, cz - rz * 0.95],
      rx * 0.88 * vol, rx * 0.96 * vol, headJ, JOINT_INDEX.chest, 14, 7,
    );
  } else if (style === 'ponytail') {
    extra.addEllipsoid(cx, topY + 0.004, cz - 0.01, rx * 1.04 * vol, rx * 0.64 * vol, rz * 1.0 * vol, headJ, 16, 12);
    extra.addTube(
      [cx, eyeY + 0.01, cz - rz * 0.92],
      [cx, eyeY - 0.24, cz - rz * 1.38],
      0.036 * vol, 0.02 * vol, headJ, JOINT_INDEX.chest, 12, 6,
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
  const headJ = JOINT_INDEX.head;
  const irisBuilder = new SimpleMeshBuilder();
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
      12,
      8,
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
  const lElbow = mixamoJoints.leftLowerArm;
  const lWrist = mixamoJoints.leftHand;
  const rShoulder = mixamoJoints.rightUpperArm;
  const rElbow = mixamoJoints.rightLowerArm;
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
      const leg = regions.legs[v];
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
 * Pack evaluated MHR parts, 17-bone Mixamo skeleton, and 19 OpenXR morph targets
 * into a self-contained binary glTF 2.0 (.glb) buffer.
 */
function packMhrGlb({ spec, mixamoJoints, headCenter, parts }) {
  const chunks = [];
  const bufferViews = [];
  const accessors = [];
  let byteOffset = 0;

  const pushAccessor = (typedArray, componentType, type, count, extras = {}) => {
    const raw = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const padded = pad4(raw);
    const bvIdx = bufferViews.length;
    const bv = { buffer: 0, byteOffset, byteLength: raw.byteLength };
    if (extras.target) bv.target = extras.target;
    bufferViews.push(bv);
    chunks.push(padded);
    byteOffset += padded.byteLength;

    const acc = { bufferView: bvIdx, componentType, count, type };
    if (extras.min) acc.min = extras.min;
    if (extras.max) acc.max = extras.max;
    const accIdx = accessors.length;
    accessors.push(acc);
    return accIdx;
  };

  const nodes = [{ name: 'AvatarRoot', children: [1] }];
  const childrenByJoint = Object.fromEntries(MIXAMO_JOINT_ORDER.map((j) => [j, []]));
  for (const joint of MIXAMO_JOINT_ORDER) {
    const parent = HUMANOID_JOINT_PARENTS[joint];
    if (parent) childrenByJoint[parent].push(joint);
  }

  const nodeIndexOfJoint = Object.fromEntries(MIXAMO_JOINT_ORDER.map((j, i) => [j, i + 1]));
  const jointNodeIndices = [];
  const ibmArray = new Float32Array(MIXAMO_JOINT_ORDER.length * 16);

  for (let i = 0; i < MIXAMO_JOINT_ORDER.length; i++) {
    const joint = MIXAMO_JOINT_ORDER[i];
    const parent = HUMANOID_JOINT_PARENTS[joint];
    const pos = mixamoJoints[joint];
    const parentPos = parent ? mixamoJoints[parent] : [0, 0, 0];
    const node = {
      name: SKELETON_BONE_MAPPINGS.mixamo[joint],
      translation: [pos[0] - parentPos[0], pos[1] - parentPos[1], pos[2] - parentPos[2]],
    };
    if (childrenByJoint[joint].length) {
      node.children = childrenByJoint[joint].map((c) => nodeIndexOfJoint[c]);
    }
    nodes.push(node);
    jointNodeIndices.push(nodeIndexOfJoint[joint]);

    const m = i * 16;
    ibmArray[m + 0] = 1;
    ibmArray[m + 5] = 1;
    ibmArray[m + 10] = 1;
    ibmArray[m + 15] = 1;
    ibmArray[m + 12] = -pos[0];
    ibmArray[m + 13] = -pos[1];
    ibmArray[m + 14] = -pos[2];
  }

  const ibmAccessor = pushAccessor(ibmArray, 5126, 'MAT4', MIXAMO_JOINT_ORDER.length);
  const skins = [{
    name: 'HumanoidRig',
    inverseBindMatrices: ibmAccessor,
    skeleton: nodeIndexOfJoint.hips,
    joints: jointNodeIndices,
  }];

  const materials = [];
  const meshes = [];

  for (const part of parts) {
    if (!part?.arrays || part.arrays.positions.length === 0) continue;
    const matIdx = materials.length;
    materials.push(part.material);

    const { positions, normals, joints, weights, indices } = part.arrays;
    const vCount = positions.length / 3;
    const posBounds = bounds3(positions);

    const primitive = {
      attributes: {
        POSITION: pushAccessor(positions, 5126, 'VEC3', vCount, { target: 34962, ...posBounds }),
        NORMAL: pushAccessor(normals, 5126, 'VEC3', vCount, { target: 34962 }),
        JOINTS_0: pushAccessor(joints, 5123, 'VEC4', vCount, { target: 34962 }),
        WEIGHTS_0: pushAccessor(weights, 5126, 'VEC4', vCount, { target: 34962 }),
      },
      indices: pushAccessor(indices, 5125, 'SCALAR', indices.length, { target: 34963 }),
      material: matIdx,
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

  const binPad = (4 - (byteOffset % 4)) % 4;
  if (binPad) {
    chunks.push(new Uint8Array(binPad));
    byteOffset += binPad;
  }

  const gltf = {
    asset: {
      version: '2.0',
      generator: 'PortOS MHR Humanoid Avatar Builder (Apache-2.0 MHR v1.2.2 + MIT)',
      extras: {
        avatarSpecVersion: spec.version,
        style: spec.style,
        backend: 'mhr',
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
  const jsonPad = (4 - (jsonBytesRaw.byteLength % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonBytesRaw.byteLength + jsonPad);
  jsonChunk.set(jsonBytesRaw);
  for (let i = jsonBytesRaw.byteLength; i < jsonChunk.byteLength; i++) jsonChunk[i] = 0x20;

  const totalLength = 12 + 8 + jsonChunk.byteLength + 8 + byteOffset;
  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true); // glTF
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLength, true);
  view.setUint32(12, jsonChunk.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true); // JSON
  glb.set(jsonChunk, 20);

  const binStart = 20 + jsonChunk.byteLength;
  view.setUint32(binStart, byteOffset, true);
  view.setUint32(binStart + 4, 0x004e4942, true); // BIN
  let cursor = binStart + 8;
  for (const chunk of chunks) {
    glb.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return glb;
}

/**
 * Build a realistic humanoid avatar GLB from a PortOS avatar spec using Meta's
 * Momentum Human Rig (MHR v1.2.2).
 *
 * Accepts an optional pre-loaded `model` (for fast unit tests) or loads/caches
 * MHR v1.2.2 from `assetsDir`.
 */
export async function buildMhrHumanoidGlb(rawSpec, options = {}) {
  const spec = normalizeAvatarSpec(rawSpec);
  const model = options.model || (await loadMhrModel({
    assetsDir: options.mhrAssetsDir || options.assetsDir,
    allowDownload: options.allowDownload,
    fetchFn: options.fetchFn,
  }));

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

  const glb = packMhrGlb({
    spec,
    mixamoJoints: evaluated.mixamoJoints,
    headCenter,
    parts,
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
