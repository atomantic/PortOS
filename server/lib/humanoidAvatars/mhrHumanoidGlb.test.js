import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reduceBoneMapping, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { inspectVoiceRigGlb, RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import {
  buildHumanoidAvatarGlb,
  listAvatarBackends,
  resolveAvatarBackendId,
} from './avatarBackendRegistry.js';
import { AVATAR_PRESETS, normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { buildMhrHumanoidGlb } from './mhrHumanoidGlb.js';
import {
  evaluateMhrBody,
  getMhrStaticTables,
  mapSpecToMhrControls,
  MHR_SPECIAL_JOINTS,
} from './mhrEvaluator.js';

function parseGlb(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)).trimEnd());
  const bin = bytes.subarray(20 + jsonLength + 8);
  return { doc, bin };
}

function readVec3Accessor(doc, bin, accessorIndex) {
  const acc = doc.accessors[accessorIndex];
  const bv = doc.bufferViews[acc.bufferView];
  const offset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  return new Float32Array(bin.buffer, bin.byteOffset + offset, acc.count * 3);
}

/**
 * Lightweight synthetic 127-joint MHR fixture so unit tests run offline in <50ms.
 */
function createSyntheticMhrModel() {
  const parents = new Int32Array(127).fill(-1);
  for (let j = 1; j < 127; j++) parents[j] = 0;
  // Build minimal valid chains for the 17 canonical Mixamo joints + eyes/jaw
  parents[1] = 0;   // root
  parents[34] = 1;  // c_spine0
  parents[36] = 34; // c_spine2
  parents[110] = 36;// c_neck
  parents[113] = 110;// c_head
  parents[114] = 113;// c_jaw
  parents[122] = 113;// r_eye
  parents[124] = 113;// l_eye
  parents[75] = 36; // l_uparm
  parents[76] = 75; // l_lowarm
  parents[78] = 76; // l_wrist
  parents[39] = 36; // r_uparm
  parents[40] = 39; // r_lowarm
  parents[42] = 40; // r_wrist
  parents[2] = 1;   // l_upleg
  parents[3] = 2;   // l_lowleg
  parents[4] = 3;   // l_foot
  parents[18] = 1;  // r_upleg
  parents[19] = 18; // r_lowleg
  parents[20] = 19; // r_foot

  const offset = new Float32Array(127 * 3);
  const setOff = (j, x, y, z) => { offset[j * 3] = x; offset[j * 3 + 1] = y; offset[j * 3 + 2] = z; };
  setOff(1, 0, 92, 0);
  setOff(34, 0, 12, 0);
  setOff(36, 0, 22, 0);
  setOff(110, 0, 18, 0);
  setOff(113, 0, 10, 2);
  setOff(114, 0, 2, 2);
  setOff(122, -3.2, 8.5, 7);
  setOff(124, 3.2, 8.5, 7);
  setOff(75, 18, 16, 0);
  setOff(76, 18, -18, 0);
  setOff(78, 18, -16, 0);
  setOff(39, -18, 16, 0);
  setOff(40, -18, -18, 0);
  setOff(42, -18, -16, 0);
  setOff(2, 9, -2, 0);
  setOff(3, 2, -42, 0);
  setOff(4, 2, -40, 0);
  setOff(18, -9, -2, 0);
  setOff(19, -2, -42, 0);
  setOff(20, -2, -40, 0);

  const preRot = new Float32Array(127 * 4);
  for (let j = 0; j < 127; j++) preRot[j * 4 + 3] = 1; // identity quat

  const inverse = new Float32Array(127 * 8);
  for (let j = 0; j < 127; j++) {
    inverse[j * 8 + 6] = 1; // identity quat w
    inverse[j * 8 + 7] = 1; // unit scale
  }

  // Create a 36-vertex cylinder-like body spanning y=0..172 cm
  const rings = 9;
  const segs = 4;
  const vertexCount = rings * segs;
  const base = new Float32Array(vertexCount * 3);
  const jointIds = new Uint8Array(vertexCount * 8);
  const weights = new Float32Array(vertexCount * 8);
  const ringJoints = [4, 3, 2, 1, 34, 36, 110, 113, 113];
  for (let r = 0; r < rings; r++) {
    const y = (r / (rings - 1)) * 172;
    for (let s = 0; s < segs; s++) {
      const v = r * segs + s;
      const ang = (s / segs) * Math.PI * 2;
      base[v * 3] = Math.cos(ang) * 12;
      base[v * 3 + 1] = y;
      base[v * 3 + 2] = Math.sin(ang) * 10;
      jointIds[v * 8] = ringJoints[r];
      weights[v * 8] = 1;
    }
  }

  const faces = [];
  for (let r = 0; r < rings - 1; r++) {
    for (let s = 0; s < segs; s++) {
      const a = r * segs + s;
      const b = r * segs + ((s + 1) % segs);
      const c = (r + 1) * segs + s;
      const d = (r + 1) * segs + ((s + 1) % segs);
      faces.push(a, c, b, b, c, d);
    }
  }

  const limits = new Float32Array(204 * 2);
  for (let i = 0; i < 204; i++) {
    limits[i * 2] = -Infinity;
    limits[i * 2 + 1] = Infinity;
  }

  return {
    version: 'v1.2.2-synthetic',
    lod: 2,
    vertexCount,
    faceCount: faces.length / 3,
    shapeCount: 45,
    jointNames: Array.from({ length: 127 }, (_, i) => `joint_${i}`),
    parents,
    offset,
    preRot,
    inverse,
    paramRow: new Uint16Array(0),
    paramCol: new Uint16Array(0),
    paramData: new Float32Array(0),
    limits,
    base,
    faces: new Uint32Array(faces),
    texcoords: new Float32Array(vertexCount * 2),
    texcoordFaces: new Uint32Array(faces),
    jointIds,
    weights,
    shapeVectors: new Float32Array(45 * vertexCount * 3),
  };
}

