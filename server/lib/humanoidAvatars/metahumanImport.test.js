import { describe, expect, it } from 'vitest';
import { inspectVoiceRigGlb, RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { METAHUMAN_LICENSE_NOTICE } from './humanoidAvatarSpec.js';
import {
  detectFaceMorphs,
  detectSkeleton,
  normalizeMetaHumanGlb,
  parseGlb,
  serializeGlb,
} from './metahumanImport.js';

function buildSyntheticMetaHumanGlb({
  bones = [
    'DHIbody:pelvis', 'spine_01', 'spine_03', 'neck_01', 'head',
    'upperarm_l', 'lowerarm_l', 'hand_l', 'upperarm_r', 'lowerarm_r', 'hand_r',
    'thigh_l', 'calf_l', 'foot_l', 'thigh_r', 'calf_r', 'foot_r',
  ],
  morphNames = [
    'jawOpen', 'mouthPressLeft', 'mouthPressRight', 'mouthPucker',
    'mouthStretchLeft', 'mouthStretchRight', 'mouthFunnel',
    'mouthSmileLeft', 'mouthSmileRight', 'mouthRollLower',
    'tongueOut', 'eyeBlinkLeft', 'eyeBlinkRight',
  ],
  includeUri = false,
} = {}) {
  // Single synthetic triangle (3 vertices * 3 floats = 36 bytes) + 1 delta buffer per morph (36 bytes each)
  const positions = new Float32Array([
    0, 1.5, 0,
    0.1, 1.7, 0,
    -0.1, 1.7, 0,
  ]);
  const deltaBytes = new Float32Array([
    0, -0.02, 0,
    0, 0, 0,
    0, 0, 0,
  ]);
  const chunks = [new Uint8Array(positions.buffer)];
  const bufferViews = [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }];
  const accessors = [{
    bufferView: 0,
    componentType: 5126,
    count: 3,
    type: 'VEC3',
    min: [-0.1, 1.5, 0],
    max: [0.1, 1.7, 0],
  }];
  let offset = positions.byteLength;
  const targets = [];
  for (let i = 0; i < morphNames.length; i += 1) {
    chunks.push(new Uint8Array(deltaBytes.buffer));
    const bvIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: deltaBytes.byteLength });
    offset += deltaBytes.byteLength;
    const accIdx = accessors.length;
    accessors.push({
      bufferView: bvIdx,
      componentType: 5126,
      count: 3,
      type: 'VEC3',
      min: [0, -0.02, 0],
      max: [0, 0, 0],
    });
    targets.push({ POSITION: accIdx });
  }

  const bin = new Uint8Array(offset);
  let cursor = 0;
  for (const c of chunks) { bin.set(c, cursor); cursor += c.byteLength; }

  const nodes = bones.map((name) => ({ name }));
  const meshNodeIdx = nodes.length;
  nodes.push({ name: 'FaceMesh', mesh: 0, ...(bones.length ? { skin: 0 } : {}) });

  const doc = {
    asset: { version: '2.0', generator: 'synthetic-test' },
    scenes: [{ nodes: [meshNodeIdx] }],
    scene: 0,
    nodes,
    ...(bones.length ? { skins: [{ joints: bones.map((_, i) => i) }] } : {}),
    meshes: [{
      name: 'FaceMesh',
      primitives: [{
        attributes: { POSITION: 0 },
        ...(targets.length ? { targets } : {}),
      }],
      ...(morphNames.length ? {
        weights: morphNames.map(() => 0),
        extras: { targetNames: [...morphNames] },
      } : {}),
    }],
    bufferViews,
    accessors,
    buffers: [{ byteLength: bin.byteLength }],
    ...(includeUri ? { images: [{ uri: 'https://example.invalid/evil.png' }] } : {}),
  };

  return serializeGlb(doc, bin);
}

