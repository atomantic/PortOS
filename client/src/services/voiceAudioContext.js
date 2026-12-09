// The Web Audio context and reusable HTMLAudioElement voice replies play through,
// so the shell can prime both inside a user gesture before the voice stack loads.
//
// Holds only lightweight browser audio primitives; the output graph, sockets and
// capture stay in the lazy voice stack.

let voiceCtx = null;

// Valid 132-byte 44.1 kHz 16-bit mono 44-sample (~1 ms) silent WAV.
// Used to unlock a reusable HTMLAudioElement UNMUTED inside a user gesture on
// iOS/iPadOS Safari — playing muted does not lift WebKit's audible autoplay gate,
// and a truncated WAV is rejected by AVFoundation.
export const SILENT_WAV_DATA_URI = 'data:audio/wav;base64,UklGRnwAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YVgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

let voiceAudioElement = null;
let voiceAudioElementUnlocked = false;
let voiceAudioElementUnlocking = false;

/**
 * Start `c` running. Gated on `state !== 'running'`, not `=== 'suspended'`: iOS Safari also parks a context in the non-standard `'interrupted'`
 * state. `'closed'` is excluded because resuming a closed context rejects. (Self-contained: `lib/audioContext.js` is off-limits to the shell entry closure.)
 */
export async function resumeVoiceContext(c) {
  if (!c || c.state === 'running' || c.state === 'closed') return;
  await c.resume?.();
}

/** The one context voice TTS plays through, created on first use (or recreated if closed). */
export const getVoiceAudioContext = () => {
  if (!voiceCtx || voiceCtx.state === 'closed') {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctor();
    voiceCtx = ctx;
    // iOS/iPadOS Safari transitions existing AudioContexts to `'interrupted'`
    // when getUserMedia opens the mic or audio routing changes; self-heal as
    // soon as the interruption clears.
    ctx.addEventListener?.('statechange', () => {
      if (ctx.state === 'interrupted') {
        resumeVoiceContext(ctx).catch(() => {});
      }
    });
  }
  return voiceCtx;
};

/**
 * Unlock a reusable, DOM-attached HTMLAudioElement inside a user gesture so
 * iOS/iPadOS Safari permits asynchronous unmuted TTS playback later.
 */
export const unlockVoiceAudioElement = ({ busy = false } = {}) => {
  if (voiceAudioElementUnlocked || voiceAudioElementUnlocking || busy) return;
  if (typeof Audio !== 'function') return;
  try {
    if (!voiceAudioElement) {
      const el = new Audio();
      el.playsInline = true;
      el.setAttribute?.('playsinline', '');
      el.setAttribute?.('webkit-playsinline', '');
      el.preload = 'auto';
      if (typeof Node === 'function' && el instanceof Node && typeof document !== 'undefined' && document.body && !el.isConnected) {
        el.hidden = true;
        el.setAttribute?.('aria-hidden', 'true');
        document.body.appendChild(el);
      }
      voiceAudioElement = el;
    }
    const el = voiceAudioElement;
    // Unlock unmuted with digital silence: WebKit does not lift the audible
    // playback gesture gate when an element is played with `muted = true`.
    el.muted = false;
    el.volume = 1;
    el.src = SILENT_WAV_DATA_URI;
    const playPromise = el.play?.();
    if (playPromise && typeof playPromise.then === 'function') {
      voiceAudioElementUnlocking = true;
      playPromise.then(() => {
        voiceAudioElementUnlocking = false;
        voiceAudioElementUnlocked = true;
        if (!busy && el.src === SILENT_WAV_DATA_URI) {
          try { el.pause?.(); } catch { /* best-effort */ }
        }
      }, () => {
        voiceAudioElementUnlocking = false;
      });
    }
  } catch { /* Best-effort HTMLAudioElement gesture unlock. */ }
};

export const getVoiceAudioElement = () => voiceAudioElement;
export const isVoiceAudioElementUnlocked = () => voiceAudioElementUnlocked;

// iOS Safari / WKWebView can leave an AudioContext locked until a buffer source
// is started synchronously inside a user gesture alongside `resume()`.
export const primeWebKitAudioContext = (c) => {
  if (!c || (c.state !== 'suspended' && c.state !== 'interrupted')) return;
  if (typeof c.createBuffer !== 'function' || typeof c.createBufferSource !== 'function') return;
  try {
    const buffer = c.createBuffer(1, 1, 22050);
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.connect(c.destination);
    src.start(0);
  } catch { /* Best-effort WebKit gesture unlock. */ }
};

/**
 * Resume the voice context if one has already been created and is not running.
 * Used after `getUserMedia` / `SpeechRecognition` opens the mic on iOS/iPadOS
 * Safari, which can interrupt an existing playback AudioContext.
 */
export function resumeExistingVoiceAudioContext() {
  if (!voiceCtx || voiceCtx.state === 'running' || voiceCtx.state === 'closed') return;
  resumeVoiceContext(voiceCtx).catch(() => {});
}

/**
 * Create and start resuming the voice context, and unlock the reusable audio
 * element. Call synchronously from the user's gesture so WebKit lets playback
 * start when the reply arrives later. Never opens the microphone and never
 * throws: unavailable audio must not block the turn.
 */
export function resumeVoiceAudioContext({ busy = false } = {}) {
  unlockVoiceAudioElement({ busy });
  if (typeof window === 'undefined' || (!window.AudioContext && !window.webkitAudioContext)) return;
  try {
    const ctx = getVoiceAudioContext();
    primeWebKitAudioContext(ctx);
    // Fire-and-forget so callers stay sync. Covers iOS's `'interrupted'`, not just `'suspended'`.
    resumeVoiceContext(ctx).catch(() => {});
  } catch { /* Native audio unavailable. */ }
}
