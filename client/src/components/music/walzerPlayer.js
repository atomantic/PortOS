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

  const stop = () => {
    playing = false;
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

  const play = async (validated) => {
    const { context: ctx, player: active } = ensurePlayer();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    await active.load(validated);
    if (player !== active) return;
    await active.play(0);
    if (player !== active) return;
    playing = true;
    if (Array.isArray(active.missing) && active.missing.length > 0) {
      throw new Error(`Missing Walzer samples in local cache: ${active.missing.join(', ')}. Run Walzer setup and try again.`);
    }
  };

  const update = async (validated) => {
    if (!player || !playing) return null;
    const active = player;
    const result = await active.update(validated);
    if (player !== active) return null;
    if (Array.isArray(active.missing) && active.missing.length > 0) {
      throw new Error(`Missing Walzer samples in local cache: ${active.missing.join(', ')}. Run Walzer setup and try again.`);
    }
    return result;
  };

  const isPlaying = () => playing;

  return { play, update, stop, isPlaying };
}