describe('metahumanImport', () => {
  it('detects MetaHuman skeleton and ARKit 52 morphs and wires all 19 OpenXR targets for voice lip sync', () => {
    const rawGlb = buildSyntheticMetaHumanGlb();
    const res = normalizeMetaHumanGlb(rawGlb);

    expect(res.backendUsed).toBe('metahuman');
    expect(res.licenseNotice).toBe(METAHUMAN_LICENSE_NOTICE);
    expect(res.skeleton).toBe('metahuman');
    expect(res.mappedJointCount).toBe(17);
    expect(res.boneMap.hips).toBe('DHIbody:pelvis');
    expect(res.boneMap.leftUpperArm).toBe('upperarm_l');
    expect(res.morphFormat).toBe('arkit');
    expect(res.voiceLipSyncReady).toBe(true);
    expect(res.morphCount).toBe(RIG_MOUTH_TARGETS.length);
    expect(res.mappedMorphs.jaw_drop).toBe('jawOpen');
    expect(res.mappedMorphs.lip_funneler_lb).toBe('mouthFunnel');
    expect(res.mappedMorphs.eyes_closed_l).toBe('eyeBlinkLeft');
    // tongue_up was not in the ARKit list, so it is synthesized as a neutral zero-delta target
    expect(res.unmappedOpenXrTargets).toContain('tongue_up');

    // Normalized GLB passes PortOS's strict voice rig validator!
    expect(inspectVoiceRigGlb(res.glb).morphCount).toBe(13 + RIG_MOUTH_TARGETS.length);
  });

  it('detects MetaHuman RigLogic CTRL_expressions_* curve names and maps them to OpenXR', () => {
    const rawGlb = buildSyntheticMetaHumanGlb({
      morphNames: [
        'CTRL_expressions_jawOpen',
        'CTRL_expressions_mouthPressL',
        'CTRL_expressions_mouthPressR',
        'CTRL_expressions_mouthLipsPurseUL',
        'CTRL_expressions_mouthLipsPurseUR',
        'CTRL_expressions_mouthStretchL',
        'CTRL_expressions_mouthStretchR',
        'CTRL_expressions_mouthFunnelDL',
        'CTRL_expressions_mouthFunnelDR',
        'CTRL_expressions_mouthFunnelUL',
        'CTRL_expressions_mouthFunnelUR',
        'CTRL_expressions_mouthCornerPullL',
        'CTRL_expressions_mouthCornerPullR',
        'CTRL_expressions_mouthLipsTowardsDL',
        'CTRL_expressions_mouthLipsTowardsDR',
        'CTRL_expressions_tongueOut',
        'CTRL_expressions_tongueUp',
        'CTRL_expressions_eyeBlinkL',
        'CTRL_expressions_eyeBlinkR',
      ],
    });
    const { doc } = parseGlb(rawGlb);
    const face = detectFaceMorphs(doc);
    expect(face.morphFormat).toBe('metahuman');
    expect(face.matchedCount).toBe(19);
    expect(face.unmappedOpenXrTargets).toEqual([]);

    const res = normalizeMetaHumanGlb(rawGlb);
    expect(res.voiceLipSyncReady).toBe(true);
    expect(inspectVoiceRigGlb(res.glb).morphCount).toBe(19 + RIG_MOUTH_TARGETS.length);
  });

  it('imports a static GLB without face morphs gracefully with a warning', () => {
    const rawGlb = buildSyntheticMetaHumanGlb({ bones: [], morphNames: [] });
    const res = normalizeMetaHumanGlb(rawGlb);
    expect(res.skeleton).toBe('none');
    expect(res.voiceLipSyncReady).toBe(false);
    expect(res.morphCount).toBe(0);
    expect(res.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects GLB files containing external or data URI references', () => {
    const evilGlb = buildSyntheticMetaHumanGlb({ includeUri: true });
    expect(() => parseGlb(evilGlb)).toThrow(/no external URI/i);
  });

  it('rejects malformed GLB where POSITION accessor count exceeds embedded buffer before allocation', () => {
    // 12 bytes = only 1 VEC3 float, but accessor claims count = 2 (24 bytes required)
    const bin = new Uint8Array(12);
    const doc = {
      asset: { version: '2.0' },
      scenes: [{ nodes: [0] }],
      scene: 0,
      nodes: [{ name: 'FaceMesh', mesh: 0 }],
      meshes: [{
        name: 'FaceMesh',
        primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 0 }] }],
        weights: [0],
        extras: { targetNames: ['eyeBlinkLeft'] },
      }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 12 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 2, type: 'VEC3' }],
      buffers: [{ byteLength: 12 }],
    };
    const badGlb = serializeGlb(doc, bin);
    expect(() => parseGlb(badGlb)).toThrow(/exceeds its embedded buffer/i);
    expect(() => normalizeMetaHumanGlb(badGlb)).toThrow(/exceeds its embedded buffer/i);
  });

  it('distinguishes blink-only morphs as partial rather than voiceLipSyncReady', () => {
    const rawGlb = buildSyntheticMetaHumanGlb({ morphNames: ['eyeBlinkLeft', 'eyeBlinkRight'] });
    const res = normalizeMetaHumanGlb(rawGlb);
    expect(res.voiceLipSyncReady).toBe(false);
    expect(res.lipSyncStatus).toBe('partial');
    expect(res.warnings.some((w) => /partial/i.test(w))).toBe(true);
    // Final GLB still strictly passes PortOS's voice rig contract
    expect(inspectVoiceRigGlb(res.glb).morphCount).toBe(2 + RIG_MOUTH_TARGETS.length);
  });

  it('detectSkeleton handles partial rigs cleanly', () => {
    const { doc } = parseGlb(buildSyntheticMetaHumanGlb({ bones: ['pelvis', 'spine_01', 'head', 'upperarm_l'] }));
    const skel = detectSkeleton(doc);
    expect(skel.skeleton).toBe('metahuman');
    expect(skel.mappedJointCount).toBe(4);
  });
});
