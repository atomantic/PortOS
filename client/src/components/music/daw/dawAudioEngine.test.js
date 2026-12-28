// @vitest-environment node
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
    cancelScheduledValues(t) { this.events.push(['cancel', t]); },
    setValueAtTime(v, t) { this.events.push(['set', v, t]); },
    linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); },
    exponentialRampToValueAtTime(v, t) { this.events.push(['exponential', v, t]); },
  });
  const node = (type, extra = {}) => ({
    type,
    links: [],
    connect(target, output, input) { this.links.push({ target, output, input }); },
    disconnect(target) { this.links = target ? this.links.filter((link) => link.target !== target) : []; },
    ...extra,
  });
  function AudioContextCtor(options) {
    const context = {
      options,
      sampleRate: options.sampleRate,
      currentTime: 0,
      state: 'running',
      destination: node('destination'),
      sources: [],
      nodes: [],
      closed: false,
      createGain: () => track(node('gain', { gain: param(1) })),
      createBiquadFilter: () => track(node('biquad', { frequency: param(), gain: param(), Q: param(1) })),
      createConvolver: () => track(node('convolver', { normalize: true })),
      createBuffer: (channels, length) => ({ channels, length, copyToChannel: vi.fn() }),
      createDelay: () => track(node('delay', { delayTime: param() })),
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

function setup(lanes, fields, options = {}) {
  const audio = fakeAudio();
  const timers = [];
  const states = [];
  const engine = createDawEngine({
    ...options,
    AudioContextCtor: audio.AudioContextCtor,
    onStateChange: (state) => states.push(state),
    setTimer: (fn, ms) => timers.push({ fn, ms }) - 1,
    clearTimer: (id) => { timers[id] = null; },
  });
  engine.setSession(session(lanes, fields));
  return { engine, audio, timers, states, context: () => audio.contexts[0] };
}

/** Stand-ins for `createSynthSession` on a host clock: each records its cues and its fate. */
function fakeSynths() {
  const made = [];
  const createSynth = ({ context, destination }) => {
    const synth = {
      context, destination, cues: [], clears: 0, stopped: false,
      prepare: vi.fn(async () => {}),
      cue: (position, at, end) => synth.cues.push({ position, at, end }),
      clearCues: () => {
        synth.clears += 1;
        synth.cues = [];
      },
      setRemix: vi.fn(),
      setSilent: vi.fn(),
      stop: () => { synth.stopped = true; },
    };
    made.push(synth);
    return synth;
  };
  return { made, createSynth };
}
const cue = (position, at, end) => ({ position: expect.closeTo(position, 6), at: expect.closeTo(at, 6), end: expect.closeTo(end, 6) });
const scored = (seconds) => ({ ok: true, engineScore: { seconds } });
// Let a re-cue started without awaiting (seek, swap) finish.
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

const decodeInto = async (engine, key, seconds) => engine.setBuffer(key, await engine.decode({ seconds }));

describe('createDawEngine', () => {
  it('overrides the project loop for audition and continues linearly at the live position on release', async () => {
    const savedLoop = { startSec: 2, endSec: 5 };
    const lanes = [lane('vox', { clips: [clip()] })];
    const { engine, context, timers, states } = setup(lanes, { loopRange: savedLoop, bars: 4 });
    await decodeInto(engine, 'a.wav', 10);
    await engine.start();

    engine.setAuditionLoop({ startSec: 3, endSec: 4 });
    expect(engine.position()).toBe(3);
    expect(context().sources.at(-1).stoppedAt).toBeCloseTo(1);
    context().currentTime = 0.95;
    timers.at(-1).fn(); // the next pass is scheduled in advance
    context().currentTime = 1.25;
    expect(engine.position()).toBeCloseTo(3.25);

    engine.setAuditionLoop(null);
    expect(engine.position()).toBeCloseTo(3.25);
    expect(context().sources.at(-1).started).toEqual({ when: 1.25, offset: 2.25 });
    expect(context().sources.at(-1).stoppedAt).toBeCloseTo(4);
    expect(engine.isPlaying()).toBe(true);
    expect(states.every((state) => state.playing)).toBe(true);
    expect(savedLoop).toEqual({ startSec: 2, endSec: 5 });

    engine.stop();
    engine.seek(3);
    await engine.resume();
    expect(context().sources.at(-1).stoppedAt).toBeCloseTo(3.28);
  });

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

  it('taps the master output after its analyser for recording, and releases the tap', () => {
    const audio = fakeAudio();
    const Ctor = function (options) {
      const context = audio.AudioContextCtor(options);
      context.createMediaStreamDestination = () => ({ type: 'stream', stream: { id: 'out' } });
      return context;
    };
    const engine = createDawEngine({ AudioContextCtor: Ctor });
    engine.setSession(session([lane('a')]));
    const capture = engine.captureStream();
    expect(capture.stream).toEqual({ id: 'out' });
    const analyser = engine.analyser();
    expect(analyser.links.map((link) => link.target.type)).toEqual(['destination', 'stream']);
    capture.release();
    expect(analyser.links.map((link) => link.target.type)).toEqual(['destination']);
  });

  it('applies master level before the limiter, as the bounce does, so a louder master is limited too', () => {
    const { engine, context } = setup([lane('a')], { master: { gainDb: 6, limiterTruePeak: true, eq: { lowDb: 0, midDb: 0, highDb: 0 } } });
    void engine.decode({ seconds: 1 }); // creates the context, as the first decode does
    const nodes = context().nodes;
    const analyser = engine.analyser();
    const limiter = nodes.find((node) => node.type === 'compressor');
    const masterGain = nodes.find((node) => node.type === 'gain' && node.links.some((link) => link.target === limiter));
    expect(masterGain).toBeDefined();
    expect(limiter.links.map((link) => link.target)).toEqual([analyser]);
    expect(masterGain.links.map((link) => link.target)).toEqual([limiter]);
    expect(nodes.filter((node) => node.links.some((link) => link.target === masterGain))).toHaveLength(1);
  });

  it('cannot capture where the browser has no media stream destination', () => {
    const { engine } = setup([lane('a')]);
    expect(engine.captureStream()).toBeNull();
  });

  it('keeps a Synth lane silent until its compiled score plays live', async () => {
    const { engine, context } = setup([lane('synth', { kind: 'synth' })]);
    // Audio under the lane's timeline key is never played as the lane.
    await decodeInto(engine, synthBufferKey('synth'), 6);
    expect(engine.seconds()).toBe(4);
    await engine.start();
    expect(context().sources).toHaveLength(0);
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

  it('plays a live Synth lane through its strip, cued on the clips\' clock across play, seek, pause and loop', async () => {
    const synths = fakeSynths();
    const { engine, context, timers } = setup([
      lane('vox', { clips: [clip({ startSec: 0, inSec: 0, outSec: 8, durationSec: 8 })] }),
      lane('synth', { kind: 'synth' }),
    ], {}, { createSynth: synths.createSynth });
    await decodeInto(engine, 'a.wav', 10);
    const validated = scored(6);
    expect(await engine.setLiveSynth('synth', validated)).toBe(true);
    const [synth] = synths.made;
    expect(synth.prepare).toHaveBeenCalledWith(validated);
    expect(synth.context).toBe(context());
    // The worklet feeds the lane strip, so the lane's gain, EQ, pan and mute apply to it.
    const stripInputs = context().nodes.filter((n) => n.type === 'gain' && n.channelCountMode === 'explicit');
    expect(synth.destination).toBe(stripInputs[2]);
    expect(engine.liveSynth('synth')).toBe(synth);

    await engine.start();
    const [vox] = context().sources;
    expect(vox.started).toEqual({ when: 0.03, offset: 0 });
    expect(synth.cues).toEqual([cue(0, 0.03, 6.03)]);
    // No render clip plays for a live lane.
    expect(context().sources).toHaveLength(1);

    context().currentTime = 2;
    engine.seek(3);
    await settle();
    expect(context().sources[1].started).toEqual({ when: 2.03, offset: 3 });
    expect(synth.cues).toEqual([cue(3, 2.03, 5.03)]);

    engine.pause();
    expect(synth.cues).toEqual([]);
    expect(engine.position()).toBe(3);

    engine.setSession(session([lane('vox', { clips: [clip({ startSec: 0, inSec: 0, outSec: 8, durationSec: 8 })] }), lane('synth', { kind: 'synth' })], {
      loopRange: { startSec: 1, endSec: 3 },
    }));
    engine.seek(1);
    await engine.resume();
    expect(synth.cues).toEqual([cue(1, 2.03, 4.03)]);
    context().currentTime = 3.8;
    timers.at(-1).fn();
    // The next pass starts and stops the synth on exactly the clip's samples.
    const next = context().sources.at(-1);
    expect(next.started.offset).toBe(1);
    expect(synth.cues).toEqual([cue(1, 2.03, 4.03), { position: 1, at: next.started.when, end: next.stoppedAt }]);
    expect(next.started.when).toBeCloseTo(4.03);
  });

  it('reopens the audio gate when a same-length Synth edit removes the soloed track', async () => {
    const synths = fakeSynths();
    const lanes = [
      lane('vox', { clips: [clip()] }),
      lane('synth', { kind: 'synth', synthSource: 'kick and bass', synthMix: { solo: ['kick'] } }),
    ];
    const { engine, context } = setup(lanes, {}, { createSynth: synths.createSynth });
    const score = (...names) => ({ ok: true, engineScore: { seconds: 4, tracks: names.map((name) => ({ name })) } });
    await decodeInto(engine, 'a.wav', 10);
    await engine.setLiveSynth('synth', score('kick', 'bass'));
    await engine.start();

    const [voice] = context().sources;
    const gate = readStrip(voice.links[0].target.links[0].target).gate.gain;
    const [synth] = synths.made;
    expect(gate.value).toBe(0);
    expect(synth.setSilent).toHaveBeenLastCalledWith(['bass']);

    engine.setSession(session([lanes[0], { ...lanes[1], synthSource: 'drums and bass' }]));
    await engine.setLiveSynth('synth', score('drums', 'bass'));
    expect(gate.value).toBe(1);
    expect(synth.setSilent).toHaveBeenLastCalledWith([]);
    expect(context().sources).toEqual([voice]);

    await engine.setLiveSynth('synth', score('kick', 'bass'));
    expect(gate.value).toBe(0);
    engine.setSession(session(lanes, { importedCodeInert: true }));
    expect(gate.value).toBe(1);
  });

  it('swaps an edited score in place, re-cues only for a new length, and silences a lane whose score is removed', async () => {
    const synths = fakeSynths();
    const { engine, context } = setup([lane('synth', { kind: 'synth' })], {}, { createSynth: synths.createSynth });
    await engine.setLiveSynth('synth', scored(4));
    expect(engine.seconds()).toBe(4);
    await engine.start();
    const [synth] = synths.made;
    expect(context().sources).toHaveLength(0);
    expect(synth.cues).toEqual([cue(0, 0.03, 4.03)]);
    const startClears = synth.clears;

    context().currentTime = 1;
    await engine.setLiveSynth('synth', scored(4));
    await settle();
    expect(synth.prepare).toHaveBeenCalledTimes(2);
    expect(synth.clears).toBe(startClears);

    await engine.setLiveSynth('synth', scored(8));
    await settle();
    expect(synth.clears).toBe(startClears + 1);
    expect(synth.cues).toEqual([cue(0.97, 1.03, 8.06)]);

    expect(await engine.setLiveSynth('synth', null)).toBe(false);
    await settle();
    expect(synth.stopped).toBe(true);
    expect(engine.liveSynth('synth')).toBeNull();
    expect(context().sources).toHaveLength(0);

    await engine.setLiveSynth('synth', scored(4));
    engine.setSession(session([]));
    expect(synths.made[1].stopped).toBe(true);
  });

  it('plays a dB-linear gain ramp from the start and seeks to the same midpoint', async () => {
    const automatedLane = lane('vox', {
      automation: {
        gainDb: { enabled: true, points: [
          { atSec: 0, value: -60, shape: 'linear' },
          { atSec: 4, value: 0, shape: 'linear' },
          { atSec: 5, value: 0, shape: 'hold' },
          { atSec: 6, value: -6, shape: 'linear' },
        ] },
      },
    });
    const { engine, context } = setup([automatedLane], { bars: 4 });
    await engine.start();
    const [, voxStrip] = context().nodes.filter((n) => n.type === 'gain' && n.channelCountMode === 'explicit').map(readStrip);
    const events = voxStrip.input.gain.events;
    const [start, end, flat, hold] = events.filter(([kind]) => kind !== 'cancel');
    expect(start).toEqual(['set', 0.001, expect.closeTo(0.03, 5)]);
    expect(end).toEqual(['exponential', 1, expect.closeTo(4.03, 5)]);
    expect(flat).toEqual(['set', 1, expect.closeTo(5.03, 5)]);
    expect(hold).toEqual(['set', expect.closeTo(10 ** (-6 / 20), 5), expect.closeTo(6.03, 5)]);

    const midpoint = Math.sqrt(start[1] * end[1]);
    expect(midpoint).toBeCloseTo(0.031623, 5);

    context().currentTime = 2.03;
    const beforeEdit = events.length;
    engine.setSession(session([{ ...automatedLane, pan: 0.25 }], { bars: 4 }));
    expect(events.slice(beforeEdit, beforeEdit + 3)).toEqual([
      ['cancel', 2.03],
      ['set', expect.closeTo(midpoint, 5), 2.03],
      ['exponential', 1, expect.closeTo(4.03, 5)],
    ]);

    const beforeSeek = events.length;
    engine.seek(2);
    await settle();
    expect(events.slice(beforeSeek)).toContainEqual([
      'set', expect.closeTo(midpoint, 5), expect.closeTo(2.06, 5),
    ]);
  });

  it('schedules gain, pan (with zero crossing), and mute automation across mid-ramp seeks and loop wraps', async () => {
    const automatedLane = lane('vox', {
      clips: [clip({ startSec: 0, inSec: 0, outSec: 8, durationSec: 8 })],
      automation: {
        gainDb: { enabled: true, points: [{ atSec: 0, value: -60, shape: 'linear' }, { atSec: 4, value: 0, shape: 'linear' }] },
        pan: { enabled: true, points: [{ atSec: 0, value: -1, shape: 'linear' }, { atSec: 4, value: 1, shape: 'linear' }] },
        muted: { enabled: true, points: [{ atSec: 0, value: 0, shape: 'hold' }, { atSec: 2, value: 1, shape: 'hold' }] },
      },
    });
    const { engine, context, timers } = setup([automatedLane], {
      loopRange: { startSec: 1, endSec: 3 },
    });
    await decodeInto(engine, 'a.wav', 10);

    // Mid-ramp seek at t = 1s (quarter way from -60 dB to 0 dB => -45 dB; pan = -0.5 => left 1, right 0.5).
    engine.seek(1);
    await engine.resume();
    const [, voxStrip] = context().nodes.filter((n) => n.type === 'gain' && n.channelCountMode === 'explicit').map(readStrip);

    const gainEvents = voxStrip.input.gain.events.filter(([kind]) => kind !== 'cancel');
    expect(gainEvents[0][0]).toBe('set');
    expect(gainEvents[0][1]).toBeCloseTo(10 ** (-45 / 20), 4);
    expect(gainEvents[0][2]).toBeCloseTo(0.03, 5);
    // Loop end at t = 3s interpolates -15 dB.
    expect(gainEvents[1][0]).toBe('exponential');
    expect(gainEvents[1][1]).toBeCloseTo(10 ** (-15 / 20), 4);
    expect(gainEvents[1][2]).toBeCloseTo(2.03, 5);

    // Pan crosses 0 at t = 2s (audio time 1.03s), where both left and right are 1.
    const leftEvents = voxStrip.left.gain.events.filter(([kind]) => kind !== 'cancel');
    const rightEvents = voxStrip.right.gain.events.filter(([kind]) => kind !== 'cancel');
    expect(leftEvents).toEqual([
      ['set', 1, expect.closeTo(0.03, 5)],
      ['ramp', 1, expect.closeTo(1.03, 5)],
      ['ramp', 0.5, expect.closeTo(2.03, 5)],
    ]);
    expect(rightEvents).toEqual([
      ['set', 0.5, expect.closeTo(0.03, 5)],
      ['ramp', 1, expect.closeTo(1.03, 5)],
      ['ramp', 1, expect.closeTo(2.03, 5)],
    ]);

    // Mute flips from unmuted (gate=1) to muted (gate=0) at t = 2s (audio time 1.03s).
    const muteEvents = voxStrip.gate.gain.events.filter(([kind]) => kind !== 'cancel');
    expect(muteEvents).toEqual([
      ['set', 1, expect.closeTo(0.03, 5)],
      ['set', 0, expect.closeTo(1.03, 5)],
    ]);

    // Loop wrap schedules the next pass starting at passEnd = 2.03s with the exact loop-start value (-45 dB).
    context().currentTime = 1.8;
    const events = voxStrip.input.gain.events;
    const beforeWrap = events.length;
    timers[0].fn();
    expect(events.slice(beforeWrap)).toEqual([
      ['set', expect.closeTo(10 ** (-45 / 20), 4), expect.closeTo(2.03, 5)],
      ['exponential', expect.closeTo(10 ** (-15 / 20), 4), expect.closeTo(4.03, 5)],
    ]);

    // A mixer edit during lookahead retains the end ramp and the scheduled wrap.
    engine.setSession(session([{ ...automatedLane, pan: 0.25 }], { loopRange: { startSec: 1, endSec: 3 } }));
    expect(events.slice(-5)).toEqual([
      ['cancel', 1.8],
      ['set', expect.closeTo(10 ** (-18.45 / 20), 5), 1.8],
      ['exponential', expect.closeTo(10 ** (-15 / 20), 4), expect.closeTo(2.03, 5)],
      ['set', expect.closeTo(10 ** (-45 / 20), 4), expect.closeTo(2.03, 5)],
      ['exponential', expect.closeTo(10 ** (-15 / 20), 4), expect.closeTo(4.03, 5)],
    ]);

    // Disabling automation while playing immediately cancels and restores manual gainDb (-6 dB).
    engine.setSession(session([{
      ...automatedLane,
      gainDb: -6,
      automation: {
        ...automatedLane.automation,
        gainDb: { ...automatedLane.automation.gainDb, enabled: false },
      },
    }], { loopRange: { startSec: 1, endSec: 3 } }));
    expect(voxStrip.input.gain.value).toBeCloseTo(10 ** (-6 / 20), 4);
  });
});

it('routes post-gate lane, group and return taps through wet processors and disconnects removed sends', async () => {
  const reverb = strip('room', { effect: { kind: 'reverb', decaySec: 0.2, predelaySec: 0.01, dampHz: 6000, lowcutHz: 100 } });
  const delay = strip('echo', {
    effect: { kind: 'delay', timeSec: 0.25, beats: 0.5, feedback: 0.4, toneHz: 6000, pingPong: true },
    sends: { room: 0.6 },
  });
  const group = strip('group', { sends: { echo: 0.5 } });
  const track = lane('source', { clips: [clip()], groupId: 'group', gainDb: -6, sends: { room: 0.25 } });
  const settings = { groups: [group], returns: [reverb, delay] };
  const { engine, context } = setup([track], settings);
  engine.setBuffer('a.wav', { duration: 6 });
  await engine.start();
  const laneInput = context().sources.at(-1).links[0].target.links[0].target;
  const laneGate = readStrip(laneInput).gate;
  const laneTap = laneGate.links[0].target;
  const [groupInput, sourceSend] = laneTap.links.map(({ target }) => target);
  const reverbNode = sourceSend.links[0].target;
  expect([laneInput.gain.value, sourceSend.gain.value]).toEqual([expect.closeTo(0.501, 3), 0.25]);
  expect(reverbNode).toMatchObject({ type: 'convolver', normalize: false, buffer: { channels: 2 } });
  const groupTap = readStrip(groupInput).gate.links[0].target;
  const [, groupSend] = groupTap.links.map(({ target }) => target);
  expect(groupSend.gain.value).toBe(0.5);
  const tone = groupSend.links[0].target;
  const delayNode = tone.links[0].target;
  const [delayStrip, split] = delayNode.links.map(({ target }) => target);
  expect(delayNode.delayTime.value).toBe(0.25);
  expect(split.links.map(({ input }) => input)).toEqual([1, 0]);
  const delayTap = readStrip(delayStrip).gate.links[0].target;
  expect(delayTap.links[1].target.links[0].target).toBe(reverbNode);

  engine.setSession(session([{ ...track, muted: true }], settings));
  expect(laneGate.gain.value).toBe(0);
  engine.setSession(session([{ ...track, solo: true }], settings));
  expect(laneGate.gain.value).toBe(1);
  expect(readStrip(reverbNode.links[0].target).gate.gain.value).toBe(1);
  expect(delayTap.links[1].target.links[0].target).toBe(reverbNode);

  engine.setSession(session([{ ...track, sends: {} }], { groups: [group], returns: [{ ...delay, sends: {} }] }));
  expect(sourceSend.links).toEqual([]);
  expect(reverbNode.links).toEqual([]);
  expect(laneTap.links.map(({ target }) => target)).toEqual([groupInput]);
  await engine.dispose();
});

it('keeps stop authoritative while a delay is still measuring feedback timing', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const render = vi.fn(() => promise);
  function OfflineContext() {
    const { AudioContextCtor } = fakeAudio();
    const context = new AudioContextCtor({ sampleRate: 48000 });
    context.createBuffer = () => ({ getChannelData: () => new Float32Array(1) });
    context.startRendering = render;
    return context;
  }
  vi.stubGlobal('OfflineAudioContext', OfflineContext);
  try {
    const returns = [strip('echo', { effect: { kind: 'delay', timeSec: 0.25, feedback: 0.4, toneHz: 6000, pingPong: true } })];
    const { engine, context } = setup([lane('source', { clips: [clip()], sends: { echo: 1 } })], { returns });
    await decodeInto(engine, 'a.wav', 6);
    const start = engine.start();
    expect(render).toHaveBeenCalledOnce();
    engine.stop();
    resolve(null);
    await start;
    expect(engine.isPlaying()).toBe(false);
    expect(context().sources).toEqual([]);
    await engine.dispose();
  } finally {
    vi.unstubAllGlobals();
  }
});
