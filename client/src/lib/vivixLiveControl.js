/**
 * Events for the Vivix live avatar control socket (docs.vivix.ai Streaming Avatar, read 2026-12-22).
 *
 * A script plays exactly what it carries: speech text through the session voice, or an uploaded
 * audio file, optionally with a motion prompt. `conversation: 'none'` keeps scripted lines out of the
 * avatar's chat memory. Chat sends a user message and asks the avatar to answer it.
 */

export const VIVIX_LIVE_CREDITS_PER_SECOND = 2.5;
export const DEFAULT_MOTION_MS = 5000;

const motion = (prompt, durationMs) => (prompt?.trim()
  ? { visual: { prompt: prompt.trim(), duration_ms: durationMs || DEFAULT_MOTION_MS } }
  : {});

/** A scripted line: `{ text }` speaks, `{ audioUrl, mimeType }` plays audio; `motion` adds movement. */
export function scriptEvent({ text, audioUrl, mimeType, motionPrompt, motionMs }) {
  const vocal = audioUrl
    ? { vocal: { type: 'audio', url: audioUrl, mime_type: mimeType } }
    : text?.trim() ? { vocal: { type: 'speech', text: text.trim() } } : {};
  const script = { ...vocal, ...motion(motionPrompt, motionMs) };
  if (!Object.keys(script).length) return null;
  return { type: 'response.create', response: { conversation: 'none', script } };
}

/** The two events that put a user message in the conversation and ask for a reply. */
export function chatEvents(text, id) {
  const message = text?.trim();
  if (!message) return [];
  return [
    { type: 'conversation.item.create', item: { id, type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] } },
    { type: 'response.create' },
  ];
}

/** The control socket URL with the session's client secret. */
export function controlSocketUrl({ url, clientSecret }) {
  const socketUrl = new URL(url);
  socketUrl.searchParams.set('token', clientSecret);
  return socketUrl.toString();
}

/** A1 streaming credits for a session length in seconds. */
export const liveCredits = (seconds) => Math.ceil(seconds * VIVIX_LIVE_CREDITS_PER_SECOND);

/** Audio MIME types Vivix accepts for a scripted line, by file type or name. */
export function scriptAudioMime(file) {
  const name = (file?.name || '').toLowerCase();
  if (file?.type === 'audio/wav' || file?.type === 'audio/x-wav' || name.endsWith('.wav')) return 'audio/wav';
  if (file?.type === 'audio/mpeg' || name.endsWith('.mp3')) return 'audio/mpeg';
  return null;
}

/** The first recorder container this browser supports: WebM on Chrome and Firefox, MP4 on Safari. */
export function pickRecorderMime(isSupported) {
  return ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1,mp4a', 'video/mp4']
    .find((type) => isSupported(type)) ?? '';
}
