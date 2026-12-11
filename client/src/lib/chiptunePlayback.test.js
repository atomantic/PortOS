// @vitest-environment node

// Schedule + audio-session tests for the chiptune preview (#2911). Most of this
// file exercises the Web-Audio-free exports (buildChiptuneSchedule /
// parseChiptunePitch). The last block drives the real player over the shared Web Audio
// fake, purely to pin the iOS audio-session claim (#4131).
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  buildChiptuneSchedule, parseChiptunePitch, createChiptunePlayer,
  channelIntensityGain, scoreHasIntensityLayers, CHIPTUNE_INTENSITY_FADE,
} from './chiptunePlayback.js';
import { acquireAudioSession } from './audioContext.js';
import { createFakeAudio } from '../test/fakeAudioContext.js';

const score = () => ({
  version: 1,
  bpm: 120,
  stepsPerBeat: 4,
  beatsPerBar: 4,
  channels: [
    { id: 'pulse1', wave: 'square', duty: 0.25, gain: 0.5 },
    { id: 'noise', wave: 'noise', gain: 0.3 },
  ],
  patterns: {
    A: {
      bars: 1,
      notes: {
        pulse1: [{ step: 0, pitch: 'C5', len: 4, vel: 0.9 }],
        noise: [{ step: 8, pitch: 'snare', len: 1 }],
      },
    },
  },
  order: ['A', 'A'],
});

describe('parseChiptunePitch', () => {
  it('parses scientific pitch strings to MIDI', () => {
    expect(parseChiptunePitch('C4')).toBe(60);
    expect(parseChiptunePitch('A4')).toBe(69);
    expect(parseChiptunePitch('F#3')).toBe(54);
    expect(parseChiptunePitch('Bb2')).toBe(46);
    expect(parseChiptunePitch('snare')).toBeNull();
    expect(parseChiptunePitch('')).toBeNull();
  });
});

describe('buildChiptuneSchedule', () => {
  it('schedules ordered patterns: step-exact timing, back-to-back order', () => {
    const { events, stepSec, totalSec } = buildChiptuneSchedule(score());
    expect(stepSec).toBeCloseTo(0.125);
    expect(totalSec).toBeCloseTo(4); // 2 × 16 steps × 0.125s
    const tones = events.filter((e) => e.freq);
    expect(tones.map((e) => e.startSec)).toEqual([0, 2]);
    expect(tones[0].durSec).toBeCloseTo(0.5);
    expect(tones[0].duty).toBe(0.25);
    const drums = events.filter((e) => e.noise);
    expect(drums.map((e) => e.noise)).toEqual(['snare', 'snare']);
    expect(drums[0].startSec).toBeCloseTo(1);
  });

  it('drops out-of-pattern notes, clamps overhang, skips unresolvable pitches', () => {
    const s = score();
    s.patterns.A.notes.pulse1 = [
      { step: 20, pitch: 'C5', len: 2 },   // past the 16-step pattern → dropped
      { step: 14, pitch: 'D5', len: 8 },   // overhang → clamped to 2 steps
      { step: 2, pitch: 'xyz', len: 2 },   // unparseable → dropped
    ];
    s.patterns.A.notes.noise = [{ step: 0, pitch: 'C2', len: 1 }]; // not a preset → dropped
    const { events } = buildChiptuneSchedule(s);
    expect(events.filter((e) => e.noise)).toHaveLength(0);
    const tones = events.filter((e) => e.freq);
    expect(tones).toHaveLength(2); // the clamped D5, once per order entry
    expect(tones[0].durSec).toBeCloseTo(0.25);
  });

  it('degrades to an empty schedule on a missing/garbage score', () => {
    expect(buildChiptuneSchedule(null).events).toEqual([]);
    expect(buildChiptuneSchedule({}).events).toEqual([]);
    expect(buildChiptuneSchedule({ channels: [], order: [] }).totalSec).toBe(0);
  });

  it('skips missing patterns and malformed note lists in a partial score', () => {
    const s = score();
    s.order.splice(1, 0, 'missing');
    s.patterns.A.notes.noise = {};
    const { events, totalSec } = buildChiptuneSchedule(s);
    expect(events.map((event) => event.startSec)).toEqual([0, 2]);
    expect(totalSec).toBe(4);
  });

  it('carries channelId and enterAt on events and channel list', () => {
    const s = score();
    s.channels[0].enterAt = 0.75;
    s.channels[1].enterAt = 0.4;
    const { events, channels } = buildChiptuneSchedule(s);
    expect(channels).toEqual([
      { id: 'pulse1', enterAt: 0.75 },
      { id: 'noise', enterAt: 0.4 },
    ]);
    expect(events.filter((e) => e.channelId === 'pulse1').every((e) => e.enterAt === 0.75)).toBe(true);
    expect(events.filter((e) => e.channelId === 'noise').every((e) => e.enterAt === 0.4)).toBe(true);
  });
});

