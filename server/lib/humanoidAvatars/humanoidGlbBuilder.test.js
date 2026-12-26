import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SKELETON_BONE_MAPPINGS } from '../rigging/skeletonMapping.js';
import { inspectVoiceRigGlb, RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import {
  bounds3,
  darkenHex,
  HumanoidMeshBuilder,
  hexToLinearRgb,
  MIXAMO_JOINT_INDEX,
  MIXAMO_JOINT_ORDER,
  packHumanoidGlb,
  pad4,
} from './humanoidGlbBuilder.js';
import { MIXAMO_JOINT_ORDER as EVALUATOR_MIXAMO_JOINT_ORDER } from './mhrEvaluator.js';

function parseGlbJson(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)).trimEnd());
}

function makeDummyJoints() {
  return Object.fromEntries(
    MIXAMO_JOINT_ORDER.map((joint, idx) => [joint, [0, 0.1 * idx, 0]]),
  );
}

describe('humanoidGlbBuilder', () => {
  it('exports canonical 17-joint Mixamo order and index map shared with mhrEvaluator', () => {
    expect(MIXAMO_JOINT_ORDER).toHaveLength(17);
    expect(EVALUATOR_MIXAMO_JOINT_ORDER).toBe(MIXAMO_JOINT_ORDER);
    expect(MIXAMO_JOINT_INDEX.hips).toBe(0);
    expect(MIXAMO_JOINT_INDEX.head).toBe(4);
    expect(MIXAMO_JOINT_INDEX.rightFoot).toBe(16);
  });

  it('guards empty arrays in bounds3 and computes min/max for non-empty arrays', () => {
    expect(bounds3([])).toEqual({ min: [0, 0, 0], max: [0, 0, 0] });
    expect(bounds3(new Float32Array(0))).toEqual({ min: [0, 0, 0], max: [0, 0, 0] });
    expect(bounds3(new Float32Array([-1, 2, 0.5, 3, -4, 1.5]))).toEqual({
      min: [-1, -4, 0.5],
      max: [3, 2, 1.5],
    });
  });

  it('converts sRGB hex to linear RGBA, darkens hex colors, and pads buffers to 4 bytes', () => {
    expect(hexToLinearRgb('#000000')).toEqual([0, 0, 0, 1]);
    expect(hexToLinearRgb('#ffffff')).toEqual([1, 1, 1, 1]);
    expect(darkenHex('#646464', 0.5)).toBe('#323232');

    const aligned = new Uint8Array([1, 2, 3, 4]);
    expect(pad4(aligned)).toBe(aligned);
    const unaligned = new Uint8Array([1, 2, 3]);
    const padded = pad4(unaligned);
    expect(padded.byteLength).toBe(4);
    expect([...padded]).toEqual([1, 2, 3, 0]);
  });

  it('normalizes skin weights and normals in HumanoidMeshBuilder.addVertex', () => {
    const builder = new HumanoidMeshBuilder();
    const i0 = builder.addVertex(1, 2, 3, 0, 3, 4, MIXAMO_JOINT_INDEX.hips, 2, MIXAMO_JOINT_INDEX.spine, 6);
    const i1 = builder.addVertex(4, 5, 6, 0, 0, 0, MIXAMO_JOINT_INDEX.head, 0.6, MIXAMO_JOINT_INDEX.neck, 0.6);
    const i2 = builder.addVertex(7, 8, 9, 1, 0, 0, MIXAMO_JOINT_INDEX.head, 0, MIXAMO_JOINT_INDEX.neck, 0);

    expect([i0, i1, i2]).toEqual([0, 1, 2]);
    const arrays = builder.toArrays();
    expect(arrays.positions).toBeInstanceOf(Float32Array);
    expect(arrays.normals).toBeInstanceOf(Float32Array);
    expect(arrays.joints).toBeInstanceOf(Uint16Array);
    expect(arrays.weights).toBeInstanceOf(Float32Array);
    expect(arrays.indices).toBeInstanceOf(Uint32Array);

    // Vertex 0: normal (0, 0.6, 0.8), joints (hips, spine, 0, 0), weights (0.25, 0.75, 0, 0)
    expect(arrays.normals[0]).toBeCloseTo(0);
    expect(arrays.normals[1]).toBeCloseTo(0.6);
    expect(arrays.normals[2]).toBeCloseTo(0.8);
    expect([...arrays.joints.slice(0, 4)]).toEqual([MIXAMO_JOINT_INDEX.hips, MIXAMO_JOINT_INDEX.spine, 0, 0]);
    expect(arrays.weights[0]).toBeCloseTo(0.25);
    expect(arrays.weights[1]).toBeCloseTo(0.75);
    expect(arrays.weights[0] + arrays.weights[1]).toBeCloseTo(1);

    // Vertex 1: equal non-unit weights normalized to 0.5 / 0.5
    expect(arrays.weights[4]).toBeCloseTo(0.5);
    expect(arrays.weights[5]).toBeCloseTo(0.5);

    // Vertex 2: zero weights remain 0 without NaN
    expect([...arrays.weights.slice(8, 12)]).toEqual([0, 0, 0, 0]);
  });

  it('supports ellipsoid deform, tapered segment profiles/endCaps, tubes, and ccw/cw winding', () => {
    const ccw = new HumanoidMeshBuilder({ winding: 'ccw' });
    ccw.addEllipsoid(0, 0, 0, 1, 1, 1, MIXAMO_JOINT_INDEX.head, {
      segU: 4,
      segV: 2,
      deform: (lx, ly, lz) => [lx * 2, ly, lz],
    });
    const cw = new HumanoidMeshBuilder({ winding: 'cw' });
    cw.addEllipsoid(0, 0, 0, 1, 1, 1, MIXAMO_JOINT_INDEX.head, { segU: 4, segV: 2 });

    // Opposite winding swaps the second and third indices of the first triangle
    expect(ccw.indices.slice(0, 3)).toEqual([0, 1, 5]);
    expect(cw.indices.slice(0, 3)).toEqual([0, 5, 1]);
    // Deform doubled X extent from 1 to 2
    expect(bounds3(ccw.toArrays().positions).max[0]).toBeCloseTo(2);

    const capped = new HumanoidMeshBuilder();
    capped.addTaperedSegment([0, 0, 0], [0, 1, 0], 0.2, 0.1, 0.15, 0.08, MIXAMO_JOINT_INDEX.hips, MIXAMO_JOINT_INDEX.spine, {
      segU: 6,
      segV: 2,
      profile: (t) => 1 + 0.1 * t,
      endCaps: true,
    });
    const openTube = new HumanoidMeshBuilder({ winding: 'cw' });
    openTube.addTube([0, 0, 0], [0, 1, 0], 0.2, 0.15, MIXAMO_JOINT_INDEX.hips, MIXAMO_JOINT_INDEX.spine, 6, 2);

    // End caps add 2 center vertices and 2 * segU cap triangles (6 indices per radial segment)
    expect(capped.positions.length / 3).toBe(openTube.positions.length / 3 + 2);
    expect(capped.indices.length).toBe(openTube.indices.length + 6 * 6);
  });

  it('preserves unit-direction and inverse-radius ellipsoid normal conventions on non-spherical ellipsoids', () => {
    const rx = 0.048;
    const ry = 0.036;
    const rz = 0.105;
    const segU = 8;
    const segV = 4;

    const unitDir = new HumanoidMeshBuilder();
    unitDir.addEllipsoid(0, 0, 0, rx, ry, rz, MIXAMO_JOINT_INDEX.leftFoot, { segU, segV });

    const invRadius = new HumanoidMeshBuilder({ winding: 'cw', ellipsoidNormals: 'inverse-radius' });
    invRadius.addEllipsoid(0, 0, 0, rx, ry, rz, MIXAMO_JOINT_INDEX.leftFoot, { segU, segV });

    // Pick an off-axis vertex (iv = 1, iu = 1) where ux, uy, uz are all non-zero
    const vIdx = 1 * (segU + 1) + 1;
    const v = (1 / segV) * Math.PI;
    const u = (1 / segU) * Math.PI * 2;
    const ux = Math.sin(v) * Math.cos(u);
    const uy = Math.cos(v);
    const uz = Math.sin(v) * Math.sin(u);

    // Default unit-direction convention matches procedural backend: normalize(lx/rx, ly/ry, lz/rz) = (ux, uy, uz)
    expect(unitDir.normals[vIdx * 3]).toBeCloseTo(ux, 5);
    expect(unitDir.normals[vIdx * 3 + 1]).toBeCloseTo(uy, 5);
    expect(unitDir.normals[vIdx * 3 + 2]).toBeCloseTo(uz, 5);

    // Inverse-radius convention matches MHR extras: normalize(ux/rx, uy/ry, uz/rz)
    const invLen = Math.hypot(ux / rx, uy / ry, uz / rz);
    expect(invRadius.normals[vIdx * 3]).toBeCloseTo((ux / rx) / invLen, 5);
    expect(invRadius.normals[vIdx * 3 + 1]).toBeCloseTo((uy / ry) / invLen, 5);
    expect(invRadius.normals[vIdx * 3 + 2]).toBeCloseTo((uz / rz) / invLen, 5);

    // The two conventions must produce materially distinct normals on non-spherical radii
    const maxDiff = Math.max(
      Math.abs(unitDir.normals[vIdx * 3] - invRadius.normals[vIdx * 3]),
      Math.abs(unitDir.normals[vIdx * 3 + 1] - invRadius.normals[vIdx * 3 + 1]),
      Math.abs(unitDir.normals[vIdx * 3 + 2] - invRadius.normals[vIdx * 3 + 2]),
    );
    expect(maxDiff).toBeGreaterThan(0.2);

    // Per-call override switches normal convention without mutating builder default
    const override = new HumanoidMeshBuilder();
    override.addEllipsoid(0, 0, 0, rx, ry, rz, MIXAMO_JOINT_INDEX.leftFoot, {
      segU,
      segV,
      ellipsoidNormals: 'inverse-radius',
    });
    expect(override.normals[vIdx * 3 + 2]).toBeCloseTo((uz / rz) / invLen, 5);
  });

  it('packs valid binary GLB with 17 Mixamo bones, 19 morph targets, and both material modes', () => {
    const builder = new HumanoidMeshBuilder();
    builder.addEllipsoid(0, 1.5, 0, 0.1, 0.12, 0.1, MIXAMO_JOINT_INDEX.head, { segU: 6, segV: 4 });
    const vCount = builder.positions.length / 3;
    const morphTargets = Object.fromEntries(
      RIG_MOUTH_TARGETS.map((name) => [name, new Float32Array(vCount * 3)]),
    );

    const mixamoJoints = makeDummyJoints();
    const spec = { version: 1, style: 'realistic' };
    const headCenter = [0, 1.5, 0];

    // Mode 1: per-part material definitions (MHR style) + empty part skipped
    const glbPerPart = packHumanoidGlb({
      spec,
      mixamoJoints,
      headCenter,
      parts: [
        {
          name: 'HeadPart',
          arrays: builder.toArrays(),
          morphTargets,
          material: { name: 'SkinMat', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } },
        },
        {
          name: 'EmptyPart',
          arrays: new HumanoidMeshBuilder().toArrays(),
          material: { name: 'UnusedMat' },
        },
      ],
      generator: 'Test Generator',
      assetExtras: { backend: 'mhr' },
    });

    const view = new DataView(glbPerPart.buffer, glbPerPart.byteOffset, glbPerPart.byteLength);
    expect(view.getUint32(0, true)).toBe(0x46546c67);
    expect(view.getUint32(4, true)).toBe(2);
    expect(view.getUint32(8, true)).toBe(glbPerPart.byteLength);
    expect(glbPerPart.byteLength % 4).toBe(0);
    expect(inspectVoiceRigGlb(glbPerPart).morphCount).toBe(19);

    const doc = parseGlbJson(glbPerPart);
    expect(doc.asset.generator).toBe('Test Generator');
    expect(doc.asset.extras.backend).toBe('mhr');
    expect(doc.asset.extras.portraitCamera).toEqual({ height: 0.42, target: headCenter });
    expect(doc.skins).toHaveLength(1);
    expect(doc.skins[0].name).toBe('HumanoidRig');
    expect(doc.skins[0].joints).toHaveLength(17);
    expect(doc.skins[0].joints.map((idx) => doc.nodes[idx].name)).toEqual(
      MIXAMO_JOINT_ORDER.map((j) => SKELETON_BONE_MAPPINGS.mixamo[j]),
    );
    expect(doc.meshes).toHaveLength(1);
    expect(doc.materials).toHaveLength(1);
    expect(doc.meshes[0].extras.targetNames).toEqual([...RIG_MOUTH_TARGETS]);

    // Mode 2: pre-built materials array with part.builder + materialIndex (procedural style)
    const glbPrebuilt = packHumanoidGlb({
      spec,
      mixamoJoints,
      headCenter,
      materials: [{ name: 'Mat0' }, { name: 'Mat1' }],
      parts: [{ name: 'BuilderPart', builder, materialIndex: 1, morphTargets }],
      generator: 'Procedural Test',
    });
    const docPrebuilt = parseGlbJson(glbPrebuilt);
    expect(docPrebuilt.materials).toHaveLength(2);
    expect(docPrebuilt.meshes[0].primitives[0].material).toBe(1);
    expect(docPrebuilt.asset.extras.backend).toBeUndefined();
  });

  it('packs accessory controls in canonical order and stores a shared stationary delta only once', () => {
    const builder = new HumanoidMeshBuilder();
    builder.addEllipsoid(0, 1.5, 0, .1, .1, .1, MIXAMO_JOINT_INDEX.head);
    const stationary = new Float32Array(builder.positions.length);
    const moving = stationary.slice();
    moving[1] = -.01;
    const head = Object.fromEntries(RIG_MOUTH_TARGETS.map(name => [name, stationary]));
    head.jaw_drop = moving;
    const glb = packHumanoidGlb({
      spec: { version: 1, style: 'stylized' },
      mixamoJoints: makeDummyJoints(),
      headCenter: [0, 1.5, 0],
      materials: [{ name: 'Skin' }],
      parts: [
        { name: 'Head', builder, materialIndex: 0, morphTargets: head },
        { name: 'Lids', builder, materialIndex: 0, morphTargets: { eyes_closed_r: stationary, eyes_closed_l: moving } },
      ],
    });
    expect(inspectVoiceRigGlb(glb).morphCount).toBe(19);
    const [face, lids] = parseGlbJson(glb).meshes;
    const offsets = face.primitives[0].targets.map(target => target.POSITION);
    expect(new Set(offsets).size).toBe(2);
    expect(offsets[0]).not.toBe(offsets[1]);
    expect(lids.extras.targetNames).toEqual(['eyes_closed_l', 'eyes_closed_r']);
    expect(lids.weights).toEqual([0, 0]);
    expect(lids.primitives[0].targets).toHaveLength(2);
  });

  it('keeps the procedural avatar builder and face helpers free of node:* imports', async () => {
    for (const file of ['humanoidGlbBuilder.js', 'proceduralHumanoidGlb.js', 'proceduralFace.js']) {
      const source = await readFile(join(import.meta.dirname, file), 'utf8');
      expect(source).not.toMatch(/from\s+['"]node:/);
    }
  });
});
