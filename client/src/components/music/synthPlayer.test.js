import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import engineSource from '../../../../server/lib/songSynth/songSynthEngine.js?raw';
import { compileSongSynth } from '../../../../server/lib/songSynth/songSynthLanguage.js';
import { moduleSourceAsScript } from './synthFrame';
import { acquireAudioSession } from '../../lib/audioContext.js';
import { createSynthSession, renderSynthPeaks, validateSynthScore } from './synthPlayer';

const SOURCE = 'const kick = sound("kick*4").gain(0.9);\nconst lead = note("c4 e4");\nexport default song({ bpm: 120, bars: 1 }, { kick, 0.5: { lead } });';
const compiled = () => ({ score: JSON.parse(JSON.stringify(compileSongSynth(SOURCE))) });

const fakeAudio = () => {
  const ports = [];
  const context = {
    state: 'suspended',
    currentTime: 0,
    destination: {},
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createAnalyser: () => ({ connect: vi.fn(), fftSize: 0 }),
    resume: vi.fn(async () => { context.state = 'running'; }),
    suspend: vi.fn(async () => { context.state = 'suspended'; }),
    close: vi.fn(async () => { context.state = 'closed'; }),
  };
  const AudioContextCtor = vi.fn(function AudioContextStub() { return context; });
  const WorkletNodeCtor = vi.fn(function WorkletNodeStub() {
    const port = { postMessage: vi.fn(), onmessage: null };
    ports.push(port);
    return { port, connect: vi.fn() };
  });
  return { context, ports, AudioContextCtor, WorkletNodeCtor };
};

describe('validateSynthScore', () => {
  it('returns the lane picture and the engine score for a compiled song', () => {
    const validated = validateSynthScore(compiled());
    expect(validated.ok).toBe(true);
    expect(validated.score).toMatchObject({ bpm: 120, bars: 1, seconds: 2, tracks: [{ name: 'kick' }, { name: 'lead', intensity: 0.5 }] });
    expect(validated.engineScore.tracks[0].layers[0].notes).toHaveLength(4);
  });

  it('refuses a result that is not a synth score', () => {
    expect(validateSynthScore({ score: { format: 'other' } })).toMatchObject({ ok: false });
    expect(validateSynthScore(null)).toMatchObject({ ok: false });
  });
});

describe('createSynthSession', () => {
  it('loads the score into the worklet, follows its clock, and pauses with the context', async () => {
    const audio = fakeAudio();
    const session = createSynthSession(audio);
    const validated = validateSynthScore(compiled());
    session.setTrackLevel('kick', 0.5);
    await session.play(validated, 0.5);
    expect(audio.context.audioWorklet.addModule).toHaveBeenCalledTimes(1);
    const [port] = audio.ports;
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'load', position: 0.5, intensity: 1, levels: [['kick', 0.5]], score: validated.engineScore,
    }));
    expect(session.isPlaying()).toBe(true);

    port.onmessage({ data: { position: 1, loops: 2, at: 10, peaks: new Float32Array([0.4, 0]) } });
    audio.context.currentTime = 10.25;
    expect(session.position()).toBeCloseTo(1.25);
    expect(session.loops()).toBe(2);
    expect(session.trackPeaks()[0]).toBeCloseTo(0.4);

    session.setIntensity(0.3);
    await session.seek(0.75);
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'intensity', value: 0.3 });
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'seek', seconds: 0.75 });

    await session.pause();
    expect(audio.context.suspend).toHaveBeenCalled();
    expect(session.isPaused()).toBe(true);
    expect(session.position()).toBeCloseTo(0.75);
    await session.resume();
    expect(session.isPlaying()).toBe(true);

    session.stop();
    expect(audio.context.close).toHaveBeenCalled();
    expect(session.isPlaying()).toBe(false);
  });

  it('exports a complete three-minute stem', async () => {
    const session = createSynthSession(fakeAudio());
    const data = compiled();
    data.score.bars = 90;
    session.load(validateSynthScore(data));
    const stem = await session.stem('lead');
    expect(stem.byteLength).toBe(44 + 48000 * 180 * 4);
  });

  it('exports an isolated full-length lane without any sound from the other first attack', async () => {
    const session = createSynthSession(fakeAudio());
    const data = compiled();
    data.score.tracks[1].layers[0].notes = [];
    session.load(validateSynthScore(data));
    session.setIntensity(0.25);
    session.setTrackLevel('kick', 0.3);
    const silent = await session.stem('lead');
    expect(silent.byteLength).toBe(44 + 48000 * 2 * 4);
    expect(new Int16Array(silent, 44).every((sample) => sample === 0)).toBe(true);
    expect(new Int16Array(await session.stem('kick'), 44).some((sample) => sample !== 0)).toBe(true);
    expect(session.mix()).toEqual({ intensity: 0.25, levels: { kick: 0.3 } });
  });

  it('keeps monitor isolation out of takes and restores the current fader', async () => {
    const audio = fakeAudio();
    const session = createSynthSession(audio);
    await session.play(validateSynthScore(compiled()));
    session.setTrackLevel('kick', 0.4);
    const before = await session.record(0.1);
    session.setSilent(['kick']);
    expect(audio.ports[0].postMessage).toHaveBeenLastCalledWith({ type: 'level', name: 'kick', level: 0 });
    expect(new Uint8Array(await session.record(0.1))).toEqual(new Uint8Array(before));
    session.setSilent([]);
    expect(audio.ports[0].postMessage).toHaveBeenLastCalledWith({ type: 'level', name: 'kick', level: 0.4 });
    session.stop();
  });

  it('saves a take by rendering offline, without touching playback', async () => {
    const session = createSynthSession(fakeAudio());
    await expect(session.record(1)).rejects.toThrow(/Play the song/);
    await session.play(validateSynthScore(compiled()));
    const wav = await session.record(0.5);
    expect(wav).toBeInstanceOf(ArrayBuffer);
    expect(wav.byteLength).toBe(44 + 24000 * 4);
    expect(session.isPlaying()).toBe(true);
    session.stop();
  });

  it('explains a browser without AudioWorklet', async () => {
    const session = createSynthSession({ AudioContextCtor: undefined, WorkletNodeCtor: undefined });
    await expect(session.play(validateSynthScore(compiled()))).rejects.toThrow(/AudioWorklet/);
  });
});

