import { describe, expect, it } from 'vitest';
import { voiceAvatarChannelPatchSchema } from './voiceValidation.js';
import {
  applyChannelAgent,
  channelAgentSpeechOpts,
  mergeChannelAgentPatch,
  normalizeChannelAgent,
  normalizeChannels,
} from './channels.js';

const globalCfg = {
  tts: { engine: 'piper', piper: { voice: 'base-voice' } },
  llm: {
    provider: 'ollama',
    model: 'base-model',
    visionModel: 'base-vision',
    usePersonality: false,
    systemPrompt: 'raw prompt',
    personality: { name: 'Base', role: 'Helper', traits: ['warm'], speechStyle: 'brief', customPrompt: '' },
  },
};

describe('channel agent overrides', () => {
  it('a channel with no overrides runs the global config unchanged', () => {
    expect(applyChannelAgent(globalCfg, {})).toBe(globalCfg);
    expect(channelAgentSpeechOpts({})).toEqual({});
  });

  it('keeps only valid overrides and inherits the rest', () => {
    expect(normalizeChannelAgent({
      voiceId: 'unknown-engine:voice', provider: '  ', model: 'orphan-model', name: '', role: ' Scout ', traits: ['a', ' a ', 'b'],
    })).toEqual({ role: 'Scout', traits: ['a', 'b'] });
    expect(normalizeChannelAgent({ voiceId: 'qwen3:narrator', provider: 'lmstudio' }))
      .toEqual({ voiceId: 'qwen3-tts:narrator', provider: 'lmstudio', model: 'auto' });
    expect(normalizeChannelAgent(null)).toEqual({});
  });

  it('applies the LLM, persona and voice of the on-air channel', () => {
    const agent = normalizeChannelAgent({
      voiceId: 'piper:channel-voice', provider: 'lmstudio', model: 'channel-model', name: 'Scout', traits: [],
    });
    const cfg = applyChannelAgent(globalCfg, agent);
    expect(cfg.llm).toMatchObject({
      provider: 'lmstudio',
      model: 'channel-model',
      // The global vision model belongs to the global provider.
      visionModel: 'auto',
      // A persona override turns the personality prompt on for this channel.
      usePersonality: true,
      personality: { name: 'Scout', role: 'Helper', traits: [], speechStyle: 'brief' },
    });
    expect(globalCfg.llm.personality.name).toBe('Base');
    expect(channelAgentSpeechOpts(agent)).toEqual({ engine: 'piper', voice: 'channel-voice' });
  });

  it('keeps the global vision model when the channel keeps the global provider', () => {
    const cfg = applyChannelAgent(globalCfg, { provider: 'ollama', model: 'other' });
    expect(cfg.llm.visionModel).toBe('base-vision');
    expect(cfg.llm.usePersonality).toBe(false);
  });

  it('merges an agent edit field by field', () => {
    const agent = { name: 'Scout', provider: 'ollama', model: 'm', traits: ['dry'] };
    expect(mergeChannelAgentPatch(agent, { role: 'Pilot', traits: null })).toEqual({ name: 'Scout', provider: 'ollama', model: 'm', role: 'Pilot' });
    expect(mergeChannelAgentPatch(agent, { provider: null })).toEqual({ name: 'Scout', traits: ['dry'] });
    expect(mergeChannelAgentPatch(agent, null)).toEqual({});
  });

  it('normalizes every channel record, including stored agents', () => {
    const { channels } = normalizeChannels({ channels: [{ label: 'A', avatar: 'a.png', agent: { name: 'Scout', bogus: 1 } }] });
    expect(channels).toHaveLength(6);
    expect(channels[0]).toEqual({ label: 'A', avatar: 'a.png', agent: { name: 'Scout' } });
    expect(channels[1]).toEqual({ label: '', avatar: null, agent: {} });
  });

  it('persists only the opt-in learned driver and validates channel patches', () => {
    const { channels } = normalizeChannels({ channels: [
      { lipSyncDriver: 'callable-tiny' }, { lipSyncDriver: 'baseline' }, { lipSyncDriver: 'external-model' }, {},
    ] });
    expect(channels[0].lipSyncDriver).toBe('callable-tiny');
    expect(channels.slice(1).every(channel => !Object.hasOwn(channel, 'lipSyncDriver'))).toBe(true);
    expect(voiceAvatarChannelPatchSchema.safeParse({ lipSyncDriver: 'callable-tiny' }).success).toBe(true);
    expect(voiceAvatarChannelPatchSchema.safeParse({ lipSyncDriver: 'baseline' }).success).toBe(true);
    expect(voiceAvatarChannelPatchSchema.safeParse({ lipSyncDriver: 'https://example.invalid/model' }).success).toBe(false);
  });

  it('preserves attached humanoid and photo-derived 3D rigs when the fallback portrait changes', () => {
    const humanoidRig = { humanoidAvatarId: 'humanoid-1', sourceAvatar: 'old.png' };
    const photoRig = { mediaKey: 'photo-rig.glb', sourceAvatar: 'old.png' };
    const { channels } = normalizeChannels({
      channels: [
        { label: 'Operator', avatar: 'new.png', renderer: 'rigged', rig: humanoidRig },
        { label: 'Research', avatar: 'other.png', renderer: 'rigged', rig: photoRig },
        { label: 'Ops', avatar: null, renderer: 'rigged', rig: { humanoidAvatarId: 'humanoid-2' } },
      ],
    });
    expect(channels[0]).toEqual({ label: 'Operator', avatar: 'new.png', agent: {}, renderer: 'rigged', rig: humanoidRig });
    expect(channels[1]).toEqual({ label: 'Research', avatar: 'other.png', agent: {}, renderer: 'rigged', rig: photoRig });
    expect(channels[2]).toEqual({ label: 'Ops', avatar: null, agent: {}, renderer: 'rigged', rig: { humanoidAvatarId: 'humanoid-2' } });
  });
});