describe('channelIntensityGain & scoreHasIntensityLayers', () => {
  it('keeps enterAt 0 or missing at gain 1 regardless of intensity', () => {
    expect(channelIntensityGain(0, 0)).toBe(1);
    expect(channelIntensityGain(undefined, 0)).toBe(1);
    expect(channelIntensityGain(0, 0.5)).toBe(1);
    expect(channelIntensityGain(0, 1)).toBe(1);
  });

  it('ramps linearly from enterAt to enterAt + 0.15', () => {
    expect(CHIPTUNE_INTENSITY_FADE).toBe(0.15);
    expect(channelIntensityGain(0.4, 0)).toBe(0);
    expect(channelIntensityGain(0.4, 0.4)).toBe(0);
    expect(channelIntensityGain(0.4, 0.475)).toBeCloseTo(0.5);
    expect(channelIntensityGain(0.4, 0.55)).toBe(1);
    expect(channelIntensityGain(0.4, 1)).toBe(1);

    expect(channelIntensityGain(0.75, 0.75)).toBe(0);
    expect(channelIntensityGain(0.75, 0.825)).toBeCloseTo(0.5);
    expect(channelIntensityGain(0.75, 0.9)).toBe(1);

    // Near 1.0 where enterAt + 0.15 > 1, stays linear and bounded in [0, 1].
    expect(channelIntensityGain(0.95, 1)).toBeCloseTo(0.05 / 0.15);
    expect(channelIntensityGain(1, 1)).toBe(0);
  });

  it('detects whether a score has any channel with enterAt > 0', () => {
    expect(scoreHasIntensityLayers(score())).toBe(false);
    const layered = score();
    layered.channels[1].enterAt = 0.4;
    expect(scoreHasIntensityLayers(layered)).toBe(true);
  });
});

// Shared across both player suites: `lib/audioContext.js` memoizes the
// AudioContext instance on first use, so one fake instance serves the file.
const { FakeAudioContext, audio } = createFakeAudio();

