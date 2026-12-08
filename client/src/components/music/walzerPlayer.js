/**
 * Parent-page Walzer audio playback session (#22108).
 *
 * Lazy-imported by `CodePanel` only when the user selects Walzer, keeping
 * `walzerjs` out of the initial client bundle. Owns the page `AudioContext`
 * and `walzerjs` `Player`, pointed strictly at the local Vite-served WASM
 * engine (`/walzer/`) and PortOS's local permissive sample cache
 * (`/api/music/walzer/audio/`). Never fetches samples from GitHub.
 */

import { Player } from 'walzerjs';
export { validateWalzerScore } from './walzerScore';

export const WALZER_ENGINE_BASE = '/walzer/';
export const WALZER_LOCAL_AUDIO_BASE = '/api/music/walzer/audio/';

const createLocalOnlyFetcher = (fetchImpl = globalThis.fetch.bind(globalThis)) => (url, init = {}) => {
  const resolved = new URL(String(url), window.location.href);
  if (resolved.origin !== window.location.origin || !resolved.pathname.startsWith(WALZER_LOCAL_AUDIO_BASE)) {
    return Promise.reject(new Error(`Blocked external Walzer sample request: ${resolved.origin}${resolved.pathname}`));
  }
  return fetchImpl(resolved.href, {
    ...init,
    credentials: 'same-origin',
  });
};

/**
 * Create a disposable playback session for validated Walzer scores.
 * Call `play()` from a user gesture (click or key).
 */
const clampIntensity = (value) => (
  Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0.7
);

/** 16-bit stereo PCM WAV from captured player output. */
const encodeStereoWav = (leftChunks, rightChunks, frames, sampleRate) => {
  const buffer = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(buffer);
  const text = (offset, value) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * 4, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * 4, true);
  let offset = 44;
  for (let chunk = 0; chunk < leftChunks.length; chunk += 1) {
    const left = leftChunks[chunk];
    const right = rightChunks[chunk];
    for (let i = 0; i < left.length; i += 1) {
      const l = Math.max(-1, Math.min(1, left[i]));
      const r = Math.max(-1, Math.min(1, right[i]));
      view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
      view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
      offset += 4;
    }
  }
  return buffer;
};

const missingSamplesError = (active) => (
  Array.isArray(active?.missing) && active.missing.length > 0
    ? new Error(`Missing Walzer samples in local cache: ${active.missing.join(', ')}. Run Walzer setup and try again.`)
    : null
);

