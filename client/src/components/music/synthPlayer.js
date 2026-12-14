/**
 * Page-side playback session for the PortOS Synth music language.
 *
 * Lazy-imported when the user picks the language. The engine
 * (`songSynthEngine.js`) runs in an AudioWorklet built from its own source
 * text. The stage resolves any local samples or generated vocals first. Saving a take renders the score offline in a worker instead of
 * recording the speakers, so a 60-second take is ready in a few seconds.
 *
 * `createSynthSession()` is the session the score stage drives.
 */

import engineSource from '../../../../server/lib/songSynth/songSynthEngine.js?raw';
import { renderSongSynth } from '../../../../server/lib/songSynth/songSynthEngine.js';
import { validateStudioScore } from '../../../../server/lib/songSynth/songSynthStudio.js';
import { songSynthPreview } from '../../../../server/lib/songSynth/songSynthScore.js';
import { moduleSourceAsScript } from './synthFrame';
import { acquireAudioSession, resumeAudioContext } from '../../lib/audioContext.js';

export const SYNTH_DEFAULT_INTENSITY = 1;
const RENDER_SAMPLE_RATE = 48000;
const STATUS_QUANTA = 8;

/**
 * Check a compile result from the sandbox frame. Returns `{ ok, score,
 * engineScore }` (`score` is the lane picture, `engineScore` what plays) or
 * `{ ok: false, error }`.
 */
export function validateSynthScore(result, source) {
  const checked = validateStudioScore(result?.score, source);
  if (!checked.ok) return checked;
  return { ok: true, score: songSynthPreview(checked.score), engineScore: checked.score, original: checked.original };
}

// The worklet module: the engine's own source plus a thin processor. A
// processor must be a class; that is the AudioWorklet contract.
const WORKLET_SOURCE = `${moduleSourceAsScript(engineSource)}
class PortosSongSynthProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = null;
    this.quanta = 0;
    this.ramp = Math.ceil(sampleRate * 0.012);
    this.level = this.ramp;
    this.hold = false;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'fade') {
        this.hold = true;
        this.request = msg.id;
        this.silence = Math.max(2048, Math.ceil(sampleRate * 0.05));
      } else if (msg.type === 'wake') {
        this.hold = false;
      } else if (msg.type === 'load') {
        if (this.engine) this.engine.setScore(msg.score);
        else this.engine = createSongSynthEngine(msg.score, sampleRate, { intensity: msg.intensity });
        this.engine.setLoop(...(msg.range || []));
        if (typeof msg.position === 'number') {
          this.hold = false;
          this.engine.seek(msg.position);
        }
        for (const [name, level] of msg.levels || []) this.engine.setTrackLevel(name, level);
      } else if (!this.engine) return;
      else if (msg.type === 'range') this.engine.setLoop(...(msg.range || []));
      else if (msg.type === 'seek') this.engine.seek(msg.seconds);
      else if (msg.type === 'intensity') this.engine.setIntensity(msg.value);
      else if (msg.type === 'remix') this.engine.setRemix(msg.name, msg.layer, msg.values);
      else if (msg.type === 'groupRemix') this.engine.setGroupRemix(msg.group, msg.values);
      else if (msg.type === 'level') this.engine.setTrackLevel(msg.name, msg.level);
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!this.engine || !out || out.length < 2) return true;
    // Fade on the sample clock, then drain silent buffers before the host
    // suspends output. Silence must not advance notes, delay lines or loops.
    const size = out[0].length;
    const count = this.hold ? Math.min(this.level, size) : size;
    if (count) this.engine.process(out[0], out[1], count);
    if (this.hold || this.level < this.ramp) {
      for (let i = 0; i < count; ++i) {
        this.level = Math.min(this.ramp, this.level + (this.hold ? -1 : 1));
        const scale = this.level / this.ramp;
        out[0][i] *= scale;
        out[1][i] *= scale;
      }
    }
    if (this.hold) {
      // AudioWorklet supplies zeroed output for the unrendered frames.
      this.silence -= size - count;
      if (this.request && this.silence <= 0) {
        this.port.postMessage({ quiet: this.request, position: this.engine.position() });
        this.request = 0;
      }
      return true;
    }
    this.quanta += 1;
    if (this.quanta >= ${STATUS_QUANTA}) {
      this.quanta = 0;
      const peaks = this.engine.trackPeaks.slice();
      this.engine.trackPeaks.fill(0);
      this.port.postMessage({ position: this.engine.position(), loops: this.engine.loops(), at: currentTime, peaks });
    }
    return true;
  }
}
registerProcessor('portos-song-synth', PortosSongSynthProcessor);
`;

