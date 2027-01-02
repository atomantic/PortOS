/**
 * Pure Film Dialogue helpers: speaker voices, staleness of rendered and single spoken lines and shot lengthening.
 *
 * Shared with the client, so no Node-only imports.
 */
import { buildCharByKey, normCharKey } from '../scenePrompt.js';
import { filmScript, filmSpokenLines } from './filmScript.js';

// Mirrors the 600 spoken lines a render accepts.
export const FILM_DIALOGUE_LINES_MAX = 600;

// A speaker's "Recorded, don't speak" choice, stored in the soundtrack's `voices`. It has the shape of a voice id so
// an older install keeps and syncs it; no engine is called `recorded`, so that install refuses to speak it.
export const FILM_VOICE_RECORDED = 'recorded:none';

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
 * `filmSpokenLines` that the Dialogue stem says: all but those of a speaker set to Recorded. Such a line takes no time in
 * the stem, so the line after it starts where the recorded one was to start.
 */
export function filmVoicedLines(scenes, voices = {}) {
  let given = null;
  return filmSpokenLines(scenes).flatMap((line) => {
    const atSec = line.atSec ?? given;
    const recorded = voices[line.speaker] === FILM_VOICE_RECORDED;
    given = recorded ? atSec : null;
    return recorded ? [] : [{ ...line, atSec }];
  });
}

/**
 * Signature of what the Dialogue stem depends on: each spoken line's speaker, text, voice and film second (null when it
 * follows the line before it), in order. TAKE notes, unspoken prose, which shot a line is written under and the film's
 * length are not part of it. A recorded speaker's lines are not in the stem, so they are not signed.
 */
export function filmVoiceSource(scenes, voices = {}) {
  return hash(JSON.stringify(filmVoicedLines(scenes, voices).map(({ speaker, text, atSec }) => [speaker, text, voices[speaker] ?? null, atSec])));
}

// The signature a stem got before #28660: each line with its shot and the shot's span. Null once a line has a start of its
// own, which those renders did not know: the old signature would not show that the line moved.
function shotSpanSource(scenes, voices) {
  const lines = filmSpokenLines(scenes);
  if (lines.some(({ shot, atSec }, index) => atSec !== (lines[index - 1]?.shot === shot ? null : shot.startSec))) return null;
  return hash(JSON.stringify(lines.filter(({ speaker }) => voices[speaker] !== FILM_VOICE_RECORDED)
    .map(({ shot, speaker, text }) => [speaker, text, voices[speaker] ?? null, shot.sceneId, shot.startSec, shot.endSec])));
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

/** How far a spoken line may run past the end of its shot or of the film before it counts as too long for it. */
export const FILM_LINE_OVER_SEC = 0.05;

// Whether the stem's end cut a line off and the film now goes on past it, so words are missing where they could be heard.
// A stem without a stored length cannot tell.
function cutOffInLongerFilm({ durationSec, lines = [] }, scenes) {
  return scenes.at(-1)?.endSec > durationSec && lines.some((line) => line.startSec + line.durationSec > durationSec + FILM_LINE_OVER_SEC);
}

/**
 * `unknown` for a track made before signatures or while `voices` (a speaker → voice map) are not known, else whether the
 * stem still holds what the script and voices ask for. The film may get shorter, or longer when no line was cut off.
 */
export function filmVoiceLinesStatus(track, scenes, voices) {
  if (!track?.source || !voices) return 'unknown';
  const signed = track.source === filmVoiceSource(scenes, voices) || track.source === shotSpanSource(scenes, voices);
  return signed && !cutOffInLongerFilm(track, scenes) ? 'current' : 'stale';
}

export const spokenWords = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * Keep the script line a take speaks (#28664): when `text` is one of `shot`'s lines, the take stores it in `lines`.
 * Hand-edited text stores nothing. `chosen` is the picked line's index among the shot's lines.
 */
export function tieTakeToScriptLine(take, shot, text, chosen) {
  const words = spokenWords(text);
  const lines = shot ? filmSpokenLines([shot]) : [];
  const match = [lines[chosen], ...lines].find((line) => line && spokenWords(line.text) === words);
  // The limits of a stored line; a longer one would fail the whole soundtrack save.
  if (!match?.speaker || match.speaker.length > 80 || words.length > 2000) return take;
  return { ...take, lines: [{ shotId: shot.sceneId, speaker: match.speaker, text: words, startSec: 0, durationSec: take.durationSec ?? 0 }] };
}

/**
 * Tracks whose spoken script line its speaker no longer says anywhere. A rendered Dialogue stem (it has a `source`) is
 * judged by `filmVoiceLinesStatus` instead. `shot`, `line` (index among that shot's lines) and `text` name the closest
 * line the speaker has where the old one was; all are null when there is none.
 */
export function filmChangedLines(scenes, tracks = []) {
  const spoken = scenes?.length ? tracks.filter((track) => !track.source && track.lines?.length) : [];
  if (!spoken.length) return [];
  const now = filmSpokenLines(scenes);
  const said = new Set(now.map((line) => JSON.stringify([line.speaker, spokenWords(line.text)])));
  return spoken.flatMap((track) => {
    const old = track.lines.find((line) => !said.has(JSON.stringify([line.speaker, spokenWords(line.text)])));
    if (!old) return [];
    const words = new Set(spokenWords(old.text).toLowerCase().split(' '));
    const shared = (text) => spokenWords(text).toLowerCase().split(' ').filter((word) => words.has(word)).length;
    for (const shotId of [old.shotId, track.anchorShotId]) {
      const own = now.filter((line) => line.shot.sceneId === shotId);
      const [best] = own.filter((line) => line.speaker === old.speaker).sort((a, b) => shared(b.text) - shared(a.text));
      if (best) return [{ track, speaker: old.speaker, shot: best.shot, line: own.indexOf(best), text: best.text }];
    }
    const shot = scenes.find((item) => item.sceneId === track.anchorShotId || item.sceneId === old.shotId) ?? null;
    return [{ track, speaker: old.speaker, shot, line: null, text: null }];
  });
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
