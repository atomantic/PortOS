import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeHeadAudioModel, registerVoiceRigOutput, resetVoiceRigOutput, sampleVoiceRigFallback, subscribeVoiceRigSpeech } from './voiceRigAudio.js';
import { NEUTRAL_RIG_POSE } from '../lib/voiceRigMotion.js';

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

function outputWithAnalyser(audioWorklet) {
  const context = {
    state: 'running',
    audioWorklet,
    createAnalyser: vi.fn(() => ({
      level: 0,
      getFloatTimeDomainData(samples) { samples.fill(this.level); },
      disconnect: vi.fn(),
    })),
  };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const unregister = registerVoiceRigOutput(context, source);
  return { context, source, unregister };
}

it('samples assistant level only for a visible rig without worklet support, and retires it on interruption', () => {
  const { context, source, unregister } = outputWithAnalyser();
  expect(context.createAnalyser).not.toHaveBeenCalled();
  const off = subscribeVoiceRigSpeech(vi.fn());
  try {
    const analyser = source.connect.mock.calls[0][0];
    analyser.level = .002;
    expect(sampleVoiceRigFallback()).toBe(NEUTRAL_RIG_POSE);
    analyser.level = .08;
    expect(sampleVoiceRigFallback().jaw_drop).toBeCloseTo(.3);
    analyser.level = 1;
    expect(sampleVoiceRigFallback().jaw_drop).toBe(.57);
    context.state = 'suspended';
    expect(sampleVoiceRigFallback()).toBe(NEUTRAL_RIG_POSE);
    context.state = 'running';
    resetVoiceRigOutput(source);
    expect(source.disconnect).toHaveBeenCalledWith(analyser);
    expect(sampleVoiceRigFallback()).toBe(NEUTRAL_RIG_POSE);
    source.connect.mock.calls[1][0].level = .1;
    expect(sampleVoiceRigFallback().jaw_drop).toBeGreaterThan(0);
  } finally {
    off();
    unregister();
  }
  expect(source.disconnect).toHaveBeenCalledTimes(2);
  expect(sampleVoiceRigFallback()).toBe(NEUTRAL_RIG_POSE);
});

it('falls back if the classifier stops and ignores retired worklet events', async () => {
  const { source, unregister } = outputWithAnalyser({ addModule: async () => {} });
  const handler = vi.fn();
  const off = subscribeVoiceRigSpeech(handler);
  try {
    await vi.waitFor(() => expect(source.connect).toHaveBeenCalledTimes(1));
    const worklet = nodes[0];
    const stale = worklet.port.onmessage;
    const fail = worklet.onprocessorerror;
    stale({ data: { event: 'viseme', viseme: 0 } });
    fail();
    expect(source.disconnect).toHaveBeenCalledWith(worklet);
    const analyser = source.connect.mock.calls[1][0];
    analyser.level = .075;
    stale({ data: { event: 'viseme', viseme: 0 } });
    fail();
    expect(handler).toHaveBeenLastCalledWith(NEUTRAL_RIG_POSE);
    expect(sampleVoiceRigFallback().jaw_drop).toBeCloseTo(.28);
    expect(source.connect).toHaveBeenCalledTimes(2);
  } finally {
    off();
    unregister();
  }
});

it('cannot install a fallback for a worklet download that fails after the portrait unmounts', async () => {
  const pending = Promise.withResolvers();
  const { source, unregister } = outputWithAnalyser({ addModule: () => pending.promise });
  const off = subscribeVoiceRigSpeech(vi.fn());
  off();
  pending.reject(new Error('offline'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(source.connect).not.toHaveBeenCalled();
  unregister();
});