export function createWalzerSession({
  base = WALZER_ENGINE_BASE,
  audio = WALZER_LOCAL_AUDIO_BASE,
  AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext,
  PlayerCtor = Player,
  fetchImpl,
} = {}) {
  let context = null;
  let player = null;
  let playing = false;
  let paused = false;
  // Survives dispose so the next play resumes where the transport left it,
  // and so a fader move is not lost when the engine reloads the score.
  let heldAt = 0;
  let heldLoops = 0;
  let seekedAt = null;
  let intensity = 0.7;
  let loaded = null;
  let outputNode = null;
  let capture = null;
  const levels = new Map();

  const ensurePlayer = () => {
    if (!context || context.state === 'closed') {
      context = new AudioContextCtor({ latencyHint: 'interactive' });
      outputNode = null;
      capture = null;
      // Tap the player output when the context can host one. Tests and older
      // stubs without these nodes still play; recording then explains itself.
      if (context.destination && typeof context.createGain === 'function' && typeof context.createScriptProcessor === 'function') {
        const output = context.createGain();
        output.connect(context.destination);
        const processor = context.createScriptProcessor(4096, 2, 2);
        const mute = context.createGain();
        mute.gain.value = 0;
        output.connect(processor);
        processor.connect(mute);
        mute.connect(context.destination);
        processor.onaudioprocess = (event) => {
          if (!capture || !event.inputBuffer) return;
          const input = event.inputBuffer;
          const n = Math.min(input.length, capture.limit - capture.frames);
          if (n <= 0) return;
          const left = input.getChannelData(0);
          const right = input.numberOfChannels > 1 ? input.getChannelData(1) : left;
          capture.left.push(left.slice(0, n));
          capture.right.push(right.slice(0, n));
          capture.frames += n;
        };
        outputNode = output;
      }
    }
    if (!player) {
      player = new PlayerCtor({
        base,
        audio,
        cache: false,
        context,
        ...(outputNode ? { output: outputNode } : {}),
      });
      // `walzerjs` defaults to `credentials: "omit"` for public CDNs; enforce
      // same-origin-only fetching with session cookies for PortOS's local cache.
      if (player.loader && typeof player.loader === 'object') {
        player.loader.fetcher = createLocalOnlyFetcher(fetchImpl);
      }
    }
    return { context, player };
  };

  const applyMix = () => {
    if (!player) return;
    if (typeof player.setIntensity === 'function') player.setIntensity(intensity);
    if (typeof player.setTrackLevel !== 'function') return;
    for (const [name, level] of levels) player.setTrackLevel(name, level);
  };

  const stop = () => {
    if (player) {
      try {
        heldAt = seekedAt ?? player.position();
        heldLoops = player.loops();
      } catch {
        // Position is already gone with the engine.
      }
    }
    playing = false;
    paused = false;
    seekedAt = null;
    if (player) {
      try {
        player.dispose();
      } catch {
        // Already disposed.
      }
      player = null;
    }
    if (context) {
      const ctx = context;
      context = null;
      if (ctx.state !== 'closed') {
        ctx.close().catch(() => {});
      }
    }
  };

  const play = async (validated, from = heldAt) => {
    loaded = validated;
    const startAt = Number.isFinite(from) ? Math.max(0, from) : 0;
    heldAt = startAt;
    const { context: ctx, player: active } = ensurePlayer();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    await active.load(validated);
    if (player !== active) return;
    applyMix();
    await active.play(startAt);
    if (player !== active) return;
    const missing = missingSamplesError(active);
    if (missing) throw missing;
    playing = true;
    paused = false;
  };

  const update = async (validated) => {
    if (!player || !playing) return null;
    loaded = validated;
    const active = player;
    const result = await active.update(validated);
    if (player !== active) return null;
    applyMix();
    const missing = missingSamplesError(active);
    if (missing) throw missing;
    return result;
  };

  const pause = async () => {
    if (!player || !playing) return;
    heldAt = seekedAt ?? player.position();
    heldLoops = player.loops();
    playing = false;
    paused = true;
    await player.pause();
  };

  const resume = async () => {
    if (!player || playing) return;
    await player.resume();
    if (!player) return;
    playing = true;
    paused = false;
  };

  const seek = async (seconds) => {
    const next = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    heldAt = next;
    seekedAt = next;
    try {
      if (player) await player.seek(next);
    } finally {
      seekedAt = null;
    }
  };

  // Record `seconds` of the accepted score from the parent player's output.
  // The compile iframe stays silent; this tap is the only capture.
  const record = async (seconds, onProgress) => {
    if (!loaded) throw new Error('Play the song before saving a take.');
    const secs = Number(seconds);
    if (!Number.isFinite(secs) || secs <= 0) throw new Error('Choose a take length before saving.');
    const { context: ctx, player: active } = ensurePlayer();
    if (!outputNode) throw new Error('This browser cannot record the Walzer player output.');
    if (ctx.state === 'suspended') await ctx.resume();
    const sampleRate = ctx.sampleRate || 48000;
    const limit = Math.max(1, Math.round(secs * sampleRate));
    if (!playing && !paused) {
      await active.load(loaded);
      if (player !== active) throw new Error('Playback was stopped before the take started.');
      applyMix();
    }
    capture = { left: [], right: [], frames: 0, limit };
    try {
      if (!playing && !paused) {
        await active.play(0);
        if (player !== active) throw new Error('Playback was stopped before the take started.');
        playing = true;
        paused = false;
        heldAt = 0;
      } else {
        await active.seek(0);
        heldAt = 0;
        if (!playing) {
          await active.resume();
          if (!player) throw new Error('Playback was stopped before the take started.');
          playing = true;
          paused = false;
        }
      }
      const started = Date.now();
      // Local audio-clock wait: the tap fills on the audio thread, and nothing
      // here polls a server. A stalled context gives up after the take plus a margin.
      await new Promise((resolve, reject) => {
        const check = () => {
          const frames = capture ? capture.frames : 0;
          onProgress?.(frames / sampleRate);
          if (frames >= limit) resolve();
          else if (Date.now() - started > (secs + 15) * 1000) {
            reject(new Error('The recording stalled before it finished. Try again.'));
          } else {
            setTimeout(check, 50);
          }
        };
        setTimeout(check, 50);
      });
      const done = capture;
      const wav = encodeStereoWav(done.left, done.right, done.frames, sampleRate);
      await pause().catch(() => {});
      return wav;
    } finally {
      capture = null;
    }
  };

  const position = () => (seekedAt !== null ? seekedAt : (player ? player.position() : heldAt));
  const loops = () => (player ? player.loops() : heldLoops);

  const setIntensity = (value) => {
    intensity = clampIntensity(value);
    if (player && typeof player.setIntensity === 'function') player.setIntensity(intensity);
  };

  const setTrackLevel = (name, level) => {
    if (typeof name !== 'string' || !name) return;
    if (typeof level === 'number' && Number.isFinite(level)) levels.set(name, level);
    else levels.delete(name);
    if (player && typeof player.setTrackLevel === 'function') {
      player.setTrackLevel(name, levels.has(name) ? levels.get(name) : undefined);
    }
  };

  // Public analyser only. A build that does not expose one reports null and
  // the preview draws the transport without a spectrum.
  const analyser = () => {
    if (!player || typeof player.analyser !== 'function') return null;
    return player.analyser() || null;
  };

  return {
    play,
    update,
    pause,
    resume,
    seek,
    stop,
    isPlaying: () => playing,
    isPaused: () => paused,
    position,
    loops,
    setIntensity,
    intensity: () => intensity,
    setTrackLevel,
    analyser,
    record,
  };
}
