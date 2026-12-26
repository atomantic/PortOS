import { describe, expect, it } from 'vitest';
import { inspectVoiceRigGlb } from '../voice/riggedAvatar.js';
import { reduceBoneMapping, SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { AVATAR_PRESETS } from './humanoidAvatarSpec.js';
import { buildHumanoidAvatarGlb } from './avatarBackendRegistry.js';
import { buildProceduralHumanoidGlb } from './proceduralHumanoidGlb.js';

function parseGlbJson(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)).trimEnd());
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
    const doc = parseGlbJson(result.glb);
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

  it('supports every shipped preset without error', () => {
    for (const preset of AVATAR_PRESETS) {
      const out = buildProceduralHumanoidGlb(preset.spec);
      expect(inspectVoiceRigGlb(out.glb).morphCount).toBe(19);
    }
  });

  it('rejects mpfb2 backend cleanly until Phase 2 is installed', async () => {
    await expect(buildHumanoidAvatarGlb(AVATAR_PRESETS[0].spec, { backend: 'mpfb2' }))
      .rejects.toMatchObject({ code: 'AVATAR_BACKEND_UNAVAILABLE', status: 501 });
  });
});
