/**
 * MetaHuman skeleton and blendshape detector, portrait camera estimator, and
 * OpenXR voice-morph normalizer for user-exported Epic MetaHuman characters.
 *
 * License note: Created with MetaHuman (Epic). Use under the Unreal Engine
 * EULA; not for AI training. PortOS never bundles MetaHuman assets — this
 * module only inspects and wires user-supplied exports at import time.
 */

import { Box3 } from 'three/src/math/Box3.js';
import { Matrix4 } from 'three/src/math/Matrix4.js';
import { Quaternion } from 'three/src/math/Quaternion.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { inspectVoiceRigGlb, isRigCamera, MAX_VOICE_RIG_BYTES, RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { parseGlb, serializeGlb } from './glbContainer.js';
import { METAHUMAN_LICENSE_LABEL, METAHUMAN_LICENSE_NOTICE } from './humanoidAvatarSpec.js';

const GLTF_FLOAT = 5126;
const CANONICAL_JOINTS = Object.freeze(Object.keys(SKELETON_BONE_MAPPINGS.mixamo));
const SPEECH_MOUTH_TARGETS = Object.freeze(RIG_MOUTH_TARGETS.filter((t) => !t.startsWith('eyes_closed_')));
const MIN_SPEECH_TARGETS_FOR_LIP_SYNC = 4;

/**
 * MetaHuman / Unreal Engine skeleton bone aliases mapped to PortOS's 17 canonical
 * humanoid joints (matching `SKELETON_BONE_MAPPINGS`).
 */
const METAHUMAN_BONE_ALIASES = Object.freeze({
  hips: Object.freeze(['pelvis', 'root_pelvis', 'hips']),
  spine: Object.freeze(['spine_01', 'spine_02', 'spine1', 'spine']),
  chest: Object.freeze(['spine_03', 'spine_04', 'spine_05', 'spine2', 'chest']),
  neck: Object.freeze(['neck_01', 'neck_02', 'neck']),
  head: Object.freeze(['head', 'facial_c_facialroot']),
  leftUpperArm: Object.freeze(['upperarm_l', 'l_upperarm', 'leftupperarm']),
  leftLowerArm: Object.freeze(['lowerarm_l', 'l_lowerarm', 'leftlowerarm', 'forearm_l']),
  leftHand: Object.freeze(['hand_l', 'l_hand', 'lefthand']),
  rightUpperArm: Object.freeze(['upperarm_r', 'r_upperarm', 'rightupperarm']),
  rightLowerArm: Object.freeze(['lowerarm_r', 'r_lowerarm', 'rightlowerarm', 'forearm_r']),
  rightHand: Object.freeze(['hand_r', 'r_hand', 'righthand']),
  leftUpperLeg: Object.freeze(['thigh_l', 'l_thigh', 'leftupperleg', 'upleg_l']),
  leftLowerLeg: Object.freeze(['calf_l', 'l_calf', 'leftlowerleg', 'shin_l']),
  leftFoot: Object.freeze(['foot_l', 'l_foot', 'leftfoot']),
  rightUpperLeg: Object.freeze(['thigh_r', 'r_thigh', 'rightupperleg', 'upleg_r']),
  rightLowerLeg: Object.freeze(['calf_r', 'r_calf', 'rightlowerleg', 'shin_r']),
  rightFoot: Object.freeze(['foot_r', 'r_foot', 'rightfoot']),
});

/**
 * Prioritized source blendshape aliases for each of PortOS's 19 OpenXR speech
 * morph targets (`RIG_MOUTH_TARGETS`). Covers:
 * - OpenXR canonical names
 * - ARKit 52 blendshape names (LiveLink / Blender MetaHuman exports)
 * - MetaHuman RigLogic / DNA `CTRL_expressions_*` curve names
 */