let renderWorker = null;
let renderSerial = 0;
const renderJobs = new Map();

const getRenderWorker = () => {
  if (renderWorker || typeof Worker === 'undefined') return renderWorker;
  renderWorker = new Worker(new URL('./synthRenderWorker.js', import.meta.url), { type: 'module' });
  renderWorker.onmessage = (event) => {
    const { id, progress, wav, peaks, error } = event.data || {};
    const job = renderJobs.get(id);
    if (!job) return;
    if (typeof progress === 'number') { job.onProgress?.(progress); return; }
    renderJobs.delete(id);
    if (error) job.reject(new Error(error));
    else job.resolve(wav || peaks);
  };
  renderWorker.onerror = (event) => {
    for (const job of renderJobs.values()) job.reject(new Error(event?.message || 'The render worker failed'));
    renderJobs.clear();
    renderWorker = null;
  };
  return renderWorker;
};

const renderInWorker = (request, onProgress) => {
  const worker = getRenderWorker();
  if (!worker) return null;
  return new Promise((resolve, reject) => {
    renderSerial += 1;
    renderJobs.set(renderSerial, { resolve, reject, onProgress });
    worker.postMessage({ id: renderSerial, ...request });
  });
};

/** A WAV (ArrayBuffer) of `seconds` of the score, rendered offline. */
export async function renderSynthWav(engineScore, { seconds, intensity = SYNTH_DEFAULT_INTENSITY, levels = {}, onProgress } = {}) {
  // A take cut off mid-song fades over its last seconds; one that ends where the song ends only needs its edge smoothed.
  const loop = Number(engineScore?.seconds) || 0;
  const overrun = loop > 0 ? seconds % loop : 0;
  const endsWithSong = loop > 0 && Math.min(overrun, loop - overrun) < 0.05;
  const fadeOut = endsWithSong ? 0.03 : Math.min(3, seconds / 4);
  const request = { kind: 'wav', score: engineScore, seconds, sampleRate: RENDER_SAMPLE_RATE, intensity, levels, fadeOut };
  const fromWorker = renderInWorker(request, onProgress);
  if (fromWorker) return fromWorker;
  return renderSongSynth(engineScore, { ...request, output: 'wav', onProgress }).wav;
}

/** Per-track waveform peaks over one loop: a Float32Array of min/max pairs per track. */
export async function renderSynthPeaks(engineScore, buckets) {
  const request = { kind: 'peaks', score: engineScore, sampleRate: 22050, buckets };
  return renderInWorker(request) || renderSongSynth(engineScore, { sampleRate: 22050, output: 'peaks', peakBuckets: buckets }).peaks;
}

/**
 * Create a disposable playback session. Call `play()` from a user gesture.
 */
