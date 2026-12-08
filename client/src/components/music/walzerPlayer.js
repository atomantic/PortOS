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
  const levels = new Map();

  const ensurePlayer = () => {
    if (!context || context.state === 'closed') {
      context = new AudioContextCtor({ latencyHint: 'interactive' });
    }
    if (!player) {
      player = new PlayerCtor({
        base,
        audio,
        cache: false,
        context,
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
  };
}
