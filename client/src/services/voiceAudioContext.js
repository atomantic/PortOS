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

/** The one context voice TTS plays through, created on first use. */
export const getVoiceAudioContext = () => {
  if (!voiceCtx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    voiceCtx = new Ctor();
  }
  return voiceCtx;
};

/**
 * Create and start resuming the voice context. Call synchronously from the user's gesture so WebKit lets playback start when the reply arrives later.
 * Never opens the microphone and never throws: unavailable audio must not block the turn.
 */
export function resumeVoiceAudioContext() {
  if (typeof window === 'undefined' || (!window.AudioContext && !window.webkitAudioContext)) return;
  try {
    // Fire-and-forget so callers stay sync. Covers iOS's `'interrupted'`, not just `'suspended'`.
    resumeVoiceContext(getVoiceAudioContext()).catch(() => {});
  } catch { /* Native audio unavailable. */ }
}
