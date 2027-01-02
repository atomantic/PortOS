/**
 * Film subtitles for every spoken line of the script, timed from the audio that says it, else from its shot.
 *
 * Shared with the client, so no Node-only imports.
 */
import { writeSrt } from '../srt.js';
import { filmSpokenLines } from './filmScript.js';
import { FILM_VOICE_RECORDED } from './filmVoiceLines.js';
import { resolveSoundtrackCues } from './soundtrack/cues.js';

const ROW_CHARS = 42;
const ROWS = 2;
const MIN_PART_SEC = 0.9;
// Sentence ends, then commas, then spaces.
const BREAKS = [/(?<=[.!?…]["'”’)\]]*)\s+/, /(?<=[,;:—])\s+/, /\s+/];

// Greedy rows of at most ROW_CHARS; a word longer than a row is cut.
function rows(text) {
  const out = [];
  for (const word of text.split(/\s+/)) {
    const last = out.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= ROW_CHARS) out[out.length - 1] = `${last} ${word}`;
    else for (let at = 0; at < word.length; at += ROW_CHARS) out.push(word.slice(at, at + ROW_CHARS));
  }
  return out;
}

const fits = (text) => rows(text).length <= ROWS;

// Whole pieces are packed together while they fit; only a piece too long on its own is broken further.
function parts(text, level = 0) {
  if (fits(text)) return [text];
  if (level >= BREAKS.length) {
    const all = rows(text);
    return Array.from({ length: Math.ceil(all.length / ROWS) }, (_, index) => all.slice(index * ROWS, (index + 1) * ROWS).join(' '));
  }
  const out = [];
  let held = '';
  for (const piece of text.split(BREAKS[level])) {
    const joined = held ? `${held} ${piece}` : piece;
    if (fits(joined)) held = joined;
    else {
      if (held) out.push(held);
      held = '';
      if (fits(piece)) held = piece;
      else out.push(...parts(piece, level + 1));
    }
  }
  if (held) out.push(held);
  return out;
}

/**
 * Divide [start, end) among `texts` by their number of characters, in order and without gaps. When the span is long
 * enough for each to stay MIN_PART_SEC, the short ones are raised to it and the others share the rest.
 */
function share(start, end, texts) {
  const total = Math.max(0, end - start);
  const floor = total >= texts.length * MIN_PART_SEC ? MIN_PART_SEC : 0;
  const raised = new Set();
  let perChar = 0;
  for (let again = true; again;) {
    const chars = texts.reduce((sum, text, index) => sum + (raised.has(index) ? 0 : text.length), 0);
    perChar = chars ? (total - raised.size * floor) / chars : 0;
    again = false;
    texts.forEach((text, index) => {
      if (!raised.has(index) && text.length * perChar < floor) {
        raised.add(index);
        again = true;
      }
    });
  }
  let at = start;
  return texts.map((text, index) => {
    const startSec = at;
    at = index === texts.length - 1 ? start + total : at + (raised.has(index) ? floor : text.length * perChar);
    return { startSec, endSec: at };
  });
}

// The stored line that says each script line, matched within its shot. A track that is out of date only counts while it
// still starts inside that shot, and a speaker now marked recorded is no longer said by it.
function dialogueTimes(spoken, track, current, voices) {
  const left = (track?.lines ?? []).map((line) => ({ ...line, startSec: line.startSec + (track.offsetSec ?? 0) }));
  return spoken.map(({ shot, speaker, text }) => {
    if (voices[speaker] === FILM_VOICE_RECORDED) return null;
    const at = left.findIndex((line) => line.shotId === shot.sceneId && line.speaker === speaker && line.text === text
      && (current || (line.startSec >= shot.startSec - 0.001 && line.startSec < shot.endSec)));
    if (at === -1) return null;
    const [line] = left.splice(at, 1);
    return { startSec: line.startSec, endSec: line.startSec + line.durationSec };
  });
}

// The voice cues of one shot: those anchored to it, and unanchored ones (a recording) that start inside it.
function shotCues(cues, shot) {
  return cues.filter((cue) => (cue.anchorShotId && !cue.anchorMissing ? cue.anchorShotId === shot.sceneId
    : cue.startSec >= shot.startSec && cue.startSec < shot.endSec))
    .map((cue) => {
      const ends = [cue.stopSec, cue.durationSec ? cue.startSec + cue.durationSec : null].filter((sec) => sec !== null);
      return { startSec: cue.startSec, endSec: ends.length ? Math.min(...ends) : Math.max(shot.endSec, cue.startSec + MIN_PART_SEC) };
    })
    .sort((left, right) => left.startSec - right.startSec);
}

/**
 * `{ text, estimated }`: the SRT of every spoken line, and how many lines are timed from their shot.
 * `tracks` is the draft's soundtrack, `voices` its speaker choices, and `current` whether the Dialogue track still
 * matches the script.
 */
export function filmSubtitles(scenes, { tracks = [], voices = {}, current = false } = {}) {
  const spoken = filmSpokenLines(scenes);
  const spans = dialogueTimes(spoken, tracks.find((track) => track.role === 'dialogue'), current, voices);
  const cues = resolveSoundtrackCues({ scenes }, tracks.filter((track) => track.role === 'voiceover' && !track.muted));
  let estimated = 0;
  for (const shot of new Set(spoken.map((line) => line.shot))) {
    const here = spoken.map((line, index) => index).filter((index) => spoken[index].shot === shot);
    const untimed = here.filter((index) => !spans[index]);
    if (!untimed.length) continue;
    const texts = untimed.map((index) => spoken[index].text);
    const heard = shotCues(cues, shot);
    let given;
    // One cue for each line is a read per line; any other number of cues is one span the lines share.
    if (heard.length === untimed.length) given = heard;
    else if (heard.length) given = share(heard[0].startSec, Math.max(...heard.map((cue) => cue.endSec)), texts);
    else {
      // The rest of the shot after the lines already heard in it, while there is room to read.
      const after = Math.max(shot.startSec, ...here.map((index) => spans[index]?.endSec ?? 0));
      given = share(shot.endSec - after >= untimed.length * MIN_PART_SEC ? after : shot.startSec, shot.endSec, texts);
      estimated += untimed.length;
    }
    untimed.forEach((index, at) => { spans[index] = given[at]; });
  }
  const out = spoken.flatMap(({ shot, speaker, text }, index) => {
    // A speaker is named only when the shot has more than one.
    const named = spoken.some((line) => line.shot === shot && line.speaker !== speaker) ? `${speaker}: ${text}` : text;
    const split = parts(named);
    const times = share(spans[index].startSec, spans[index].endSec, split);
    return split.map((part, at) => ({ ...times[at], text: rows(part).join('\n') }));
  });
  return { text: writeSrt(out.sort((left, right) => left.startSec - right.startSec)), estimated };
}