describe('Synth output on iOS Safari', () => {
  beforeEach(() => { vi.stubGlobal('navigator', { audioSession: { type: 'auto' } }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('claims media playback before opening the audio graph, releases on pause, and resumes after interruption', async () => {
    const audio = fakeAudio();
    const session = createSynthSession(audio);
    audio.context.audioWorklet.addModule.mockImplementation(async () => {
      expect(navigator.audioSession.type).toBe('playback');
    });
    session.load(validateSynthScore(compiled()));
    expect(navigator.audioSession.type).toBe('auto');
    await session.play(validateSynthScore(compiled()));
    expect(navigator.audioSession.type).toBe('playback');
    await session.pause();
    expect(navigator.audioSession.type).toBe('auto');
    audio.context.state = 'interrupted';
    await session.resume();
    expect(audio.context.state).toBe('running');
    expect(navigator.audioSession.type).toBe('playback');
    session.stop();
    expect(navigator.audioSession.type).toBe('auto');
  });

  it('leaves a Voice capture in charge and reacquires output when the capture ends', async () => {
    const session = createSynthSession(fakeAudio());
    const releaseCapture = acquireAudioSession('play-and-record');
    await session.play(validateSynthScore(compiled()));
    expect(navigator.audioSession.type).toBe('play-and-record');
    releaseCapture();
    expect(navigator.audioSession.type).toBe('playback');
    session.stop();
    expect(navigator.audioSession.type).toBe('auto');
  });

  it('releases its playback claim if opening the worklet fails', async () => {
    const audio = fakeAudio();
    audio.context.audioWorklet.addModule.mockRejectedValueOnce(new Error('Worklet unavailable'));
    const session = createSynthSession(audio);
    await expect(session.play(validateSynthScore(compiled()))).rejects.toThrow('Worklet unavailable');
    expect(navigator.audioSession.type).toBe('auto');
    expect(session.isPlaying()).toBe(false);
    session.stop();
  });

  it('does not reacquire output if stopped while the worklet is opening', async () => {
    const audio = fakeAudio();
    const module = Promise.withResolvers();
    audio.context.audioWorklet.addModule.mockReturnValueOnce(module.promise);
    const session = createSynthSession(audio);
    const starting = session.play(validateSynthScore(compiled()));
    expect(navigator.audioSession.type).toBe('playback');
    session.stop();
    module.resolve();
    await expect(starting).rejects.toThrow(/stopped/);
    expect(navigator.audioSession.type).toBe('auto');
    expect(session.isPlaying()).toBe(false);
  });
});

describe('synth worklet and lane peaks', () => {
  it('the engine source runs as a classic script, as the worklet loads it', () => {
    const script = moduleSourceAsScript(engineSource);
    expect(script).not.toMatch(/^\s*(?:export|import)\s/m);
    const createEngine = new Function(`${script}\nreturn createSongSynthEngine;`)();
    const engine = createEngine(validateSynthScore(compiled()).engineScore, 22050);
    const left = new Float32Array(2048);
    engine.process(left, new Float32Array(2048), 2048);
    expect(Math.max(...left)).toBeGreaterThan(0.05);
  });

  it('pictures one waveform lane per track', async () => {
    const peaks = await renderSynthPeaks(validateSynthScore(compiled()).engineScore, 24);
    expect(peaks).toHaveLength(2);
    expect(peaks[0]).toHaveLength(48);
  });
});

it('exports a group with both members even when the monitor is muted', async () => {
  const session = createSynthSession(fakeAudio());
  session.load(validateSynthScore(compiled()));
  session.setSilent(['kick', 'lead']);
  const stem = Buffer.from(await session.stem(['kick', 'lead']));
  for (const name of ['kick', 'lead']) expect(stem.equals(Buffer.from(await session.stem(name)))).toBe(false);
  expect(() => session.stem(['lead', 'missing'])).toThrow(/Select a lane/);
});

describe('Synth pause handoff', () => {
  it('fades both channels to zero, drains silence with the score frozen, and ramps back up', async () => {
    const audio = fakeAudio();
    const session = createSynthSession(audio);
    let moduleText;
    const blob = vi.spyOn(globalThis, 'Blob').mockImplementation(function capture(parts) {
      moduleText = parts.join('');
      return {};
    });
    const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    try {
      await session.play(validateSynthScore(compiled()));
    } finally {
      blob.mockRestore();
      url.mockRestore();
    }
    const [host] = audio.ports;
    const processorPort = { postMessage: (data) => host.onmessage({ data }) };
    let processor;
    const install = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', 'currentTime', moduleText);
    install(function Worklet() { this.port = processorPort; }, (_, Processor) => { processor = new Processor(); }, 48000, 0);
    host.postMessage.mockImplementation((data) => processorPort.onmessage({ data }));
    let frames = 0;
    processor.engine = {
      process(left, right, n) {
        left.fill(1, 0, n);
        right.fill(-1, 0, n);
        frames += n;
      },
      position: () => frames / 48000,
    };
    const block = () => {
      const stereo = [new Float32Array(128), new Float32Array(128)];
      processor.process([], [stereo]);
      return stereo;
    };
    const pending = session.pause();
    const fade = Array.from({ length: 5 }, block);
    const [left, right] = [0, 1].map((ch) => fade.flatMap((pair) => [...pair[ch]]));
    expect(left[0]).toBeGreaterThan(0.99);
    expect(left.at(-1)).toBe(0);
    expect(left.every((v, i) => v === -right[i] && (i === 0 || Math.abs(left[i - 1] - v) < 0.002))).toBe(true);
    for (let i = 0; i < 18; ++i) expect(block().every((ch) => ch.every((v) => v === 0))).toBe(true);
    await Promise.resolve();
    expect(audio.context.suspend).not.toHaveBeenCalled();
    block();
    await pending;
    expect(frames).toBe(576);
    expect(session.position()).toBeCloseTo(0.012);
    expect(audio.context.suspend).toHaveBeenCalledTimes(1);
    await session.resume();
    const [rise] = block();
    expect(rise[0]).toBeGreaterThan(0);
    expect(rise[0]).toBeLessThan(0.002);
    expect(rise[127]).toBeGreaterThan(0.2);
    session.stop();
  });

  it('ignores superseded fade reports across a rapid resume, seek and stop', async () => {
    const audio = fakeAudio();
    const session = createSynthSession(audio);
    await session.play(validateSynthScore(compiled()));
    const [host] = audio.ports;
    const first = session.pause();
    const { id } = host.postMessage.mock.lastCall[0];
    await session.resume();
    await first;
    const second = session.pause();
    const current = host.postMessage.mock.lastCall[0].id;
    host.onmessage({ data: { quiet: id, position: 0.01 } });
    await session.seek(1);
    expect(audio.context.suspend).not.toHaveBeenCalled();
    host.onmessage({ data: { quiet: current, position: 0.02 } });
    await second;
    expect(session.position()).toBe(1);
    await session.resume();
    const last = session.pause();
    session.stop();
    await last;
    expect(audio.context.suspend).toHaveBeenCalledTimes(1);
    expect(session.isPaused()).toBe(false);
  });
});
