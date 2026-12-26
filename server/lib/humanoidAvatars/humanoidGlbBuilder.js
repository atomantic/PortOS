/**
 * Browser-safe shared glTF 2.0 (.glb) packer, Mixamo 17-bone skeleton helpers,
 * color utilities, and skinned mesh builder for PortOS humanoid avatar backends.
 */

import { HUMANOID_JOINT_PARENTS, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';

export const MIXAMO_JOINT_ORDER = Object.freeze([
  'hips', 'spine', 'chest', 'neck', 'head',
  'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
]);

export const MIXAMO_JOINT_INDEX = Object.freeze(
  Object.fromEntries(MIXAMO_JOINT_ORDER.map((joint, idx) => [joint, idx])),
);

export function hexToLinearRgb(hex) {
  const clean = String(hex || '#808080').replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return [toLin(r), toLin(g), toLin(b), 1];
}

export function darkenHex(hex, factor = 0.72) {
  const clean = String(hex || '#808080').replace('#', '');
  const ch = (i) => Math.max(0, Math.min(255, Math.round(Number.parseInt(clean.slice(i, i + 2), 16) * factor)));
  return `#${ch(0).toString(16).padStart(2, '0')}${ch(2).toString(16).padStart(2, '0')}${ch(4).toString(16).padStart(2, '0')}`;
}

export function pad4(buf) {
  const rem = buf.byteLength % 4;
  if (rem === 0) return buf;
  const out = new Uint8Array(buf.byteLength + (4 - rem));
  out.set(buf);
  return out;
}

export function bounds3(arr) {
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

export class HumanoidMeshBuilder {
  constructor({ winding = 'ccw', ellipsoidNormals = 'unit-direction' } = {}) {
    this.winding = winding;
    this.ellipsoidNormals = ellipsoidNormals;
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

  addQuad(a, bNextU, cNextV, dNextUV, winding = this.winding) {
    if (winding === 'cw') {
      this.addTri(a, cNextV, bNextU);
      this.addTri(bNextU, cNextV, dNextUV);
    } else {
      this.addTri(a, bNextU, cNextV);
      this.addTri(cNextV, bNextU, dNextUV);
    }
  }

  /** Add a skinned ellipsoid centered at (cx, cy, cz) with radii (rx, ry, rz). */
  addEllipsoid(
    cx,
    cy,
    cz,
    rx,
    ry,
    rz,
    j0,
    { segU = 16, segV = 12, deform = null, winding = this.winding, ellipsoidNormals = this.ellipsoidNormals } = {},
  ) {
    const start = this.positions.length / 3;
    for (let iv = 0; iv <= segV; iv++) {
      const v = (iv / segV) * Math.PI;
      const sinV = Math.sin(v);
      const cosV = Math.cos(v);
      for (let iu = 0; iu <= segU; iu++) {
        const u = (iu / segU) * Math.PI * 2;
        const ux = sinV * Math.cos(u);
        const uy = cosV;
        const uz = sinV * Math.sin(u);
        let lx = ux * rx;
        let ly = uy * ry;
        let lz = uz * rz;
        if (deform) {
          const out = deform(lx, ly, lz, ux, uy, uz);
          lx = out[0];
          ly = out[1];
          lz = out[2];
        }
        const useInverseRadius = !deform && ellipsoidNormals === 'inverse-radius';
        const nx = useInverseRadius ? ux / (rx || 1) : lx / (rx || 1);
        const ny = useInverseRadius ? uy / (ry || 1) : ly / (ry || 1);
        const nz = useInverseRadius ? uz / (rz || 1) : lz / (rz || 1);
        this.addVertex(cx + lx, cy + ly, cz + lz, nx, ny, nz, j0, 1);
      }
    }
    const stride = segU + 1;
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = start + iv * stride + iu;
        const bNextU = a + 1;
        const cNextV = a + stride;
        const dNextUV = cNextV + 1;
        this.addQuad(a, bNextU, cNextV, dNextUV, winding);
      }
    }
  }

  /** Add a tapered skinned limb/torso/hair tube between points p0 and p1. */
  addTaperedSegment(
    p0,
    p1,
    r0x,
    r0z,
    r1x,
    r1z,
    j0,
    j1 = j0,
    { segU = 14, segV = 6, profile = null, endCaps = true, winding = this.winding } = {},
  ) {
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
    sx /= sLen;
    sy /= sLen;
    sz /= sLen;
    const fx = ty * sz - tz * sy;
    const fy = tz * sx - tx * sz;
    const fz = tx * sy - ty * sx;

    const start = this.positions.length / 3;
    for (let iv = 0; iv <= segV; iv++) {
      const t = iv / segV;
      const cx = p0[0] + dx * t;
      const cy = p0[1] + dy * t;
      const cz = p0[2] + dz * t;
      const shape = profile ? profile(t) : 1;
      const rx = (r0x + (r1x - r0x) * t) * shape;
      const rz = (r0z + (r1z - r0z) * t) * shape;
      const w1 = j0 === j1 ? 0 : t;
      const w0 = 1 - w1;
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
          nx,
          ny,
          nz,
          j0,
          w0,
          j1,
          w1,
        );
      }
    }
    const stride = segU + 1;
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = start + iv * stride + iu;
        const bNextU = a + 1;
        const cNextV = a + stride;
        const dNextUV = cNextV + 1;
        this.addQuad(a, bNextU, cNextV, dNextUV, winding);
      }
    }
    if (endCaps) {
      const c0 = this.addVertex(p0[0], p0[1], p0[2], -tx, -ty, -tz, j0, 1, j1, 0);
      const c1 = this.addVertex(p1[0], p1[1], p1[2], tx, ty, tz, j0, 0, j1, 1);
      const topRow = start + segV * stride;
      for (let iu = 0; iu < segU; iu++) {
        if (winding === 'cw') {
          this.addTri(c0, start + iu, start + iu + 1);
          this.addTri(c1, topRow + iu + 1, topRow + iu);
        } else {
          this.addTri(c0, start + iu + 1, start + iu);
          this.addTri(c1, topRow + iu, topRow + iu + 1);
        }
      }
    }
  }

  /** Convenience wrapper for an open circular tube between points a and b. */
  addTube(a, b, rA, rB, jA, jB = jA, radialSegs = 16, rings = 6) {
    this.addTaperedSegment(a, b, rA, rA, rB, rB, jA, jB, {
      segU: radialSegs,
      segV: rings,
      endCaps: false,
    });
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
 * Pack humanoid mesh parts, the canonical 17-bone Mixamo skeleton, and 19 OpenXR
 * morph targets into a self-contained binary glTF 2.0 (.glb) Uint8Array.
 */
export function packHumanoidGlb({
  spec,
  mixamoJoints,
  headCenter,
  portraitCamera = { height: 0.42, target: headCenter },
  parts,
  materials: prebuiltMaterials = null,
  generator = 'PortOS Humanoid Avatar Builder',
  assetExtras = {},
}) {
  const chunks = [];
  const bufferViews = [];
  const accessors = [];
  let byteOffset = 0;

  const pushAccessor = (typedArray, componentType, type, count, extras = {}) => {
    const raw = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const padded = pad4(raw);
    const bvIdx = bufferViews.length;
    const bv = { buffer: 0, byteOffset, byteLength: raw.byteLength };
    if (extras.target !== undefined) bv.target = extras.target;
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

  // Build skeleton nodes (indices 1..17, node 0 is AvatarRoot)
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

  const ibmAccessor = pushAccessor(ibmArray, 5126, 'MAT4', MIXAMO_JOINT_ORDER.length);
  const skins = [{
    name: 'HumanoidRig',
    inverseBindMatrices: ibmAccessor,
    skeleton: nodeIndexOfJoint.hips,
    joints: jointNodeIndices,
  }];

  const materials = prebuiltMaterials ? [...prebuiltMaterials] : [];
  const meshes = [];

  for (const part of parts) {
    const arrays = part?.arrays || part?.builder?.toArrays?.();
    if (!arrays || arrays.positions.length === 0) continue;

    let matIdx;
    if (part.materialIndex !== undefined) {
      matIdx = part.materialIndex;
    } else {
      matIdx = materials.length;
      materials.push(part.material);
    }

    const { positions, normals, joints, weights, indices } = arrays;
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
      // Accessory meshes (eyes, lips) only need their own controls. A complete
      // head can share one inert delta buffer for controls on those accessories.
      const names = RIG_MOUTH_TARGETS.filter(name => part.morphTargets[name]);
      const accessorByDelta = new Map();
      primitive.targets = names.map((name) => {
        const deltaArr = part.morphTargets[name];
        if (!accessorByDelta.has(deltaArr)) {
          accessorByDelta.set(deltaArr, pushAccessor(deltaArr, 5126, 'VEC3', vCount, { target: 34962, ...bounds3(deltaArr) }));
        }
        return { POSITION: accessorByDelta.get(deltaArr) };
      });
      meshDef.weights = names.map(() => 0);
      meshDef.extras = { targetNames: names };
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
      generator,
      extras: {
        avatarSpecVersion: spec.version,
        style: spec.style,
        ...assetExtras,
        portraitCamera,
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
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);          // version 2
  view.setUint32(8, totalLength, true);
  view.setUint32(12, jsonChunk.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  glb.set(jsonChunk, 20);

  const binStart = 20 + jsonChunk.byteLength;
  view.setUint32(binStart, byteOffset, true);
  view.setUint32(binStart + 4, 0x004e4942, true); // 'BIN\0'
  let cursor = binStart + 8;
  for (const chunk of chunks) {
    glb.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return glb;
}