describe('avatarBackendRegistry & mhrHumanoidGlb', () => {
  it('registers procedural, mhr, metahuman, and mpfb2 backends', () => {
    const ids = listAvatarBackends().map((b) => b.id);
    expect(ids).toEqual(expect.arrayContaining(['procedural', 'mhr', 'metahuman', 'mpfb2']));
  });

  it('defaults realistic style to mhr and stylized style to procedural', () => {
    expect(resolveAvatarBackendId('auto', { style: 'realistic' })).toBe('mhr');
    expect(resolveAvatarBackendId('auto', { style: 'stylized' })).toBe('procedural');
    expect(resolveAvatarBackendId('procedural', { style: 'realistic' })).toBe('procedural');
    expect(resolveAvatarBackendId('mhr', { style: 'stylized' })).toBe('mhr');
  });

  it('maps PortOS avatar spec onto distinct MHR identity & proportion controls', () => {
    const fem = mapSpecToMhrControls({
      body: { heightCm: 165, build: 0.35, age: 25, presentation: 'feminine', shoulders: 0.35, hips: 0.7 },
    });
    const masc = mapSpecToMhrControls({
      body: { heightCm: 190, build: 0.78, age: 54, presentation: 'masculine', shoulders: 0.8, hips: 0.4 },
    });
    expect(fem.frame).toBeLessThan(0);
    expect(masc.frame).toBeGreaterThan(0);
    expect(fem.bust).toBeGreaterThan(masc.bust);
    expect(masc.shoulders).toBeGreaterThan(fem.shoulders);
    expect(masc.fullness).toBeGreaterThan(fem.fullness);
  });

  it('builds a valid 17-bone Mixamo + 19-OpenXR-morph GLB from MHR model data', async () => {
    const model = createSyntheticMhrModel();
    const spec = normalizeAvatarSpec(AVATAR_PRESETS[1].spec); // realistic Indie Vocalist
    const result = await buildMhrHumanoidGlb(spec, { model });

    expect(result.backendUsed).toBe('mhr');
    expect(result.boneCount).toBe(17);
    expect(result.morphCount).toBe(19);
    expect(result.license).toContain('Apache-2.0');
    expect(inspectVoiceRigGlb(result.glb).morphCount).toBe(19);

    const { doc, bin } = parseGlb(result.glb);
    const boneNames = doc.skins[0].joints.map((idx) => doc.nodes[idx].name);
    const mapping = reduceBoneMapping({
      sourceBones: boneNames,
      targetBones: Object.values(SKELETON_BONE_MAPPINGS.mixamo),
      skeletonHint: 'mixamo',
    });
    expect(mapping.ok).toBe(true);
    expect(mapping.mappings).toHaveLength(17);

    // MhrEyes uses inverse-radius normals on non-spherical iris ellipsoids (rx === ry > rz)
    const eyesMesh = doc.meshes.find((m) => m.name === 'MhrEyes');
    expect(eyesMesh).toBeDefined();
    const eyePrim = eyesMesh.primitives[0];
    const eyePos = readVec3Accessor(doc, bin, eyePrim.attributes.POSITION);
    const eyeNorm = readVec3Accessor(doc, bin, eyePrim.attributes.NORMAL);
    const eyeVerts = eyePos.length / 6; // two eyes, (segU + 1) * (segV + 1) = 13 * 9 = 117 each
    expect(eyeVerts).toBe(117);
    let minX = Infinity; let maxX = -Infinity;
    let minY = Infinity; let maxY = -Infinity;
    let minZ = Infinity; let maxZ = -Infinity;
    for (let i = 0; i < eyeVerts; i++) {
      const x = eyePos[i * 3];
      const y = eyePos[i * 3 + 1];
      const z = eyePos[i * 3 + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const rx = (maxX - minX) * 0.5;
    const ry = (maxY - minY) * 0.5;
    const rz = (maxZ - minZ) * 0.5;
    let maxInvRadiusError = 0;
    for (let i = 0; i < eyeVerts; i++) {
      const ux = (eyePos[i * 3] - cx) / rx;
      const uy = (eyePos[i * 3 + 1] - cy) / ry;
      const uz = (eyePos[i * 3 + 2] - cz) / rz;
      const invLen = Math.hypot(ux / rx, uy / ry, uz / rz) || 1;
      maxInvRadiusError = Math.max(
        maxInvRadiusError,
        Math.abs(eyeNorm[i * 3] - (ux / rx) / invLen),
        Math.abs(eyeNorm[i * 3 + 1] - (uy / ry) / invLen),
        Math.abs(eyeNorm[i * 3 + 2] - (uz / rz) / invLen),
      );
    }
    expect(maxInvRadiusError).toBeLessThan(1e-5);
  });

  it('rejects unavailable metahuman (501) and uninstalled makehuman/mpfb2 (503) backends', async () => {
    await expect(buildHumanoidAvatarGlb(AVATAR_PRESETS[0].spec, { backend: 'metahuman' }))
      .rejects.toMatchObject({ code: 'AVATAR_BACKEND_UNAVAILABLE', status: 501 });
    await expect(buildHumanoidAvatarGlb(AVATAR_PRESETS[0].spec, {
      backend: 'makehuman',
      probeReadinessImpl: async () => ({
        ready: false,
        reason: 'rigging-runtime-unavailable',
        detail: 'Blender runtime missing',
        blender: { ready: false, python: null },
      }),
    })).rejects.toMatchObject({ code: 'AVATAR_BACKEND_UNAVAILABLE', status: 503 });
  });

  it('caches and reuses static MHR tables per model without mutating model and isolates distinct models', async () => {
    const modelA = Object.freeze(createSyntheticMhrModel());
    const modelB = createSyntheticMhrModel();
    // Differentiate modelB skinning: assign jaw weight and arm weight to vertex 0
    modelB.jointIds[0] = MHR_SPECIAL_JOINTS.jaw;
    modelB.weights[0] = 0.6;
    modelB.jointIds[1] = 75; // l_uparm
    modelB.weights[1] = 0.4;
    Object.freeze(modelB);

    const tablesA1 = getMhrStaticTables(modelA);
    const tablesA2 = getMhrStaticTables(modelA);
    expect(tablesA2).toBe(tablesA1);
    expect(tablesA2.regions).toBe(tablesA1.regions);
    expect(tablesA2.mhrToMixamo).toBe(tablesA1.mhrToMixamo);
    expect(tablesA2.skinning).toBe(tablesA1.skinning);
    expect(tablesA2.jawWeights).toBe(tablesA1.jawWeights);

    const specShort = normalizeAvatarSpec({ ...AVATAR_PRESETS[1].spec, body: { ...AVATAR_PRESETS[1].spec.body, heightCm: 162 } });
    const specTall = normalizeAvatarSpec({ ...AVATAR_PRESETS[1].spec, body: { ...AVATAR_PRESETS[1].spec.body, heightCm: 188 } });

    const evalA1 = evaluateMhrBody(modelA, specShort);
    const evalA2 = evaluateMhrBody(modelA, specTall);
    expect(evalA1.regions).toBe(tablesA1.regions);
    expect(evalA2.regions).toBe(tablesA1.regions);
    expect(evalA1.joints).toBe(tablesA1.skinning.joints);
    expect(evalA2.joints).toBe(tablesA1.skinning.joints);
    expect(evalA1.weights).toBe(tablesA1.skinning.weights);
    expect(evalA2.weights).toBe(tablesA1.skinning.weights);
    expect(evalA1.positions).not.toBe(evalA2.positions);

    // Distinct models receive isolated cache entries reflecting their own skinning
    const tablesB = getMhrStaticTables(modelB);
    expect(tablesB).not.toBe(tablesA1);
    expect(tablesB.regions).not.toBe(tablesA1.regions);
    expect(tablesB.skinning).not.toBe(tablesA1.skinning);
    expect(tablesB.jawWeights).not.toBe(tablesA1.jawWeights);
    expect(tablesA1.jawWeights[0]).toBe(0);
    expect(tablesB.jawWeights[0]).toBeCloseTo(0.6, 6);
    expect(tablesA1.regions.arms[0]).toBe(0);
    expect(tablesB.regions.arms[0]).toBeCloseTo(0.4, 6);

    // Repeated GLB builds on the same frozen model reuse cached tables cleanly
    const glb1 = await buildMhrHumanoidGlb(specShort, { model: modelA });
    const glb2 = await buildMhrHumanoidGlb(specTall, { model: modelA });
    expect(glb1.morphCount).toBe(19);
    expect(glb2.morphCount).toBe(19);
    expect(getMhrStaticTables(modelA)).toBe(tablesA1);
  });

  it('produces bit-identical face morph buffers across all 19 RIG_MOUTH_TARGETS in single-pass evaluation', async () => {
    const model = createSyntheticMhrModel();
    // Populate a dense face grid covering lips, tongue, jaw, and both eyelids so every target is non-zero
    const faceVerts = [];
    const faceJointIds = [];
    const faceWeights = [];
    for (let xi = -6; xi <= 6; xi++) {
      for (let yi = 0; yi <= 16; yi++) {
        const x = xi * 0.9; // -5.4 .. 5.4 cm
        const y = -2 + yi * 1.0; // skins via head joint (y=154) to 152..168 cm (jaw, mouth, eyes)
        const z = 6.5; // skins via head joint (z=2) to z=8.5 cm (front of face)
        faceVerts.push(x, y, z);
        const isJaw = y < 4;
        faceJointIds.push(113, isJaw ? MHR_SPECIAL_JOINTS.jaw : 0, 0, 0, 0, 0, 0, 0);
        faceWeights.push(isJaw ? 0.65 : 1.0, isJaw ? 0.35 : 0, 0, 0, 0, 0, 0, 0);
      }
    }
    const extraCount = faceVerts.length / 3;
    const totalVerts = model.vertexCount + extraCount;
    const base = new Float32Array(totalVerts * 3);
    base.set(model.base, 0);
    base.set(faceVerts, model.base.length);
    const jointIds = new Uint8Array(totalVerts * 8);
    jointIds.set(model.jointIds, 0);
    jointIds.set(faceJointIds, model.jointIds.length);
    const weights = new Float32Array(totalVerts * 8);
    weights.set(model.weights, 0);
    weights.set(faceWeights, model.weights.length);

    const richModel = {
      ...model,
      vertexCount: totalVerts,
      base,
      jointIds,
      weights,
      texcoords: new Float32Array(totalVerts * 2),
      shapeVectors: new Float32Array(45 * totalVerts * 3),
    };

    const spec = normalizeAvatarSpec(AVATAR_PRESETS[1].spec);
    const evaluated = evaluateMhrBody(richModel, spec);
    const result = await buildMhrHumanoidGlb(spec, { model: richModel });
    const { doc, bin } = parseGlb(result.glb);
    const bodyMesh = doc.meshes.find((m) => m.name === 'MhrBody');
    expect(bodyMesh.extras.targetNames).toEqual([...RIG_MOUTH_TARGETS]);

    // Reference 19-pass calculation matching the pre-optimization algorithm
    const { positions, specialJoints, scaleToMeters } = evaluated;
    const vCount = positions.length / 3;
    const jawWeights = new Float32Array(vCount);
    for (let v = 0; v < vCount; v++) {
      const base8 = v * 8;
      for (let k = 0; k < 8; k++) {
        const w = richModel.weights[base8 + k];
        if (w <= 1e-6) break;
        if (richModel.jointIds[base8 + k] === MHR_SPECIAL_JOINTS.jaw) {
          jawWeights[v] = w;
          break;
        }
      }
    }
    const { leftEye, rightEye, head } = specialJoints;
    const eyeY = (leftEye[1] + rightEye[1]) * 0.5;
    const eyeSpan = Math.max(0.04, Math.abs(leftEye[0] - rightEye[0]));
    const mouthY = head[1] + (eyeY - head[1]) * 0.28;
    const mouthHalfW = eyeSpan * 0.45;
    const deltaScale = scaleToMeters * 100;

    for (let t = 0; t < RIG_MOUTH_TARGETS.length; t++) {
      const name = RIG_MOUTH_TARGETS[t];
      const expected = new Float32Array(vCount * 3);
      for (let v = 0; v < vCount; v++) {
        const i = v * 3;
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        if (y < head[1] - 0.1) continue;
        const jw = jawWeights[v];
        const frontMask = z > head[2] + 0.02 ? 1 : 0;
        const mouthDist = Math.hypot(x / (mouthHalfW * 1.4), (y - mouthY) / 0.032);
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
          expected[i] = dx;
          expected[i + 1] = dy;
          expected[i + 2] = dz;
        }
      }

      const actual = readVec3Accessor(doc, bin, bodyMesh.primitives[0].targets[t].POSITION);
      let maxDiff = 0;
      let nonZeroCount = 0;
      for (let i = 0; i < expected.length; i++) {
        const diff = Math.abs(actual[i] - expected[i]);
        if (diff > maxDiff) maxDiff = diff;
        if (actual[i] !== 0) nonZeroCount++;
      }
      expect(maxDiff, `morph target ${name} should have 0.000e+0 max float diff`).toBe(0);
      expect(nonZeroCount, `morph target ${name} should exercise non-zero deltas`).toBeGreaterThan(0);
    }
  });

  it('builds all realistic presets cleanly with real MHR v1.2.2 assets when cached', async () => {
    const cachedDir = process.env.MHR_ASSETS_DIR || '/workspace/cos26/tools/mhr-cache';
    let hasCache = false;
    try {
      await access(join(cachedDir, 'rig.npz'));
      await access(join(cachedDir, 'lod2.npz'));
      hasCache = true;
    } catch {
      hasCache = false;
    }
    if (!hasCache) return;

    const realisticPresets = AVATAR_PRESETS.filter((p) => p.spec.style === 'realistic');
    for (const preset of realisticPresets) {
      const out = await buildHumanoidAvatarGlb(preset.spec, {
        backend: 'mhr',
        mhrAssetsDir: cachedDir,
        allowDownload: false,
      });
      expect(out.backendUsed).toBe('mhr');
      expect(out.boneCount).toBe(17);
      expect(out.morphCount).toBe(19);
      expect(out.byteLength).toBeGreaterThan(500_000);
      expect(inspectVoiceRigGlb(out.glb).morphCount).toBe(19);
    }
  });
});