export function createSynthSession({
  AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext,
  WorkletNodeCtor = globalThis.AudioWorkletNode,
} = {}) {
  let context = null;
  let node = null;
  let analyserNode = null;
  let moduleReady = null;
  let playing = false;
  let paused = false;
  let loaded = null;
  let intensity = SYNTH_DEFAULT_INTENSITY;
  let heldAt = 0;
  let loopCount = 0;
  // The engine's last report: where it was, and the audio clock then.
  let reported = { position: 0, at: 0 };
  let trackPeaks = null;
  const levels = new Map();
  let range = null;
  let silent = new Set();
  let releaseOutput = null;
  // Web Audio's default iOS session can run the clock while the speaker is muted.
  const claimOutput = () => (releaseOutput ??= acquireAudioSession('playback'));
  const dropOutput = (claim = releaseOutput) => {
    if (claim !== releaseOutput) return;
    releaseOutput = null;
    claim?.();
  };
  const monitorLevels = () => [...levels, ...Array.from(silent, (name) => [name, 0])];

  let serial = 0;
  let fading = null;
  const cancelFade = () => {
    serial++;
    fading?.finish(null);
  };
  const quietPosition = (ctx) => {
    if (ctx.state !== 'running') return Promise.resolve(position());
    const id = ++serial;
    return new Promise((resolve) => {
      // An interrupted device can stop calling process before acknowledgement.
      const timeout = setTimeout(() => finish(position()), 400);
      function finish(at) {
        clearTimeout(timeout);
        const target = fading.seek;
        fading = null;
        resolve(target ?? at);
      }
      fading = { id, finish };
      node.port.postMessage({ type: 'fade', id });
    });
  };

  const ensureNode = async () => {
    if (!AudioContextCtor || !WorkletNodeCtor) throw new Error('This browser cannot run the PortOS Synth engine (no AudioWorklet).');
    if (!context || context.state === 'closed') {
      context = new AudioContextCtor({ latencyHint: 'interactive' });
      node = null;
      moduleReady = null;
    }
    const ctx = context;
    if (!moduleReady) {
      const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      moduleReady = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    }
    await moduleReady;
    if (context !== ctx) throw new Error('Playback was stopped before it started.');
    if (!node) {
      node = new WorkletNodeCtor(ctx, 'portos-song-synth', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      node.port.onmessage = (event) => {
        const msg = event.data || {};
        if (event.target && event.target !== node?.port) return;
        if (msg.quiet) {
          if (msg.quiet === fading?.id) fading.finish(msg.position);
          return;
        }
        if (typeof msg.position !== 'number') return;
        reported = { position: msg.position, at: msg.at };
        loopCount = msg.loops;
        trackPeaks = msg.peaks;
      };
      analyserNode = typeof ctx.createAnalyser === 'function' ? ctx.createAnalyser() : null;
      if (analyserNode) {
        analyserNode.fftSize = 2048;
        node.connect(analyserNode);
        analyserNode.connect(ctx.destination);
      } else node.connect(ctx.destination);
    }
    return { ctx, active: node };
  };

  const position = () => {
    if (!playing || !context || !loaded) return heldAt;
    const seconds = loaded.engineScore.seconds;
    const moved = reported.position + Math.max(0, context.currentTime - reported.at);
    return ((moved % seconds) + seconds) % seconds;
  };

  const send = (message) => node?.port.postMessage(message);

  const play = async (validated, from = heldAt) => {
    cancelFade();
    loaded = validated;
    const startAt = Number.isFinite(from) ? Math.max(0, from) : 0;
    const claim = claimOutput();
    try {
      const { ctx, active } = await ensureNode();
      active.port.postMessage({ type: 'load', score: validated.engineScore, position: startAt, intensity, range, levels: monitorLevels() });
      reported = { position: startAt, at: ctx.currentTime };
      heldAt = startAt;
      await resumeAudioContext(ctx);
      if (ctx !== context || claim !== releaseOutput) return;
      playing = true;
      paused = false;
    } catch (error) {
      dropOutput(claim);
      throw error;
    }
  };

  const update = async (validated) => {
    if (!node || !playing) return null;
    loaded = validated;
    send({ type: 'load', score: validated.engineScore, intensity, range, levels: monitorLevels() });
    return {};
  };

  // Take a new score without starting playback: the next Play, Resume or saved
  // take uses it, and a paused engine swaps to it in place.
  const load = (validated) => {
    loaded = validated;
    if (node) send({ type: 'load', score: validated.engineScore, intensity, range, levels: monitorLevels() });
  };

  const pause = async () => {
    if (!context || !playing || fading) return;
    const waiting = quietPosition(context);
    const request = serial;
    const at = await waiting;
    if (request !== serial || at === null || !context || !playing) return;
    heldAt = at;
    playing = false;
    paused = true;
    const suspended = context.suspend();
    dropOutput();
    await suspended;
  };

  const resume = async () => {
    cancelFade();
    send({ type: 'wake' });
    if (!context || playing) return;
    const ctx = context;
    const claim = claimOutput();
    reported = { position: heldAt, at: ctx.currentTime };
    try {
      await resumeAudioContext(ctx);
      if (ctx !== context || claim !== releaseOutput) return;
      playing = true;
      paused = false;
    } catch (error) {
      dropOutput(claim);
      throw error;
    }
  };

  const seek = async (seconds) => {
    const next = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    heldAt = next;
    if (context) reported = { position: next, at: context.currentTime };
    if (fading) fading.seek = next;
    send({ type: 'seek', seconds: next });
  };

  const stop = () => {
    cancelFade();
    heldAt = position();
    playing = false;
    paused = false;
    node = null;
    analyserNode = null;
    moduleReady = null;
    trackPeaks = null;
    dropOutput();
    if (context) {
      const ctx = context;
      context = null;
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    }
  };

  const record = async (seconds, onProgress) => {
    if (!loaded) throw new Error('Play the song before saving a take.');
    const secs = Number(seconds);
    if (!Number.isFinite(secs) || secs <= 0) throw new Error('Choose a take length before saving.');
    return renderSynthWav(loaded.engineScore, { seconds: secs, intensity, levels: Object.fromEntries(levels), onProgress });
  };

  return {
    play,
    update,
    load,
    pause,
    resume,
    seek,
    stop,
    isPlaying: () => playing,
    isPaused: () => paused,
    position,
    loops: () => loopCount,
    setIntensity: (value) => {
      intensity = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : SYNTH_DEFAULT_INTENSITY;
      send({ type: 'intensity', value: intensity });
    },
    intensity: () => intensity,
    setLoop: (next) => {
      range = next;
      send({ type: 'range', range });
    },
    // Mute/solo are monitor controls. Offline takes use the actual faders.
    setSilent: (names) => {
      const previous = silent;
      silent = new Set(names);
      for (const name of new Set([...previous, ...silent])) {
        send({ type: 'level', name, level: silent.has(name) ? 0 : levels.get(name) });
      }
    },
    setRemix: (name, layer, values) => send({ type: 'remix', name, layer, values }),
    setGroupRemix: (group, values) => send({ type: 'groupRemix', group, values }),
    setTrackLevel: (name, level) => {
      if (typeof name !== 'string' || !name) return;
      if (typeof level === 'number' && Number.isFinite(level)) levels.set(name, level);
      else levels.delete(name);
      if (!silent.has(name)) send({ type: 'level', name, level: levels.get(name) });
    },
    analyser: () => analyserNode,
    trackPeaks: () => trackPeaks,
    mix: () => ({ intensity, levels: Object.fromEntries(levels) }),
    stem: (selection) => {
      const names = Array.isArray(selection) ? selection : [selection];
      const score = loaded?.engineScore;
      if (!score || !names.length || !names.every((name) => score.tracks.some((track) => track.name === name))) {
        throw new Error('Select a lane to export.');
      }
      // Keep silent tracks running for sidechain triggers and cut groups.
      return renderSynthWav(score, {
        seconds: score.seconds, intensity: 1,
        levels: Object.fromEntries(score.tracks.map((track) => [track.name, names.includes(track.name) ? 1 : 0])),
      });
    },
    record,
  };
}
