import { describe, expect, it } from 'vitest';
import { glbAppearanceFingerprint } from './glbAppearanceFingerprint.js';
import { buildProceduralHumanoidGlb } from './proceduralHumanoidGlb.js';
import { AVATAR_PRESETS } from './humanoidAvatarSpec.js';
import { parseGlb, serializeGlb } from './glbContainer.js';

describe('glbAppearanceFingerprint', () => {
  it('ignores generator, names, extras, key order and unused binary bytes', () => {
    const input = buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec).glb;
    const { doc, bin } = parseGlb(input);
    doc.asset = { ...doc.asset, generator: 'Edited metadata' };
    doc.nodes[0].name = 'Decorative rename';
    doc.meshes[0].extras = { ...doc.meshes[0].extras, irrelevant: true };
    doc.nodes.push({ name: 'Empty decorative node' });
    doc.scenes[doc.scene ?? 0].nodes.push(doc.nodes.length - 1);
    const extended = new Uint8Array(bin.length + 8);
    extended.set(bin); extended.fill(0xff, bin.length);
    doc.buffers[0].byteLength = extended.length;
    expect(glbAppearanceFingerprint(serializeGlb(doc, extended))).toBe(glbAppearanceFingerprint(input));
  });

  it('detects geometry, material and posing changes rather than only container bytes', () => {
    const input = buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec).glb;
    const { doc, bin } = parseGlb(input);
    const original = glbAppearanceFingerprint(input);
    const prim = doc.meshes[0].primitives[0];
    doc.materials[prim.material].pbrMetallicRoughness.baseColorFactor = [0.3, 0.6, 0.8, 1];
    expect(glbAppearanceFingerprint(serializeGlb(doc, bin))).not.toBe(original);
    expect(glbAppearanceFingerprint(buildProceduralHumanoidGlb(AVATAR_PRESETS[1].spec).glb)).not.toBe(original);
  });
});
