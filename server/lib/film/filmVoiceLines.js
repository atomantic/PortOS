/**
 * Pure Film Dialogue track helpers: a staleness signature, SRT subtitles and shot lengthening.
 *
 * Shared with the client, so no Node-only imports.
 */
import { buildCharByKey, normCharKey } from '../scenePrompt.js';
import { filmScript, filmSpokenLines } from './filmScript.js';

// Mirrors the 600 spoken lines a render accepts.
export const FILM_DIALOGUE_LINES_MAX = 600;

// cyrb53: a small deterministic string hash that behaves the same in Node and the browser.
function hash(text) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

// A cast member's approved Voice Studio voice, else their catalog voice. The revision is in the id so an
// edited Studio voice makes the stem stale.
function castVoice(member) {
  const id = member?.voiceId?.trim().replace(/^qwen3:/, 'qwen3-tts:') || null;
  const studio = member?.studioVoice;
  const voice = studio ? `studio:${studio.profileRevision}.${studio.profileId}` : id;
  return voice ? { name: member.name, voice, catalogVoice: id, studio: studio ?? null, warning: member.studioVoiceWarning ?? null } : null;
}

/**
 * The voice each speaker is spoken with: the film's own choice, else the voice of the cast member with that
 * name or alias. `cast` is that member's voice even when the film's own choice wins over it.
 */
export function filmCastVoices(speakers, own = {}, characters = []) {
  const byKey = buildCharByKey(characters);
  return Object.fromEntries(speakers.map((speaker) => {
    const cast = castVoice(byKey.get(normCharKey(speaker)));
    return [speaker, { voice: own[speaker] || cast?.voice || null, fromCast: !own[speaker] && Boolean(cast), cast }];
  }));
}

/** `filmCastVoices` as the speaker → voice map `filmVoiceSource` signs. */
export const filmVoiceMap = (resolved) => Object.fromEntries(Object.entries(resolved).flatMap(([speaker, { voice }]) => (voice ? [[speaker, voice]] : [])));

/**
 * Signature of what the Dialogue stem depends on: each spoken line's speaker, text, voice,
 * shot and shot span, in order. TAKE notes and unspoken prose are not part of it. The shot end
 * is included so lengthening a spoken shot (even the last one) makes the stem stale.
 */
export function filmVoiceSource(scenes, voices = {}) {
  const spoken = filmSpokenLines(scenes).map(({ shot, speaker, text }) => [speaker, text, voices[speaker] ?? null, shot.sceneId, shot.startSec, shot.endSec]);
  return hash(JSON.stringify(spoken));
}

/**
 * The take each of `lines` was last spoken with, from the Dialogue track's stored lines. A line is matched in its own
 * shot first, then by speaker and words, so a line that moved to another shot keeps its read.
 */
export function filmVoiceTakes(lines, stored = []) {
  const left = [...stored];
  const takes = lines.map(() => undefined);
  for (const sameShot of [true, false]) {
    lines.forEach(({ shotId, speaker, text }, index) => {
      if (takes[index] !== undefined) return;
      const at = left.findIndex((line) => line.speaker === speaker && line.text === text && (!sameShot || line.shotId === shotId));
      if (at !== -1) takes[index] = left.splice(at, 1)[0].take ?? 0;
    });
  }
  return takes.map((take) => take ?? 0);
}

/** `unknown` for a track made before signatures, else whether the script and voices still match it. */
export function filmVoiceLinesStatus(track, source) {
  if (!track?.source || !source) return 'unknown';
  return track.source === source ? 'current' : 'stale';
}

const srtTime = (seconds) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const part = (value, size) => String(value).padStart(size, '0');
  return `${part(Math.floor(ms / 3_600_000), 2)}:${part(Math.floor(ms / 60_000) % 60, 2)}:${part(Math.floor(ms / 1000) % 60, 2)},${part(ms % 1000, 3)}`;
};

/** One cue per stored line; the speaker prefixes a line only when its shot has more than one speaker. */
export function filmSrt(lines) {
  const speakers = new Map();
  for (const line of lines) speakers.set(line.shotId, new Set(speakers.get(line.shotId)).add(line.speaker));
  return lines.map((line, index) => {
    const text = speakers.get(line.shotId).size > 1 ? `${line.speaker}: ${line.text}` : line.text;
    return `${index + 1}\n${srtTime(line.startSec)} --> ${srtTime(line.startSec + line.durationSec)}\n${text}\n`;
  }).join('\n');
}

/**
 * Lengthen one shot's `[[SHOT id Ns]]` note by `addSec`, leaving the rest of the script alone.
 * Returns null when the shot has no note of its own (a provisional shot) or the length would leave the 3600 s limit.
 */
export function lengthenFilmShot(body, shotId, addSec) {
  const shot = filmScript(body).scenes.find(entry => entry.sceneId === shotId);
  if (!shot?.markerText || !(addSec > 0)) return null;
  const seconds = Math.round((Number(shot.seconds) + addSec) * 1000) / 1000;
  if (seconds > 3600) return null;
  const marker = shot.markerText.replace(/(\[\[SHOT\s+[\w-]+\s+)\d+(?:\.\d{1,3})?s/i, `$1${seconds}s`);
  return body.slice(0, shot.markerStart) + marker + body.slice(shot.markerStart + shot.markerText.length);
}
