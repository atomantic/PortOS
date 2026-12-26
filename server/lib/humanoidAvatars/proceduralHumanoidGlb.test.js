import { describe, expect, it } from 'vitest';
import { inspectVoiceRigGlb } from '../voice/riggedAvatar.js';
import { reduceBoneMapping, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { AVATAR_PRESETS } from './humanoidAvatarSpec.js';
import { buildHumanoidAvatarGlb } from './avatarBackendRegistry.js';
import { buildProceduralHumanoidGlb } from './proceduralHumanoidGlb.js';

function parseGlb(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)).trimEnd());
  const binStart = 20 + jsonLength + 8;
  const bin = bytes.subarray(binStart);
  return { doc, bin };
}

function readVec3Accessor(doc, bin, accessorIndex) {
  const acc = doc.accessors[accessorIndex];
  const bv = doc.bufferViews[acc.bufferView];
  const offset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  return new Float32Array(bin.buffer, bin.byteOffset + offset, acc.count * 3);
}

describe('proceduralHumanoidGlb', () => {
  it('builds a valid glTF 2.0 GLB with 17 Mixamo bones and 19 OpenXR voice-rig morph targets', () => {
    const result = buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec);
    expect(result.backendUsed).toBe('procedural');
    expect(result.boneCount).toBe(17);
    expect(result.morphCount).toBe(19);
    expect(result.glb).toBeInstanceOf(Uint8Array);
    expect(result.byteLength).toBeGreaterThan(20_000);

    // Passes the strict voice-call rigged avatar GLB verifier!
    const voiceCheck = inspectVoiceRigGlb(result.glb);
    expect(voiceCheck.morphCount).toBe(19);

    // All 17 Mixamo joints map 1:1 with PortOS's skeletonMapping contract.
    const { doc } = parseGlb(result.glb);
    expect(doc.skins).toHaveLength(1);
    const boneNames = doc.skins[0].joints.map((idx) => doc.nodes[idx].name);
    const mapping = reduceBoneMapping({
      sourceBones: boneNames,
      targetBones: Object.values(SKELETON_BONE_MAPPINGS.mixamo),
      skeletonHint: 'mixamo',
    });
    expect(mapping.ok).toBe(true);
    expect(mapping.mappings).toHaveLength(17);
  });

  it('preserves procedural unit-direction normals on non-spherical ellipsoids', () => {
    const { glb } = buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec);
    const { doc, bin } = parseGlb(glb);

    // EyeSclera and EyeIris are each built from two non-spherical ellipsoids (left & right eye)
    for (const meshName of ['EyeSclera', 'EyeIris']) {
      const mesh = doc.meshes.find((m) => m.name === meshName);
      expect(mesh).toBeDefined();
      const prim = mesh.primitives[0];
      const positions = readVec3Accessor(doc, bin, prim.attributes.POSITION);
      const normals = readVec3Accessor(doc, bin, prim.attributes.NORMAL);

      // Each eye ellipsoid has (segU + 1) * (segV + 1) = 11 * 9 = 99 vertices
      const segU = 10;
      const segV = 8;
      const eyeVerts = positions.length / 6;
      expect(eyeVerts).toBe((segU + 1) * (segV + 1));

      // Measure center and true radii of the first eye ellipsoid (for segU=10, max |sin(u)| = sin(2*pi/5))
      let minX = Infinity; let maxX = -Infinity;
      let minY = Infinity; let maxY = -Infinity;
      let minZ = Infinity; let maxZ = -Infinity;
      for (let i = 0; i < eyeVerts; i++) {
        const x = positions[i * 3];
        const y = positions[i * 3 + 1];
        const z = positions[i * 3 + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      const rx = (maxX - minX) * 0.5;
      const ry = (maxY - minY) * 0.5;
      const rz = ((maxZ - minZ) * 0.5) / Math.sin((2 / segU) * Math.PI * 2);
      // Confirm the ellipsoid is genuinely non-spherical (Z is flattened relative to X)
      expect(rx / rz).toBeGreaterThan(1.5);

      let maxUnitDirError = 0;
      let maxInverseRadiusDiff = 0;
      for (let iv = 0; iv <= segV; iv++) {
        const v = (iv / segV) * Math.PI;
        const sinV = Math.sin(v);
        const cosV = Math.cos(v);
        for (let iu = 0; iu <= segU; iu++) {
          const i = iv * (segU + 1) + iu;
          const u = (iu / segU) * Math.PI * 2;
          const ux = sinV * Math.cos(u);
          const uy = cosV;
          const uz = sinV * Math.sin(u);
          const nx = normals[i * 3];
          const ny = normals[i * 3 + 1];
          const nz = normals[i * 3 + 2];

          maxUnitDirError = Math.max(
            maxUnitDirError,
            Math.abs(nx - ux),
            Math.abs(ny - uy),
            Math.abs(nz - uz),
          );

          const invLen = Math.hypot(ux / rx, uy / ry, uz / rz) || 1;
          maxInverseRadiusDiff = Math.max(
            maxInverseRadiusDiff,
            Math.abs(nx - (ux / rx) / invLen),
            Math.abs(ny - (uy / ry) / invLen),
            Math.abs(nz - (uz / rz) / invLen),
          );
        }
      }

      expect(maxUnitDirError).toBeLessThan(1e-5);
      expect(maxInverseRadiusDiff).toBeGreaterThan(0.15);
    }
  });

  it('supports every shipped preset without error', () => {
    for (const preset of AVATAR_PRESETS) {
      const out = buildProceduralHumanoidGlb(preset.spec);
      expect(inspectVoiceRigGlb(out.glb).morphCount).toBe(19);
    }
  });

  it('rejects mpfb2 backend cleanly when Blender/MPFB2 is not installed', async () => {
    await expect(buildHumanoidAvatarGlb(AVATAR_PRESETS[0].spec, {
      backend: 'mpfb2',
      probeReadinessImpl: async () => ({
        ready: false,
        reason: 'rigging-runtime-unavailable',
        detail: 'Blender runtime missing',
        blender: { ready: false, python: null },
      }),
    })).rejects.toMatchObject({ code: 'AVATAR_BACKEND_UNAVAILABLE', status: 503 });
  });
});
