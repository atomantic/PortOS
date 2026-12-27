import { describe, expect, it } from 'vitest';
import { inspectVoiceRigGlb, isRigMediaKey, normalizeVoiceRig, RIG_MOUTH_TARGETS } from './riggedAvatar.js';
import { normalizeChannels } from './channels.js';
import { voiceAvatarChannelPatchSchema } from './voiceValidation.js';

function glb(edit = () => {}) {
  const doc = {
    asset: { version: '2.0' }, buffers: [{ byteLength: 12 }],
    bufferViews: [{ buffer: 0, byteLength: 12 }],
    accessors: [{ bufferView: 0, componentType: 5126, type: 'VEC3', count: 1 }],
    meshes: [{ extras: { targetNames: [...RIG_MOUTH_TARGETS] }, primitives: [{ targets: RIG_MOUTH_TARGETS.map(() => ({ POSITION: 0 })) }] }],
    nodes: [{ mesh: 0 }],
  };
  edit(doc);
  const text = JSON.stringify(doc);
  const json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, ' '));
  const bytes = Buffer.alloc(20 + json.length + 8 + 12);
  bytes.write('glTF'); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(json.length, 12); bytes.write('JSON', 16); json.copy(bytes, 20);
  bytes.writeUInt32LE(12, 20 + json.length); bytes.writeUInt32LE(0x004e4942, 24 + json.length);
  return bytes;
}

describe('voice rig contract', () => {
  it('accepts an embedded dense model with the required expressions', () => {
    expect(inspectVoiceRigGlb(glb())).toEqual({ morphCount: RIG_MOUTH_TARGETS.length });
  });
  it('rejects external resources, including hidden extension URIs and data URIs', () => {
    for (const uri of ['https://external.invalid/asset.png', '../asset.png', 'data:image/png;base64,AA==']) {
      expect(() => inspectVoiceRigGlb(glb(doc => { doc.images = [{ uri }]; }))).toThrow(/URI/);
    }
    expect(() => inspectVoiceRigGlb(glb(doc => { doc.extensions = { unknown: { data: { uri: 'https://external.invalid' } } }; }))).toThrow(/URI/);
  });
  it('rejects a malformed header, false expression names and out-of-bounds allocations', () => {
    const bytes = glb(); bytes.writeUInt32LE(bytes.length + 12, 8);
    expect(() => inspectVoiceRigGlb(bytes)).toThrow(/complete binary/);
    expect(() => inspectVoiceRigGlb(glb(doc => { doc.meshes[0].primitives[0].targets = []; }))).toThrow(/morph targets/);
    expect(() => inspectVoiceRigGlb(glb(doc => { doc.accessors[0].count = 1000000000; }))).toThrow(/accessor exceeds/);
  });
  it('keeps the legacy automatic renderer and preserves attached rigs across fallback portrait changes', () => {
    const rig = { mediaKey: 'alba.glb', sourceAvatar: 'alba.png', camera: { height: .35, target: [0, 0, .055] } };
    expect(normalizeChannels({ channels: [{ avatar: 'alba.png', renderer: 'rigged', rig }] }).channels[0]).toMatchObject({ renderer: 'rigged', rig });
    expect(normalizeChannels({ channels: [{ avatar: 'other.png', renderer: 'rigged', rig }] }).channels[0]).toEqual({ label: '', avatar: 'other.png', agent: {}, renderer: 'rigged', rig });
    expect(normalizeChannels({ channels: [{ avatar: 'other.png', renderer: 'rigged' }] }).channels[0]).toEqual({ label: '', avatar: 'other.png', agent: {}, renderer: 'still' });
    expect(normalizeChannels({}).channels[0]).toEqual({ label: '', avatar: null, agent: {} });
    expect(voiceAvatarChannelPatchSchema.safeParse({ renderer: 'rigged', rig }).success).toBe(true);
    expect(voiceAvatarChannelPatchSchema.safeParse({ rig: { mediaKey: 'alba.glb' } }).success).toBe(true);
    expect(voiceAvatarChannelPatchSchema.safeParse({ rig: {} }).success).toBe(false);
    expect(normalizeVoiceRig({ mediaKey: '../outside.glb', sourceAvatar: null })).toBeNull();
    expect(isRigMediaKey('file\\outside.glb')).toBe(false);
  });
});
