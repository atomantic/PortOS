import { describe, expect, it, vi } from 'vitest';
import { createDawEngine, synthBufferKey } from './dawAudioEngine.js';

vi.mock('../../../lib/audioContext.js', () => ({
  acquireAudioSession: vi.fn(() => vi.fn()),
  resumeAudioContext: vi.fn(async () => {}),
}));

/** A recording stand-in for the Web Audio graph: nodes remember their params, links and calls. */
function fakeAudio() {
  const contexts = [];
  const param = (value = 0) => ({
    value,
    events: [],
    setValueAtTime(v, t) { this.events.push(['set', v, t]); },
    linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); },
  });
  const node = (type, extra = {}) => ({
    type,
    links: [],
    connect(target, output, input) { this.links.push({ target, output, input }); },
    disconnect() { this.links = []; },
    ...extra,
  });
  function AudioContextCtor(options) {
    const context = {
      options,
      currentTime: 0,
      state: 'running',
      destination: node('destination'),
      sources: [],
      nodes: [],
      closed: false,
      createGain: () => track(node('gain', { gain: param(1) })),
      createBiquadFilter: () => track(node('biquad', { frequency: param(), gain: param(), Q: param(1) })),
      createChannelSplitter: () => track(node('splitter')),
      createChannelMerger: () => track(node('merger')),
      createAnalyser: () => track(node('analyser', { fftSize: 2048, getFloatTimeDomainData: (data) => data.fill(0.25) })),
      createDynamicsCompressor: () => track(node('compressor', {
        threshold: param(), ratio: param(), knee: param(), attack: param(), release: param(),
      })),
      createBufferSource() {
        const source = node('source', {
          playbackRate: param(1), loop: false, started: null, stoppedAt: null,
          start(when, offset) { this.started = { when, offset }; },
          stop(when) { this.stoppedAt = when; },
        });
        context.sources.push(source);
        return source;
      },
      decodeAudioData: async (bytes) => ({ duration: bytes.seconds }),
      close: async () => { context.closed = true; },
    };
    const track = (created) => {
      context.nodes.push(created);
      return created;
    };
    contexts.push(context);
    return context;
  }
  return { AudioContextCtor, contexts };
}

/** Walk one strip from its input: three EQ bands, the balance split, then the gate. */
function readStrip(input) {
  const next = (n) => n.links[0].target;
  const low = next(input);
  const mid = next(low);
  const eq = [low, mid, next(mid)];
  const splitter = next(eq[2]);
  const [left, right] = splitter.links.map((link) => link.target);
  const gate = next(next(left));
  return { input, eq, left, right, gate };
}

const strip = (id, fields = {}) => ({ id, name: id, pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, ...fields });
const clip = (fields = {}) => ({
  id: 'clip-a', label: 'A', audioFilename: 'a.wav', startSec: 2, durationSec: 4, inSec: 1, outSec: 5,
  fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false, ...fields,
});
const session = (lanes, fields = {}) => ({
  bpm: 120, timeSignature: [4, 4], bars: 2, loopRange: null, groups: [], lanes,
  master: { gainDb: 0, limiterTruePeak: true, eq: { lowDb: 0, midDb: 0, highDb: 0 } }, ...fields,
});
const lane = (id, fields = {}) => ({ ...strip(id), kind: 'audio', gainDb: 0, clips: [], ...fields });

function setup(lanes, fields) {
  const audio = fakeAudio();
  const timers = [];
  const states = [];
  const engine = createDawEngine({
    AudioContextCtor: audio.AudioContextCtor,
    onStateChange: (state) => states.push(state),
    setTimer: (fn, ms) => timers.push({ fn, ms }) - 1,
    clearTimer: (id) => { timers[id] = null; },
  });
  engine.setSession(session(lanes, fields));
  return { engine, audio, timers, states, context: () => audio.contexts[0] };
}

const decodeInto = async (engine, key, seconds) => engine.setBuffer(key, await engine.decode({ seconds }));

