import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reduceBoneMapping, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { inspectVoiceRigGlb } from '../voice/riggedAvatar.js';
import {
  buildHumanoidAvatarGlb,
  listAvatarBackends,
  resolveAvatarBackendId,
} from './avatarBackendRegistry.js';
import { AVATAR_PRESETS, normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { buildMhrHumanoidGlb } from './mhrHumanoidGlb.js';
import { mapSpecToMhrControls } from './mhrEvaluator.js';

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
