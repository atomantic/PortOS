import { describe, expect, it } from 'vitest';
import { inspectVoiceRigGlb, RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { parseGlb, serializeGlb } from './glbContainer.js';
import { METAHUMAN_LICENSE_NOTICE } from './humanoidAvatarSpec.js';
import {
  detectFaceMorphs,
  detectSkeleton,
  normalizeMetaHumanGlb,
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

  it('recognizes namespaced and mesh-prefixed face controls while retaining the source names', () => {
    const morphNames = [
      'Face|DHI:CTRL_expressions_jawOpen', 'head_lod0_mesh__CTRL_expressions_mouthPressL',
      'blendShape1.mouthPressRight', 'face/mouthFunnel', 'countertongueUp',
    ];
    const res = normalizeMetaHumanGlb(buildSyntheticMetaHumanGlb({ morphNames }));
    expect(res.voiceLipSyncReady).toBe(true);
    expect(res.morphFormat).toBe('mixed');
    expect(res.mappedMorphs).toMatchObject({
      jaw_drop: morphNames[0], lip_pressor_l: morphNames[1], lip_pressor_r: morphNames[2], lip_funneler_lb: morphNames[3],
    });
    expect(res.unmappedOpenXrTargets).toContain('tongue_up');
    const { doc } = parseGlb(res.glb);
    const mesh = doc.meshes[0];
    const jaw = mesh.extras.targetNames.indexOf('jaw_drop');
    expect(mesh.primitives[0].targets[jaw]).toEqual(mesh.primitives[0].targets[0]);
  });

  it('maps the speaking face over a more heavily aliased accessory or unused scene', () => {
    const { doc, bin } = parseGlb(buildSyntheticMetaHumanGlb({ bones: [] }));
    const addMesh = (names) => {
      const mesh = structuredClone(doc.meshes[0]);
      mesh.extras.targetNames = names;
      mesh.primitives[0].targets.length = names.length;
      mesh.weights.length = names.length;
      doc.nodes.push({ mesh: doc.meshes.push(mesh) - 1 });
    };
    addMesh(['jawOpen', 'mouthFunnel', 'mouthPucker']);
    addMesh(['jawOpen', 'mouthPressLeft', 'mouthPressRight', 'tongueOut']);
    doc.scenes[0].nodes = [1, 2];
    const res = normalizeMetaHumanGlb(serializeGlb(doc, bin));
    expect(res.voiceLipSyncReady).toBe(true);
    const { meshes } = parseGlb(res.glb).doc;
    expect(meshes[2].extras.targetNames).toContain('jaw_drop');
    expect(meshes[1].extras.targetNames).not.toContain('jaw_drop');
    expect(meshes[0].extras.targetNames).not.toContain('jaw_drop');
  });

  it('counts each speech source once even when one ARKit mouthFunnel drives four OpenXR controls', () => {
    const res = normalizeMetaHumanGlb(buildSyntheticMetaHumanGlb({
      morphNames: ['jawOpen', 'mouthFunnel', 'mouthPucker', 'eyeBlinkLeft', 'eyeBlinkRight'],
    }));
    expect(res.voiceLipSyncReady).toBe(false);
    expect(res.lipSyncStatus).toBe('partial');
    expect(res.warnings.join(' ')).toMatch(/3 distinct/i);
    const reimport = normalizeMetaHumanGlb(res.glb);
    expect(reimport.voiceLipSyncReady).toBe(false);
    expect(reimport.warnings.join(' ')).toMatch(/3 distinct/i);
  });

  it.each(['Face_jawOpen', 'Face_jaw_drop'])('repairs a padded jaw from %s in place across repeated imports', (alias) => {
    const old = normalizeMetaHumanGlb(buildSyntheticMetaHumanGlb({
      morphNames: ['unrecognized', 'mouthPressLeft', 'mouthPressRight', 'tongueOut'],
    }));
    const { doc, bin } = parseGlb(old.glb);
    const mesh = doc.meshes[0];
    mesh.extras.targetNames[0] = alias;
    const jaw = mesh.extras.targetNames.indexOf('jaw_drop');
    const source = mesh.primitives[0].targets[0];
    expect(mesh.primitives[0].targets[jaw]).not.toEqual(source);
    const fixed = normalizeMetaHumanGlb(serializeGlb(doc, bin));
    expect(fixed.mappedMorphs.jaw_drop).toBe(alias);
    for (const result of [fixed, normalizeMetaHumanGlb(fixed.glb)]) {
      expect(result.voiceLipSyncReady).toBe(true);
      const face = parseGlb(result.glb).doc.meshes[0];
      expect(face.extras.targetNames).toEqual(mesh.extras.targetNames);
      expect(face.primitives[0].targets[jaw]).toEqual(source);
    }
  });

  it('preserves an authored canonical jaw when an alias is present', () => {
    const result = normalizeMetaHumanGlb(buildSyntheticMetaHumanGlb({ morphNames: ['Face_jawOpen', 'jaw_drop'] }));
    expect(result.mappedMorphs.jaw_drop).toBe('jaw_drop');
    expect(parseGlb(result.glb).doc.meshes[0].primitives[0].targets[1].POSITION).toBe(2);
  });

  it('keeps independent speech shapes when the first material is stationary', () => {
    const first = normalizeMetaHumanGlb(buildSyntheticMetaHumanGlb({
      morphNames: ['jawOpen', 'mouthPressLeft', 'mouthPressRight', 'tongueOut'],
    }));
    const { doc, bin } = parseGlb(first.glb);
    const mesh = doc.meshes[0];
    const stationary = structuredClone(mesh.primitives[0]);
    stationary.targets.fill(stationary.targets[mesh.extras.targetNames.indexOf('tongue_up')]);
    mesh.primitives.unshift(stationary);
    expect(normalizeMetaHumanGlb(serializeGlb(doc, bin)).voiceLipSyncReady).toBe(true);
  });

  it('embeds a portrait framing the transformed head in the active scene, ignoring unused meshes', () => {
    const { doc, bin } = parseGlb(buildSyntheticMetaHumanGlb({ bones: [] }));
    doc.asset.extras = { revision: 1, portraitCamera: { height: 1, target: [0, 0, 0] } };
    doc.nodes[0].scale = [1.5, 2, 1];
    doc.nodes[0].rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    doc.nodes.push({ children: [0], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1] });
    doc.meshes.push({ primitives: [{ attributes: { POSITION: 0 } }] });
    doc.nodes.push({ mesh: 1, translation: [20, 40, 60] });
    doc.scenes = [{ nodes: [2] }, { nodes: [1] }];
    doc.scene = 1;
    const res = normalizeMetaHumanGlb(serializeGlb(doc, bin));
    const { height, target } = res.portraitCamera;
    // Head is 0.4 units wide after the turn. Leave room without pulling back to a body shot.
    expect(height).toBeGreaterThan(0.4);
    expect(height).toBeLessThan(0.8);
    expect(target).toEqual([expect.closeTo(-2.2), expect.closeTo(2), expect.closeTo(3)]);
    expect(parseGlb(res.glb).doc.asset.extras).toEqual({ revision: 1, portraitCamera: res.portraitCamera });
  });

  it('keeps a full-body mesh framed on the head after a root translation', () => {
    const { doc, bin } = parseGlb(buildSyntheticMetaHumanGlb());
    doc.accessors[0].min[1] = 0;
    new DataView(bin.buffer, bin.byteOffset).setFloat32(4, 0, true);
    doc.nodes.at(-1).translation = [0, 1, 0];
    const { target, height } = normalizeMetaHumanGlb(serializeGlb(doc, bin)).portraitCamera;
    expect(height).toBeLessThan(0.6);
    expect(target[1] + height / 2).toBeGreaterThan(2.7);
    expect(target[1] - height / 2).toBeGreaterThan(2);
  });

  it('frames a skinned face from its skeleton and inverse bind pose without applying the mesh unit scale twice', () => {
    const { doc, bin } = parseGlb(buildSyntheticMetaHumanGlb({ bones: ['head'] }));
    const joints = new Uint8Array(12);
    const weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    const inverse = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1.5, 0, 1]);
    const bytes = new Uint8Array(bin.length + joints.byteLength + weights.byteLength + inverse.byteLength);
    bytes.set(bin);
    let offset = bin.length;
    function add(data, type, componentType, count) {
      bytes.set(new Uint8Array(data.buffer), offset);
      const bufferView = doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: data.byteLength }) - 1;
      offset += data.byteLength;
      return doc.accessors.push({ bufferView, type, componentType, count }) - 1;
    }
    const { attributes } = doc.meshes[0].primitives[0];
    attributes.JOINTS_0 = add(joints, 'VEC4', 5121, 3);
    attributes.WEIGHTS_0 = add(weights, 'VEC4', 5126, 3);
    doc.skins[0].inverseBindMatrices = add(inverse, 'MAT4', 5126, 1);
    doc.nodes[0].translation = [0, 1.5, 0];
    doc.nodes[1].scale = [0.01, 0.01, 0.01];
    doc.nodes.push({ children: [0], translation: [0.5, 0.25, -1] });
    doc.scenes[0].nodes.push(2);

    const result = normalizeMetaHumanGlb(serializeGlb(doc, bytes));
    expect(result.portraitCamera.target).toEqual([0.5, expect.closeTo(1.85), -1]);
    expect(result.portraitCamera.height).toBeCloseTo(0.28);
    expect(parseGlb(result.glb).doc.asset.extras.portraitCamera).toEqual(result.portraitCamera);
  });

  it.each([
    { label: 'unused joint', weights: [0, 0, 0], type: 5121, height: .28, center: 1.6 },
    { label: '20% helper weight', weights: [51, 51, 51], type: 5121, height: .28, center: 2.2 },
    { label: 'one vertex lifted by 10 cm', weights: [0, 0, 2184], type: 5123, height: .42, center: 1.65 },
  ])('frames weighted vertices with interleaved skin attributes ($label)', ({ weights, type, height, center }) => {
    const { doc, bin } = parseGlb(buildSyntheticMetaHumanGlb({ bones: ['head', 'helper'] }));
    doc.nodes[1].translation = [0, 3, 0];
    doc.scenes[0].nodes.push(0, 1);
    const bytes = new Uint8Array(bin.length + 48);
    bytes.set(bin);
    const view = new DataView(bytes.buffer, bin.length);
    weights.forEach((second, i) => {
      view.setUint16(i * 16 + 2, 1, true);
      if (type === 5121) bytes.set([255 - second, second], bin.length + i * 16 + 8);
      else {
        view.setUint16(i * 16 + 8, 65535 - second, true);
        view.setUint16(i * 16 + 10, second, true);
      }
    });
    const bufferView = doc.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 48, byteStride: 16 }) - 1;
    const { attributes } = doc.meshes[0].primitives[0];
    attributes.JOINTS_0 = doc.accessors.push({ bufferView, type: 'VEC4', componentType: 5123, count: 3 }) - 1;
    attributes.WEIGHTS_0 = doc.accessors.push({ bufferView, type: 'VEC4', componentType: type, count: 3, byteOffset: 8, normalized: true }) - 1;

    const { portraitCamera } = normalizeMetaHumanGlb(serializeGlb(doc, bytes));
    expect(portraitCamera.height).toBeCloseTo(height);
    expect(portraitCamera.target[1]).toBeCloseTo(center);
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
