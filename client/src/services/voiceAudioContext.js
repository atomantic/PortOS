// The Web Audio context voice replies play through, so the shell can prime it inside a user gesture.
//
// Holds only the context and its resume; the output graph, sockets and capture stay in the lazy voice stack.

let voiceCtx = null;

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
    voiceCtx = new Ctor();
    // iOS/iPadOS Safari transitions existing AudioContexts to `'interrupted'`
    // when getUserMedia opens the mic or audio routing changes; self-heal as
    // soon as the interruption clears.
    voiceCtx.addEventListener?.('statechange', () => {
      if (voiceCtx?.state === 'interrupted') {
        resumeVoiceContext(voiceCtx).catch(() => {});
      }
    });
  }
  return voiceCtx;
};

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
 * Create and start resuming the voice context. Call synchronously from the user's gesture so WebKit lets playback start when the reply arrives later.
 * Never opens the microphone and never throws: unavailable audio must not block the turn.
 */
export function resumeVoiceAudioContext() {
  if (typeof window === 'undefined' || (!window.AudioContext && !window.webkitAudioContext)) return;
  try {
    const ctx = getVoiceAudioContext();
    primeWebKitAudioContext(ctx);
    // Fire-and-forget so callers stay sync. Covers iOS's `'interrupted'`, not just `'suspended'`.
    resumeVoiceContext(ctx).catch(() => {});
  } catch { /* Native audio unavailable. */ }
}
