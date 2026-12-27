import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeHeadAudioModel, registerVoiceRigOutput, resetVoiceRigOutput, sampleVoiceRigCallableSpeech, sampleVoiceRigSpeech, subscribeVoiceRigSpeech, trackVoiceRigBuffer } from './voiceRigAudio.js';
import { NEUTRAL_RIG_POSE } from '../lib/voiceRigMotion.js';

vi.mock('./voiceRigCallableSandbox.js', () => ({ createCallableSandboxWorker: () => new Worker() }));

it('opts into learned mouth-only frames after scheduled playback and discards stale replies on cut', () => {
  const workers = [];
  vi.stubGlobal('Worker', class {
    constructor() { workers.push(this); }
    postMessage = vi.fn();
    terminate = vi.fn();
  });
  const { context, source, unregister } = outputWithAnalyser();
  context.currentTime = 1;
  const ordinary = subscribeVoiceRigSpeech(vi.fn());
  expect(workers).toHaveLength(0);
  ordinary();
  const off = subscribeVoiceRigSpeech(vi.fn(), { driver: 'callable-tiny' });
  const worker = workers[0];
  worker.onmessage({ data: { event: 'ready' } });
  const samples = new Float32Array(2400).fill(.1);
  const buffer = { sampleRate: 24000, duration: .1, length: samples.length, numberOfChannels: 1,
    copyFromChannel: (destination, _channel, first) => destination.set(samples.subarray(first, first + destination.length)) };
  const first = { buffer };
  const release = trackVoiceRigBuffer(source, first, 1.03, 'first');
  const packet = worker.postMessage.mock.calls[0][0];
  expect(packet.samples.length).toBeLessThanOrEqual(1920);
  expect(sampleVoiceRigCallableSpeech()).toBeNull();
  const weights = new Float32Array(51);
  weights[24] = .7; weights[26] = 1;
  worker.onmessage({ data: { event: 'result', epoch: packet.epoch, frames: [{ at: 1.03, weights }] } });
  context.currentTime = 1.04;
  expect(sampleVoiceRigCallableSpeech()).toMatchObject({ jaw_drop: 0, lip_pressor_l: 1, lip_pressor_r: 1 });
  const inFlight = worker.postMessage.mock.calls.at(-1)[0];
  resetVoiceRigOutput(source, [first]);
  release();
  worker.onmessage({ data: { event: 'result', epoch: inFlight.epoch, frames: [{ at: 1.07, weights }] } });
  context.currentTime = 1.08;
  expect(sampleVoiceRigCallableSpeech()).toBeNull();
  const next = { buffer };
  trackVoiceRigBuffer(source, next, 1.11, 'second');
  const second = worker.postMessage.mock.calls.at(-1)[0];
  expect(second.epoch).not.toBe(packet.epoch);
  worker.onmessage({ data: { event: 'result', epoch: second.epoch, frames: [{ at: 1.11, weights: new Float32Array(50) }] } });
  context.currentTime = 1.12;
  expect(sampleVoiceRigCallableSpeech()).toBeNull();
  off();
  expect(worker.terminate).toHaveBeenCalledOnce();
  unregister();
});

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
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    analyser.level = .08;
    expect(sampleVoiceRigSpeech().jaw_drop).toBeCloseTo(.3);
    analyser.level = 1;
    expect(sampleVoiceRigSpeech().jaw_drop).toBe(.57);
    context.state = 'suspended';
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    context.state = 'running';
    resetVoiceRigOutput(source);
    expect(source.disconnect).toHaveBeenCalledWith(analyser);
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    source.connect.mock.calls[1][0].level = .1;
    expect(sampleVoiceRigSpeech().jaw_drop).toBeGreaterThan(0);
  } finally {
    off();
    unregister();
  }
  expect(source.disconnect).toHaveBeenCalledTimes(2);
  expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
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
    expect(sampleVoiceRigSpeech().jaw_drop).toBeCloseTo(.28);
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

it('samples only audible assistant buffers on the play clock and ignores late classifier endings', async () => {
  const { context, source, unregister } = outputWithAnalyser({ addModule: async () => {} });
  source.gain = { value: 1 };
  context.currentTime = 1;
  const sampleRate = 44100;
  const channel = Float32Array.from({ length: sampleRate }, (_, i) =>
    i < sampleRate / 2 ? .25 * Math.sin(2 * Math.PI * 740 * i / sampleRate) : 0);
  const buffer = {
    sampleRate, duration: 1, length: channel.length, numberOfChannels: 2,
    copyFromChannel: vi.fn((dest, c, first) => {
      if (c === 0) dest.fill(0);
      else dest.set(channel.subarray(first, first + dest.length));
    }),
  };
  const release = trackVoiceRigBuffer(source, { buffer }, 2);
  expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
  const listener = vi.fn();
  const off = subscribeVoiceRigSpeech(listener);
  try {
    await vi.waitFor(() => expect(nodes).toHaveLength(1));
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    expect(buffer.copyFromChannel).not.toHaveBeenCalled();
    context.currentTime = 2.1;
    expect(sampleVoiceRigSpeech().jaw_drop).toBeGreaterThan(.4);
    const event = nodes[0].port.onmessage;
    listener.mockClear();
    event({ data: { event: 'ended' } });
    expect(listener).not.toHaveBeenCalled();
    expect(sampleVoiceRigSpeech().jaw_drop).toBeGreaterThan(.4);
    source.gain.value = 0;
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    source.gain.value = 1;
    context.state = 'suspended';
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    context.state = 'running';
    context.currentTime = 2.7;
    event({ data: { event: 'viseme', viseme: 0 } });
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
    release();
    expect(sampleVoiceRigSpeech()).toBe(NEUTRAL_RIG_POSE);
  } finally {
    off();
    unregister();
  }
});

it('aligns short completed packets with delayed speaker output and clears pending motion on barge-in', () => {
  const { context, source, unregister } = outputWithAnalyser();
  const off = subscribeVoiceRigSpeech(vi.fn());
  const clock = vi.spyOn(performance, 'now');
  context.getOutputTimestamp = () => ({ contextTime: context.currentTime - .1, performanceTime: performance.now() });
  const sampleRate = 24000;
  const buffer = {
    sampleRate, duration: .05, length: sampleRate / 20, numberOfChannels: 1,
    copyFromChannel(dest, _channel, first) {
      for (let i = 0; i < dest.length; i++) dest[i] = .25 * Math.sin(2 * Math.PI * 800 * (i + first) / sampleRate);
    },
  };
  const sample = ms => {
    clock.mockReturnValue(ms);
    context.currentTime = ms / 1000;
    return sampleVoiceRigSpeech();
  };
  try {
    const release = trackVoiceRigBuffer(source, { buffer }, 1);
    expect(sample(1000)).toBe(NEUTRAL_RIG_POSE);
    release();
    expect(sample(1050)).toBe(NEUTRAL_RIG_POSE);
    expect(sample(1110).jaw_drop).toBeGreaterThan(.4);
    expect(sample(1170)).toBe(NEUTRAL_RIG_POSE);
    trackVoiceRigBuffer(source, { buffer }, 2);
    expect(sample(2000)).toBe(NEUTRAL_RIG_POSE);
    resetVoiceRigOutput(source);
    expect(sample(2110)).toBe(NEUTRAL_RIG_POSE);
  } finally {
    clock.mockRestore();
    off();
    unregister();
  }
});