export const OPENXR_MORPH_ALIASES = Object.freeze({
  jaw_drop: Object.freeze([
    'jaw_drop', 'jawOpen', 'CTRL_expressions_jawOpen', 'CTRL_expressions_mouthJawOpen',
  ]),
  lip_pressor_l: Object.freeze([
    'lip_pressor_l', 'mouthPressLeft', 'CTRL_expressions_mouthPressL', 'mouthPressL',
  ]),
  lip_pressor_r: Object.freeze([
    'lip_pressor_r', 'mouthPressRight', 'CTRL_expressions_mouthPressR', 'mouthPressR',
  ]),
  lip_pucker_l: Object.freeze([
    'lip_pucker_l', 'mouthPuckerLeft', 'CTRL_expressions_mouthLipsPurseUL',
    'CTRL_expressions_mouthLipsPurseDL', 'CTRL_expressions_mouthPuckerL', 'mouthPucker',
  ]),
  lip_pucker_r: Object.freeze([
    'lip_pucker_r', 'mouthPuckerRight', 'CTRL_expressions_mouthLipsPurseUR',
    'CTRL_expressions_mouthLipsPurseDR', 'CTRL_expressions_mouthPuckerR', 'mouthPucker',
  ]),
  lip_stretcher_l: Object.freeze([
    'lip_stretcher_l', 'mouthStretchLeft', 'CTRL_expressions_mouthStretchL', 'mouthStretchL',
  ]),
  lip_stretcher_r: Object.freeze([
    'lip_stretcher_r', 'mouthStretchRight', 'CTRL_expressions_mouthStretchR', 'mouthStretchR',
  ]),
  lip_funneler_lb: Object.freeze([
    'lip_funneler_lb', 'mouthFunnelLowerLeft', 'CTRL_expressions_mouthFunnelDL', 'mouthFunnel',
  ]),
  lip_funneler_rb: Object.freeze([
    'lip_funneler_rb', 'mouthFunnelLowerRight', 'CTRL_expressions_mouthFunnelDR', 'mouthFunnel',
  ]),
  lip_funneler_lt: Object.freeze([
    'lip_funneler_lt', 'mouthFunnelUpperLeft', 'CTRL_expressions_mouthFunnelUL', 'mouthFunnel',
  ]),
  lip_funneler_rt: Object.freeze([
    'lip_funneler_rt', 'mouthFunnelUpperRight', 'CTRL_expressions_mouthFunnelUR', 'mouthFunnel',
  ]),
  lip_corner_puller_l: Object.freeze([
    'lip_corner_puller_l', 'mouthSmileLeft', 'CTRL_expressions_mouthCornerPullL', 'mouthCornerPullL',
  ]),
  lip_corner_puller_r: Object.freeze([
    'lip_corner_puller_r', 'mouthSmileRight', 'CTRL_expressions_mouthCornerPullR', 'mouthCornerPullR',
  ]),
  lip_suck_lb: Object.freeze([
    'lip_suck_lb', 'CTRL_expressions_mouthLipsTowardsDL', 'CTRL_expressions_mouthSuckDL', 'mouthRollLower',
  ]),
  lip_suck_rb: Object.freeze([
    'lip_suck_rb', 'CTRL_expressions_mouthLipsTowardsDR', 'CTRL_expressions_mouthSuckDR', 'mouthRollLower',
  ]),
  tongue_out: Object.freeze([
    'tongue_out', 'tongueOut', 'CTRL_expressions_tongueOut',
  ]),
  tongue_up: Object.freeze([
    'tongue_up', 'tongueUp', 'CTRL_expressions_tongueUp', 'CTRL_expressions_tongueTipUp',
  ]),
  eyes_closed_l: Object.freeze([
    'eyes_closed_l', 'eyeBlinkLeft', 'CTRL_expressions_eyeBlinkL', 'eyeBlinkL',
  ]),
  eyes_closed_r: Object.freeze([
    'eyes_closed_r', 'eyeBlinkRight', 'CTRL_expressions_eyeBlinkR', 'eyeBlinkR',
  ]),
});

