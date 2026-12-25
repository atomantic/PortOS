import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeHeadAudioModel, registerVoiceRigOutput, resetVoiceRigOutput, subscribeVoiceRigSpeech } from './voiceRigAudio.js';

const model = () => Array.from({ length: 39 }, () => ({ group: 0, viseme: 0, mu: Array(12).fill(0), sigmaInvLower: Array(78).fill(0) }));
let nodes;
class TestNode {
  constructor() {
    this.port = { postMessage: vi.fn(), onmessage: null };
    this.disconnect = vi.fn();
    nodes.push(this);
  }
}
beforeEach(() => {
  nodes = [];
  vi.stubGlobal('AudioWorkletNode', TestNode);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => model() })));
});
afterEach(() => vi.unstubAllGlobals());

it('validates fixed classifier data without requiring code execution', () => {
  expect(decodeHeadAudioModel(model())).toHaveLength(39);
  expect(() => decodeHeadAudioModel([])).toThrow(/size/);
  const bad = model(); bad[0].mu[0] = Number.NaN;
  expect(() => decodeHeadAudioModel(bad)).toThrow(/weights/);
});

it('only loads a parallel tap when a rig subscribes; interruption retires old messages', async () => {
  const context = { audioWorklet: { addModule: vi.fn(async () => {}) } };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const unregister = registerVoiceRigOutput(context, source);
  expect(context.audioWorklet.addModule).not.toHaveBeenCalled();
  const handler = vi.fn();
  const off = subscribeVoiceRigSpeech(handler);
  await vi.waitFor(() => expect(source.connect).toHaveBeenCalledTimes(1));
  const first = nodes[0];
  const stale = first.port.onmessage;
  stale({ data: { event: 'viseme', viseme: 0 } });
  expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ jaw_drop: .57 }));
  resetVoiceRigOutput(source);
  expect(handler).toHaveBeenLastCalledWith({});
  stale({ data: { event: 'viseme', viseme: 4 } });
  expect(handler).toHaveBeenLastCalledWith({});
  await vi.waitFor(() => expect(source.connect).toHaveBeenCalledTimes(2));
  nodes[1].port.onmessage({ data: { event: 'viseme', viseme: 4 } });
  expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ lip_pucker_l: .85 }));
  off();
  expect(source.disconnect).toHaveBeenCalledWith(nodes[1]);
  unregister();
});