describe('createDawEngine', () => {
  it('starts each clip on the shared clock at its offset and stops it where it ends', async () => {
    const { engine, context, states } = setup([lane('vox', { clips: [clip()] }), lane('bass', { clips: [clip({ id: 'b', audioFilename: 'b.wav', startSec: 0, inSec: 0, outSec: 3, durationSec: 3 })] })]);
    await decodeInto(engine, 'a.wav', 10);
    await decodeInto(engine, 'b.wav', 10);
    await engine.start();

    expect(context().options).toEqual({ sampleRate: 48000 });
    const [vox, bass] = context().sources;
    expect(vox.started).toEqual({ when: 2.03, offset: 1 });
    expect(vox.stoppedAt).toBeCloseTo(6.03);
    expect(bass.started).toEqual({ when: 0.03, offset: 0 });
    expect(states.at(-1)).toEqual({ playing: true, paused: false });
  });

  it('resumes mid-clip at the right source offset, honoring playback rate and loop wrap', async () => {
    const { engine, context } = setup([lane('vox', { clips: [clip({ playbackRate: 2, loop: true, durationSec: 6 })] })]);
    await decodeInto(engine, 'a.wav', 10);
    engine.seek(4);
    await engine.resume();
    const [source] = context().sources;
    // 2 s into the clip at rate 2 is 4 s of source; the 4 s loop wraps back to its start.
    expect(source.started.offset).toBe(1);
    expect(source.loop).toBe(true);
    expect([source.loopStart, source.loopEnd]).toEqual([1, 5]);
    expect(source.playbackRate.value).toBe(2);
  });

  it('gates muted and non-soloed lanes and applies the bounce pan law and EQ', async () => {
    const { engine, context } = setup([
      lane('a', { solo: true, pan: 0.5, gainDb: -6, eq: { lowDb: 3, midDb: -2, highDb: 1 } }),
      lane('b', { pan: -1 }),
    ]);
    await engine.decode({ seconds: 1 });
    // Strip inputs are the explicit-stereo gains, created master first, then lanes in order.
    const [, a, b] = context().nodes.filter((n) => n.type === 'gain' && n.channelCountMode === 'explicit').map(readStrip);
    expect(a.eq.map((band) => [band.type, band.frequency.value, band.gain.value])).toEqual([['lowshelf', 120, 3], ['peaking', 1000, -2], ['highshelf', 6000, 1]]);
    expect(a.input.gain.value).toBeCloseTo(0.501, 3);
    expect([a.left.gain.value, a.right.gain.value]).toEqual([0.5, 1]);
    expect([b.left.gain.value, b.right.gain.value]).toEqual([1, 0]);
    expect([a.gate.gain.value, b.gate.gain.value]).toEqual([1, 0]);

    engine.setSession(session([lane('a', { muted: true }), lane('b')]));
    expect([a.gate.gain.value, b.gate.gain.value]).toEqual([0, 1]);
  });

  it('schedules the next loop pass ahead of the loop end and counts loops', async () => {
    const { engine, context, timers } = setup([lane('vox', { clips: [clip({ startSec: 0, inSec: 0, outSec: 8, durationSec: 8 })] })], {
      loopRange: { startSec: 1, endSec: 3 },
    });
    await decodeInto(engine, 'a.wav', 10);
    engine.seek(1);
    await engine.resume();
    expect(context().sources[0].started).toEqual({ when: 0.03, offset: 1 });
    expect(context().sources[0].stoppedAt).toBeCloseTo(2.03);
    expect(timers[0].ms).toBeCloseTo((2.03 - 0.25) * 1000);

    context().currentTime = 1.8;
    timers[0].fn();
    const next = context().sources[1];
    expect(next.started.when).toBeCloseTo(2.03);
    expect(next.started.offset).toBe(1);
    expect(engine.loops()).toBe(0);
    context().currentTime = 2.5;
    expect(engine.loops()).toBe(1);
    expect(engine.position()).toBeCloseTo(1.47);
  });

  it('plays a rendered synth lane from bar 1 and stops at the end of the arrangement', async () => {
    const { engine, context, timers, states } = setup([lane('synth', { kind: 'synth' })]);
    await decodeInto(engine, synthBufferKey('synth'), 6);
    expect(engine.seconds()).toBe(6);
    await engine.start();
    expect(context().sources[0].started).toEqual({ when: 0.03, offset: 0 });
    context().currentTime = 6.1;
    timers.at(-1).fn();
    expect(states.at(-1)).toEqual({ playing: false, paused: false });
    expect(engine.position()).toBe(0);
  });

  it('pauses at the playhead, re-schedules on arrangement edits only, and closes its context on dispose', async () => {
    const lanes = [lane('vox', { clips: [clip()] })];
    const { engine, context } = setup(lanes);
    await decodeInto(engine, 'a.wav', 10);
    await engine.start();
    context().currentTime = 3;
    engine.setSession(session([{ ...lanes[0], gainDb: -6 }]));
    expect(context().sources).toHaveLength(1);
    engine.setSession(session([{ ...lanes[0], clips: [clip({ startSec: 4 })] }]));
    await Promise.resolve();
    expect(context().sources).toHaveLength(2);

    engine.pause();
    expect(engine.position()).toBeCloseTo(2.97);
    expect(context().sources[1].stoppedAt).not.toBeNull();
    await engine.dispose();
    expect(context().closed).toBe(true);
    await expect(engine.decode({ seconds: 1 })).rejects.toMatchObject({ code: 'DAW_ENGINE_CLOSED' });
  });
});