const normalizeKey = (name) => String(name || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

// DCC exporters often prepend the mesh or blendshape namespace. Match only
// a complete known control at a boundary, so e.g. counterjawOpen stays unrelated.
const MORPH_SUFFIX = new RegExp(`(?:^|[.:|/ _-])(${Object.values(OPENXR_MORPH_ALIASES).flat().join('|')})$`, 'i');

const stripBonePrefix = (name) => {
  let cleaned = String(name || '').trim();
  const lastSep = Math.max(cleaned.lastIndexOf(':'), cleaned.lastIndexOf('|'), cleaned.lastIndexOf('/'));
  if (lastSep >= 0) cleaned = cleaned.slice(lastSep + 1);
  return cleaned;
};

const classifyMorphName = (name) => {
  const raw = String(name || '').trim();
  if (RIG_MOUTH_TARGETS.includes(raw)) return 'openxr';
  if (/^ctrl_expressions_/i.test(raw) || /_[lr]$/i.test(raw) || /_(ul|ur|dl|dr)$/i.test(raw)) return 'metahuman';
  if (/^(jaw|mouth|eye|brow|cheek|nose|tongue)[A-Z]/.test(raw)) return 'arkit';
  return 'other';
};

/**
 * Detect skeleton convention (MetaHuman / Mixamo / CC3 / custom) and map bones
 * to PortOS's 17 canonical humanoid joints.
 */
export function detectSkeleton(doc) {
  const nodes = Array.isArray(doc?.nodes) ? doc.nodes : [];
  const jointIndices = new Set();
  for (const skin of (Array.isArray(doc?.skins) ? doc.skins : [])) {
    for (const idx of (Array.isArray(skin?.joints) ? skin.joints : [])) {
      if (Number.isInteger(idx) && idx >= 0 && idx < nodes.length) jointIndices.add(idx);
    }
  }
  const boneNames = jointIndices.size > 0
    ? [...jointIndices].map((idx) => nodes[idx]?.name).filter((n) => typeof n === 'string' && n.trim())
    : nodes.map((n) => n?.name).filter((n) => typeof n === 'string' && n.trim());

  const byNormalized = new Map();
  for (const rawName of boneNames) {
    const fullNorm = normalizeKey(rawName);
    const strippedNorm = normalizeKey(stripBonePrefix(rawName));
    if (fullNorm && !byNormalized.has(fullNorm)) byNormalized.set(fullNorm, rawName);
    if (strippedNorm && !byNormalized.has(strippedNorm)) byNormalized.set(strippedNorm, rawName);
  }

  const scoreConvention = (table) => {
    const boneMap = {};
    for (const joint of CANONICAL_JOINTS) {
      const candidates = Array.isArray(table[joint]) ? table[joint] : [table[joint]];
      for (const cand of candidates) {
        const match = byNormalized.get(normalizeKey(cand));
        if (match) {
          boneMap[joint] = match;
          break;
        }
      }
    }
    return boneMap;
  };

  const candidates = [
    { name: 'metahuman', map: scoreConvention(METAHUMAN_BONE_ALIASES) },
    { name: 'mixamo', map: scoreConvention(SKELETON_BONE_MAPPINGS.mixamo) },
    { name: 'cc3', map: scoreConvention(SKELETON_BONE_MAPPINGS.cc3) },
  ];
  candidates.sort((a, b) => Object.keys(b.map).length - Object.keys(a.map).length);

  const best = candidates[0];
  const mappedJointCount = Object.keys(best.map).length;
  const skeleton = mappedJointCount >= 4
    ? best.name
    : jointIndices.size > 0 ? 'custom' : 'none';
  const boneMap = mappedJointCount >= 4 ? best.map : {};
  const unmappedJoints = CANONICAL_JOINTS.filter((j) => !Object.hasOwn(boneMap, j));

  return {
    skeleton,
    boneCount: jointIndices.size || Object.keys(boneMap).length,
    mappedJointCount: Object.keys(boneMap).length,
    boneMap,
    unmappedJoints,
  };
}

function extractMeshTargetNames(mesh) {
  if (Array.isArray(mesh?.extras?.targetNames)) return mesh.extras.targetNames;
  const primNames = mesh?.primitives?.[0]?.extras?.targetNames;
  if (Array.isArray(primNames)) return primNames;
  return [];
}

function sanitizeTargetNames(names) {
  const used = new Set();
  return names.map((raw, idx) => {
    let clean = String(raw || `target_${idx}`).replace(/[^a-z0-9_]/gi, '_').slice(0, 120);
    if (!clean) clean = `target_${idx}`;
    let candidate = clean;
    let suffix = 1;
    while (used.has(candidate)) {
      candidate = `${clean.slice(0, 112)}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  });
}

const isZeroVector = value => Array.isArray(value) && value.length === 3 && value.every(n => n === 0);

// Re-imported GLBs can have multiple names for one POSITION accessor and
// zero-delta placeholders. Compare accessor IDs across every material without
// scanning vertex buffers. One part may be stationary while another moves.
function morphSourceKey(doc, mesh, slot) {
  if (!Array.isArray(mesh.primitives) || !mesh.primitives.length) return slot;
  const positions = [];
  let moving = false;
  for (const prim of mesh.primitives) {
    const id = prim?.targets?.[slot]?.POSITION;
    if (!Number.isInteger(id)) return slot;
    const acc = doc.accessors?.[id];
    if (!isZeroVector(acc?.min) || !isZeroVector(acc?.max)) moving = true;
    positions.push(id);
  }
  return moving ? positions.join(',') : null;
}

/**
 * Inspect all meshes for ARKit 52, MetaHuman CTRL_expressions, or OpenXR face
 * morph targets and build a mapping to PortOS's 19 `RIG_MOUTH_TARGETS`.
 */
export function detectFaceMorphs(doc, sceneMeshes) {
  const meshes = Array.isArray(doc?.meshes) ? doc.meshes : [];
  let best = null;

  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex += 1) {
    if (sceneMeshes && !sceneMeshes.has(meshIndex)) continue;
    const mesh = meshes[meshIndex];
    const targetNames = extractMeshTargetNames(mesh);
    if (!targetNames.length) continue;

    const indexByNorm = new Map();
    const prefixedByNorm = new Map();
    const formats = new Set();
    targetNames.forEach((name, idx) => {
      if (typeof name !== 'string' || !name.trim()) return;
      const control = MORPH_SUFFIX.exec(name.trim())?.[1] ?? name;
      const key = normalizeKey(control);
      const index = control === name ? indexByNorm : prefixedByNorm;
      if (key && !index.has(key)) index.set(key, { idx, name });
      const kind = classifyMorphName(control);
      if (kind !== 'other') formats.add(kind);
    });

    const mappedMorphs = {};
    const mappedIndices = {};
    const speechSources = new Set();
    for (const openXrName of RIG_MOUTH_TARGETS) {
      const aliases = OPENXR_MORPH_ALIASES[openXrName] || [openXrName];
      const candidates = aliases.map(normalizeKey).flatMap(key => [indexByNorm.get(key), prefixedByNorm.get(key)]);
      for (const hit of candidates) {
        if (!hit) continue;
        const source = morphSourceKey(doc, mesh, hit.idx);
        if (source === null) continue;
        if (SPEECH_MOUTH_TARGETS.includes(openXrName)) speechSources.add(source);
        mappedMorphs[openXrName] = hit.name;
        mappedIndices[openXrName] = hit.idx;
        break;
      }
    }

    const matchedCount = Object.keys(mappedMorphs).length;
    // A single ARKit mouthFunnel may feed four OpenXR slots. Those are still
    // only one independent expression when deciding whether this face can speak.
    const mappedSpeechCount = speechSources.size;
    const hasSpeechControls = Number.isInteger(mappedIndices.jaw_drop) && mappedSpeechCount >= MIN_SPEECH_TARGETS_FOR_LIP_SYNC;
    if (!best || (hasSpeechControls !== best.hasSpeechControls ? hasSpeechControls : matchedCount > best.matchedCount)) {
      const morphFormat = formats.size === 0
        ? 'none'
        : formats.size === 1 ? [...formats][0] : 'mixed';
      best = {
        meshIndex,
        meshName: mesh.name || `mesh_${meshIndex}`,
        sourceMorphCount: targetNames.length,
        matchedCount,
        mappedSpeechCount,
        hasSpeechControls,
        morphFormat,
        mappedMorphs,
        mappedIndices,
        unmappedOpenXrTargets: RIG_MOUTH_TARGETS.filter((t) => !Object.hasOwn(mappedMorphs, t)),
      };
    }
  }

  return best || {
    meshIndex: -1,
    meshName: null,
    sourceMorphCount: 0,
    matchedCount: 0,
    mappedSpeechCount: 0,
    hasSpeechControls: false,
    morphFormat: 'none',
    mappedMorphs: {},
    mappedIndices: {},
    unmappedOpenXrTargets: [...RIG_MOUTH_TARGETS],
  };
}

const finiteTuple = (value, length) => Array.isArray(value) && value.length === length && value.every(Number.isFinite);

// Follow the same scene as GLTFLoader. A file can have several LOD scenes
// and the mesh with the most controls might never appear in the call.
function sceneMeshTransforms(doc) {
  const roots = doc.scenes?.[doc.scene ?? 0]?.nodes;
  if (!Array.isArray(roots)) return null;
  const meshes = new Map();
  const worlds = new Map();
  const pending = roots.map(index => ({ index, parent: null }));
  while (pending.length) {
    const { index, parent } = pending.pop();
    if (!Number.isInteger(index) || worlds.has(index)) continue;
    const node = doc.nodes[index];
    if (!node) continue;
    const world = new Matrix4();
    if (finiteTuple(node.matrix, 16)) world.fromArray(node.matrix);
    else world.compose(
      finiteTuple(node.translation, 3) ? new Vector3().fromArray(node.translation) : new Vector3(),
      finiteTuple(node.rotation, 4) ? new Quaternion().fromArray(node.rotation) : new Quaternion(),
      finiteTuple(node.scale, 3) ? new Vector3().fromArray(node.scale) : new Vector3(1, 1, 1),
    );
    if (parent) world.premultiply(parent);
    worlds.set(index, world);
    if (Number.isInteger(node.mesh)) meshes.set(node.mesh, { world, skin: node.skin });
    if (Array.isArray(node.children)) {
      for (const child of node.children) pending.push({ index: child, parent: world });
    }
  }
  return { meshes, worlds };
}

// parseGlb already bounds each dense accessor, including interleaved data.
// Read in place so inspecting a face never duplicates its vertex buffers.
function skinAttribute(doc, bytes, index, type, allowed) {
  const acc = Number.isInteger(index) ? doc.accessors[index] : null;
  if (acc?.type !== type || !allowed.includes(acc.componentType)) return null;
  const view = doc.bufferViews[acc.bufferView];
  const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const size = acc.componentType === GLTF_FLOAT ? 4 : acc.componentType === 5123 ? 2 : 1;
  const stride = view.byteStride ?? size * (type === 'MAT4' ? 16 : type === 'VEC3' ? 3 : 4);
  return {
    count: acc.count,
    read(row, column) {
      const at = offset + row * stride + column * size;
      if (size === 4) return bytes.getFloat32(at, true);
      return size === 2 ? bytes.getUint16(at, true) : bytes.getUint8(at);
    },
  };
}

// glTF skins place vertices with jointWorld × inverseBind. Applying the mesh
// transform again can shrink metre-space vertices to centimetres. Only the
// four influences used by Three for that vertex contribute to its position.
function skinnedFaceBounds(doc, bin, skinIndex, worlds, mesh) {
  const skin = doc.skins?.[skinIndex];
  if (!Array.isArray(skin?.joints) || !Array.isArray(mesh?.primitives)) return null;
  const bytes = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const inverse = skinAttribute(doc, bytes, skin.inverseBindMatrices, 'MAT4', [GLTF_FLOAT]);
  if (skin.inverseBindMatrices !== undefined && (!inverse || inverse.count < skin.joints.length)) return null;
  const palette = new Map();
  function matrixFor(id) {
    const world = worlds.get(skin.joints[id]);
    if (!world || !inverse) return world;
    if (!palette.has(id)) {
      const transform = new Matrix4();
      for (let j = 0; j < 16; j++) transform.elements[j] = inverse.read(id, j);
      palette.set(id, transform.premultiply(world));
    }
    return palette.get(id);
  }

  const bounds = new Box3();
  const position = new Vector3();
  const weighted = new Vector3();
  const temp = new Vector3();
  const visited = new Set();
  let remaining = bin.byteLength;
  for (const prim of mesh.primitives) {
    const { POSITION, JOINTS_0, WEIGHTS_0 } = prim?.attributes ?? {};
    const points = skinAttribute(doc, bytes, POSITION, 'VEC3', [GLTF_FLOAT]);
    const joints = skinAttribute(doc, bytes, JOINTS_0, 'VEC4', [5121, 5123]);
    const weights = skinAttribute(doc, bytes, WEIGHTS_0, 'VEC4', [5121, 5123, GLTF_FLOAT]);
    if (!points || joints?.count !== points.count || weights?.count !== points.count) return null;
    // Repeated material references and overlapping views cannot amplify work
    // beyond one dense float position stream the size of the entire buffer.
    const key = [POSITION, JOINTS_0, WEIGHTS_0].join(',');
    if (visited.has(key)) continue;
    visited.add(key);
    remaining -= points.count * 12;
    if (remaining < 0) return null;
    for (let i = 0; i < points.count; i++) {
      position.set(points.read(i, 0), points.read(i, 1), points.read(i, 2));
      weighted.set(0, 0, 0);
      let total = 0;
      for (let j = 0; j < 4; j++) {
        const weight = weights.read(i, j);
        if (weight === 0) continue;
        if (!Number.isFinite(weight) || weight < 0) return null;
        const matrix = matrixFor(joints.read(i, j));
        if (!matrix) return null;
        weighted.addScaledVector(temp.copy(position).applyMatrix4(matrix), weight);
        total += weight;
      }
      // Three gives a zero-sum vertex to its first joint. Otherwise dividing
      // by the total also normalizes integer weights (255 or 65535).
      if (total) weighted.divideScalar(total);
      else {
        const first = matrixFor(joints.read(i, 0));
        if (!first) return null;
        weighted.copy(position).applyMatrix4(first);
      }
      bounds.expandByPoint(weighted);
    }
  }
  return bounds.isEmpty() ? null : bounds;
}

function estimatePortraitCamera(doc, bin, scene, faceIndex) {
  // PortOS exports can put the strongest speech controls on the tongue.
  // Preserve the builder's framing instead of cropping to that single mesh.
  const { avatarSpecVersion, portraitCamera } = doc.asset.extras ?? {};
  if (Number.isInteger(avatarSpecVersion) && avatarSpecVersion > 0 && isRigCamera(portraitCamera)) {
    return { height: portraitCamera.height, target: portraitCamera.target };
  }
  const bounds = new Box3();
  for (const [index, mesh] of doc.meshes.entries()) {
    const instance = scene?.meshes.get(index);
    if (scene && !instance) continue;
    if (faceIndex >= 0 && index !== faceIndex) continue;
    const local = new Box3();
    for (const prim of (Array.isArray(mesh?.primitives) ? mesh.primitives : [])) {
      const pos = prim?.attributes?.POSITION;
      const acc = Number.isInteger(pos) ? doc.accessors[pos] : null;
      if (finiteTuple(acc?.min, 3) && finiteTuple(acc.max, 3)) {
        local.expandByPoint(new Vector3().fromArray(acc.min));
        local.expandByPoint(new Vector3().fromArray(acc.max));
      }
    }
    const skinned = index === faceIndex && Number.isInteger(instance?.skin)
      ? skinnedFaceBounds(doc, bin, instance.skin, scene.worlds, mesh)
      : null;
    if (!skinned && instance) local.applyMatrix4(instance.world);
    bounds.union(skinned ?? local);
  }

  const size = bounds.getSize(new Vector3());
  const target = bounds.getCenter(new Vector3());
  if (size.y <= 0 || ![...size, ...target].every(Number.isFinite)) {
    return { height: 0.45, target: [0, 1.55, 0] };
  }
  // glTF units are metres. A separate face mesh needs headroom around its
  // full silhouette. Only crop to the top of a combined body and face mesh.
  const headOnly = size.y < 0.65;
  const height = headOnly ? Math.max(size.x, size.y) * 1.4 : Math.max(0.42, size.y * 0.28);
  if (!headOnly) target.y = bounds.max.y - height * 0.42;
  return { height, target: target.toArray() };
}

function validateFacePrimitives(doc, primitives, expectedTargetCount) {
  if (!Array.isArray(primitives) || primitives.length === 0) return false;
  for (const prim of primitives) {
    const posIdx = prim?.attributes?.POSITION;
    const posAcc = Number.isInteger(posIdx) ? doc.accessors[posIdx] : null;
    if (!posAcc || posAcc.type !== 'VEC3' || posAcc.componentType !== GLTF_FLOAT || posAcc.count <= 0) {
      return false;
    }
    if (!Array.isArray(prim.targets) || prim.targets.length !== expectedTargetCount) {
      return false;
    }
    for (const target of prim.targets) {
      const tIdx = target?.POSITION;
      const tAcc = Number.isInteger(tIdx) ? doc.accessors[tIdx] : null;
      if (!tAcc || tAcc.type !== 'VEC3' || tAcc.componentType !== GLTF_FLOAT || tAcc.count !== posAcc.count) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Inspect a MetaHuman GLB and wire all 19 OpenXR speech morph targets
 * (`RIG_MOUTH_TARGETS`) onto the detected face mesh so PortOS's voice lip-sync
 * driver works out of the box without modifying source geometry.
 */
export function normalizeMetaHumanGlb(inputBytes) {
  const { doc, bin } = parseGlb(inputBytes);
  const skeletonInfo = detectSkeleton(doc);
  const scene = sceneMeshTransforms(doc);
  const faceInfo = detectFaceMorphs(doc, scene?.meshes);
  const portraitCamera = estimatePortraitCamera(doc, bin, scene, faceInfo.meshIndex);
  const warnings = [];

  if (skeletonInfo.skeleton === 'none') {
    warnings.push('No skeletal rig detected. Bone posing is unavailable.');
  } else if (skeletonInfo.mappedJointCount < 10) {
    warnings.push(`Only ${skeletonInfo.mappedJointCount}/17 canonical humanoid bones were matched (${skeletonInfo.skeleton}).`);
  }

  let outputGlb = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  let voiceLipSyncReady = false;
  let lipSyncStatus = 'none';
  let morphCount = 0;

  if (faceInfo.meshIndex >= 0 && faceInfo.matchedCount > 0) {
    const nextDoc = structuredClone(doc);
    const mesh = nextDoc.meshes[faceInfo.meshIndex];
    const existingNames = sanitizeTargetNames(extractMeshTargetNames(mesh));
    const primitives = Array.isArray(mesh.primitives) ? mesh.primitives : [];

    if (validateFacePrimitives(nextDoc, primitives, existingNames.length)) {
      const padStart = (4 - (bin.byteLength % 4)) % 4;
      const missingOpenXr = RIG_MOUTH_TARGETS.filter((name) => !existingNames.includes(name));
      const needsZeroDelta = missingOpenXr.some((name) => !Number.isInteger(faceInfo.mappedIndices[name]));

      // Pre-compute exact zero-delta bytes BEFORE allocating so we enforce the 128 MiB cap first.
      const uniqueVertexCounts = new Set();
      if (needsZeroDelta) {
        for (const prim of primitives) {
          uniqueVertexCounts.add(nextDoc.accessors[prim.attributes.POSITION].count);
        }
      }
      let extraBytesNeeded = padStart;
      for (const count of uniqueVertexCounts) {
        extraBytesNeeded += count * 3 * 4;
      }
      if (bin.byteLength + extraBytesNeeded > MAX_VOICE_RIG_BYTES) {
        throw new Error('Normalized MetaHuman GLB would exceed the 128 MiB size limit.');
      }

      const extraBinChunks = [];
      let nextBinOffset = bin.byteLength;
      if (padStart > 0) {
        extraBinChunks.push(new Uint8Array(padStart));
        nextBinOffset += padStart;
      }

      const zeroAccessorByCount = new Map();
      const getZeroPositionAccessor = (vertexCount) => {
        if (zeroAccessorByCount.has(vertexCount)) return zeroAccessorByCount.get(vertexCount);
        const byteLength = vertexCount * 3 * 4;
        const zeros = new Uint8Array(byteLength);
        const bvIndex = nextDoc.bufferViews.length;
        nextDoc.bufferViews.push({ buffer: 0, byteOffset: nextBinOffset, byteLength });
        extraBinChunks.push(zeros);
        nextBinOffset += byteLength;

        const accIndex = nextDoc.accessors.length;
        nextDoc.accessors.push({
          bufferView: bvIndex,
          componentType: GLTF_FLOAT,
          count: vertexCount,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [0, 0, 0],
        });
        zeroAccessorByCount.set(vertexCount, accIndex);
        return accIndex;
      };

      const nextNames = [...existingNames];
      const nextWeights = Array.isArray(mesh.weights) && mesh.weights.length === existingNames.length
        ? [...mesh.weights]
        : existingNames.map(() => 0);

      for (const openXrName of RIG_MOUTH_TARGETS) {
        const srcIdx = faceInfo.mappedIndices[openXrName];
        const existing = existingNames.indexOf(openXrName);
        if (existing >= 0) {
          // Older imports padded unrecognized prefixed controls. Reuse the
          // exact slot so animation weights stay aligned on re-import.
          if (Number.isInteger(srcIdx) && srcIdx !== existing && morphSourceKey(nextDoc, mesh, existing) === null) {
            for (const prim of primitives) prim.targets[existing] = { ...prim.targets[srcIdx] };
          }
          continue;
        }
        nextNames.push(openXrName);
        nextWeights.push(0);

        for (const prim of primitives) {
          if (Number.isInteger(srcIdx) && prim.targets[srcIdx]) {
            prim.targets.push({ ...prim.targets[srcIdx] });
          } else {
            const vertexCount = nextDoc.accessors[prim.attributes.POSITION].count;
            prim.targets.push({ POSITION: getZeroPositionAccessor(vertexCount) });
          }
        }
      }

      mesh.extras = { ...(mesh.extras || {}), targetNames: nextNames };
      mesh.weights = nextWeights;

      let nextBin = bin;
      if (extraBinChunks.length > 0) {
        const merged = new Uint8Array(nextBinOffset);
        merged.set(bin, 0);
        let cursor = bin.byteLength;
        for (const chunk of extraBinChunks) {
          merged.set(chunk, cursor);
          cursor += chunk.byteLength;
        }
        nextBin = merged;
      }

      nextDoc.asset.extras ??= {};
      if (typeof nextDoc.asset.extras === 'object' && !Array.isArray(nextDoc.asset.extras)) {
        nextDoc.asset.extras.portraitCamera = portraitCamera;
      }
      const candidateGlb = serializeGlb(nextDoc, nextBin);
      // Validate the exact final GLB against PortOS's strict voice rig validator.
      inspectVoiceRigGlb(candidateGlb);
      outputGlb = candidateGlb;
      morphCount = RIG_MOUTH_TARGETS.length;

      if (faceInfo.hasSpeechControls) {
        voiceLipSyncReady = true;
        lipSyncStatus = 'ready';
      } else {
        voiceLipSyncReady = false;
        lipSyncStatus = 'partial';
        const detail = Number.isInteger(faceInfo.mappedIndices.jaw_drop)
          ? `Matched ${faceInfo.mappedSpeechCount} distinct speech shapes. Provide at least ${MIN_SPEECH_TARGETS_FOR_LIP_SYNC}.`
          : 'Add a jaw opening shape such as jawOpen.';
        warnings.push(`Voice lip sync is partial. ${detail}`);
      }
    } else {
      warnings.push('Face mesh morph target accessors were inconsistent; kept original GLB without OpenXR remapping.');
    }
  } else {
    warnings.push('No ARKit 52, MetaHuman, or OpenXR face blendshapes detected; voice lip sync will be inactive.');
  }

  return {
    glb: outputGlb,
    byteLength: outputGlb.byteLength,
    backendUsed: 'metahuman',
    license: METAHUMAN_LICENSE_LABEL,
    licenseNotice: METAHUMAN_LICENSE_NOTICE,
    skeleton: skeletonInfo.skeleton,
    boneCount: skeletonInfo.boneCount,
    mappedJointCount: skeletonInfo.mappedJointCount,
    boneMap: skeletonInfo.boneMap,
    morphFormat: faceInfo.morphFormat,
    sourceMorphCount: faceInfo.sourceMorphCount,
    morphCount,
    mappedMorphs: faceInfo.mappedMorphs,
    unmappedOpenXrTargets: faceInfo.unmappedOpenXrTargets,
    voiceLipSyncReady,
    lipSyncStatus,
    portraitCamera,
    warnings,
  };
}