// The preview is pure synth with no media element, so on iOS the document's
// default `auto` session behaves as *ambient* — the hardware ring/silent switch
// silences it while the panel's playhead keeps scrolling, with nothing on screen
// to explain the silence. The player opts into `playback` through the shared
// transport; these pin that it claims while sounding and hands it back.
describe('createChiptunePlayer on iOS Safari', () => {
  beforeEach(() => {
    audio.reset();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('navigator', { audioSession: { type: 'auto' } });
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const player = () => createChiptunePlayer(() => score());

  it('holds the playback session while looping so the silent switch cannot mute it', async () => {
    const p = player();
    await p.play();
    expect(p.isPlaying()).toBe(true);
    expect(globalThis.navigator.audioSession.type).toBe('playback');
    p.stop();
  });

  it('hands the session back on stop', async () => {
    const p = player();
    await p.play();
    p.stop();
    expect(globalThis.navigator.audioSession.type).toBe('auto');
  });

  // The VoiceWidget is mounted on every page (Layout.jsx), so push-to-talk can
  // open the mic mid-preview. `playback` REFUSES capture, so the arbiter has to
  // promote — otherwise fixing the silence here would kill the mic instead.
  it('yields to a mic opened mid-preview, then takes playback back', async () => {
    const p = player();
    await p.play();
    const releaseMic = acquireAudioSession('play-and-record');
    expect(globalThis.navigator.audioSession.type).toBe('play-and-record');
    releaseMic();
    expect(globalThis.navigator.audioSession.type).toBe('playback');
    p.stop();
    expect(globalThis.navigator.audioSession.type).toBe('auto');
  });

  // An empty/garbage score aborts in prepare() and never sounds a note, so it
  // must not leave the document pinned output-only either.
  it('does not keep the session when there is nothing to play', async () => {
    const p = createChiptunePlayer(() => null);
    await p.play();
    expect(p.isPlaying()).toBe(false);
    expect(globalThis.navigator.audioSession.type).toBe('auto');
  });
});

describe('createChiptunePlayer intensity buses', () => {
  beforeEach(() => {
    audio.reset();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const layeredScore = () => ({
    version: 1,
    bpm: 120,
    stepsPerBeat: 4,
    beatsPerBar: 4,
    channels: [
      { id: 'triangle', wave: 'triangle', gain: 0.6 },
      { id: 'noise', wave: 'noise', gain: 0.35, enterAt: 0.4 },
      { id: 'pulse1', wave: 'square', duty: 0.5, gain: 0.5, enterAt: 0.75 },
    ],
    patterns: {
      A: {
        bars: 1,
        notes: {
          triangle: [{ step: 0, pitch: 'C3', len: 16 }],
          noise: [{ step: 0, pitch: 'kick', len: 2 }],
          pulse1: [{ step: 0, pitch: 'C5', len: 4 }],
        },
      },
    },
    order: ['A'],
  });

  it('routes each channel to its own bus, starts at getIntensity(), and fades mid-loop without restarting', async () => {
    let intensity = 0;
    const p = createChiptunePlayer(layeredScore, { getIntensity: () => intensity });
    await p.play();

    // Gains created in prepare(): [master, triangleBus, noiseBus, pulse1Bus], followed by voice gains.
    const [master, triangleBus, noiseBus, pulse1Bus] = audio.gains;
    expect(triangleBus.connections).toContain(master);
    expect(noiseBus.connections).toContain(master);
    expect(pulse1Bus.connections).toContain(master);

    // At intensity 0: bed (triangle) is audible (1); noise (0.4) and pulse1 (0.75) start muted (0).
    expect(triangleBus.gain.values[0]).toBe(1);
    expect(noiseBus.gain.values[0]).toBe(0);
    expect(pulse1Bus.gain.values[0]).toBe(0);

    // Notes on ALL channels are still scheduled onto their buses so they stay in phase.
    const voiceGains = audio.gains.slice(4);
    expect(voiceGains.some((g) => g.connections.includes(triangleBus))).toBe(true);
    expect(voiceGains.some((g) => g.connections.includes(noiseBus))).toBe(true);
    expect(voiceGains.some((g) => g.connections.includes(pulse1Bus))).toBe(true);

    // Advance mid-loop and raise intensity via setIntensity — buses glide without restarting position.
    audio.now = 0.5;
    const posBefore = p.position();
    intensity = 0.55;
    p.setIntensity(0.55);
    expect(triangleBus.gain.values.at(-1)).toBe(1);
    expect(noiseBus.gain.values.at(-1)).toBe(1);
    expect(pulse1Bus.gain.values.at(-1)).toBe(0);
    expect(p.position()).toBe(posBefore);

    // Raise to 1 via getIntensity() alone — picked up on the next lookahead tick.
    intensity = 1;
    audio.now = 0.6;
    vi.advanceTimersByTime(50);
    expect(triangleBus.gain.values.at(-1)).toBe(1);
    expect(noiseBus.gain.values.at(-1)).toBe(1);
    expect(pulse1Bus.gain.values.at(-1)).toBe(1);

    p.stop();
  });
});
