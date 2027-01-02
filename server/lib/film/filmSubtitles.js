/**
 * Film subtitles for every spoken line of the script, timed from the audio that says it, else from its shot.
 *
 * Shared with the client, so no Node-only imports.
 */
import { writeSrt } from '../srt.js';
import { FILM_LINE_MIN_SEC as MIN_PART_SEC, filmLineRuns, filmSpokenLines } from './filmScript.js';
import { FILM_VOICE_RECORDED, spokenWords } from './filmVoiceLines.js';
import { resolveSoundtrackCues } from './soundtrack/cues.js';

const ROW_CHARS = 42;
const ROWS = 2;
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

// The stored line of the rendered stem (it has a `source`) that says each script line. The shot it was made under may have
// been merged into another since. A stem that is out of date only counts while the line still starts inside its shot, and a
// speaker now marked recorded is no longer said by it.
function stemTimes(spoken, stem, current, voices) {
  const left = (stem?.lines ?? []).map((line) => ({ ...line, startSec: line.startSec + (stem.offsetSec ?? 0) }));
  return spoken.map(({ shot, speaker, text }) => {
    if (voices[speaker] === FILM_VOICE_RECORDED) return null;
    const at = left.findIndex((line) => line.speaker === speaker && line.text === text
      && (current || (line.startSec >= shot.startSec - 0.001 && line.startSec < shot.endSec)));
    if (at === -1) return null;
    const [line] = left.splice(at, 1);
    return { startSec: line.startSec, endSec: line.startSec + line.durationSec };
  });
}

// A placed cue plays until its stop or the end of its file, and through `within` (a shot or a run of its lines) when neither is known.
function cueSpan(cue, within) {
  const ends = [cue.stopSec, cue.durationSec ? cue.startSec + cue.durationSec : null].filter((sec) => sec !== null);
  return { startSec: cue.startSec, endSec: ends.length ? Math.min(...ends) : Math.max(within.endSec, cue.startSec + MIN_PART_SEC) };
}

const holds = (shot, sec) => sec >= shot.startSec && sec < shot.endSec;
const onShot = (cue, shot) => (cue.anchorShotId && !cue.anchorMissing ? cue.anchorShotId === shot.sceneId : holds(shot, cue.startSec));

// The run of lines (`filmLineRuns`) a cue times: of those in its shot, and those that keep their start across a cut from it,
// the last one that has started.
function cueRun(cue, runs) {
  const near = runs.filter((run) => onShot(cue, run.shot) || (run.kept && cue.startSec >= run.startSec - 0.001 && cue.startSec < run.endSec));
  return near.filter((run) => run.startSec <= cue.startSec + 0.001).sort((left, right) => right.startSec - left.startSec)[0] ?? near[0];
}

// How early a recording can begin and still be a read of the line that starts next.
const EARLY_SEC = 0.5;

// `cues` by the run each times. A run that kept its start and has no cue takes one that begins just before it, when that
// cue is nearer to it than to the start of its own run. From the last run back, so each early cue goes to the run it leads.
function cuesByRun(cues, runs) {
  const runOf = new Map(cues.map((cue) => [cue, cueRun(cue, runs)]));
  for (const run of runs.filter(({ kept }) => kept).sort((left, right) => right.startSec - left.startSec)) {
    if ([...runOf.values()].includes(run)) continue;
    const early = cues.findLast((cue) => {
      const bySec = run.startSec - cue.startSec;
      return bySec > 0 && bySec <= EARLY_SEC && bySec < cue.startSec - (runOf.get(cue)?.startSec ?? -Infinity);
    });
    if (early) runOf.set(early, run);
  }
  return Map.groupBy(cues, (cue) => runOf.get(cue));
}

// A single take that names its script line (#28664) times that line from where it is placed, in whichever shot says it
// now. Fills `spans` and returns the takes that name a line, which time nothing else.
function takeTimes(spoken, takes, spans) {
  const used = new Set();
  for (const take of takes) {
    const [line] = take.lines ?? [];
    if (!line) continue;
    const said = spoken.map((item, index) => ({ ...item, index }))
      .filter((item) => item.speaker === line.speaker && spokenWords(item.text) === spokenWords(line.text));
    const rank = ({ shot, index }) => (spans[index] ? 4 : 0) + (onShot(take, shot) ? 0 : shot.sceneId === line.shotId ? 1 : 2);
    const [best] = said.sort((left, right) => rank(left) - rank(right));
    if (!best) continue;
    used.add(take);
    spans[best.index] ??= cueSpan(take, best.shot);
  }
  return used;
}

/**
 * `{ text, estimated }`: the SRT of every spoken line, and how many lines are timed from their shot.
 * `tracks` is the draft's soundtrack, `voices` its speaker choices, and `current` whether the Dialogue track still
 * matches the script.
 */
export function filmSubtitles(scenes, { tracks = [], voices = {}, current = false } = {}) {
  const spoken = filmSpokenLines(scenes);
  const stem = tracks.find((track) => track.role === 'dialogue' && track.source);
  const spans = stemTimes(spoken, stem, current, voices);
  // Voice cues, and a single take bound to the Dialogue track.
  const takes = resolveSoundtrackCues({ scenes }, tracks.filter((track) => (track.role === 'voiceover' || track.role === 'dialogue')
    && track !== stem && !track.muted)).sort((left, right) => left.startSec - right.startSec);
  const named = takeTimes(spoken, takes, spans);
  const cues = takes.filter((take) => take.role === 'voiceover' && !named.has(take));
  let estimated = 0;
  const runs = filmLineRuns(spoken.map((line, index) => ({ ...line, index })));
  const heardBy = cuesByRun(cues, runs);
  for (const run of runs) {
    const { startSec, endSec, kept } = run;
    const here = run.lines.map((line) => line.index);
    const untimed = here.filter((index) => !spans[index]);
    if (!untimed.length) continue;
    const texts = untimed.map((index) => spoken[index].text);
    const heard = (heardBy.get(run) ?? []).map((cue) => cueSpan(cue, run));
    let given;
    // One cue for each line is a read per line; any other number of cues is one span the lines share.
    if (heard.length === untimed.length) given = heard;
    else if (heard.length) given = share(heard[0].startSec, Math.max(...heard.map((cue) => cue.endSec)), texts);
    else {
      // A line with its own start keeps it. Others take the rest of the run after the lines already heard in it, while
      // there is room to read.
      const after = kept && untimed[0] === here[0] ? startSec : Math.max(startSec, ...here.map((index) => spans[index]?.endSec ?? 0));
      given = share(endSec - after >= untimed.length * MIN_PART_SEC ? after : startSec, endSec, texts);
      estimated += untimed.length;
    }
    untimed.forEach((index, at) => { spans[index] = given[at]; });
  }
  const out = spoken.flatMap(({ shot, speaker, text }, index) => {
    // A speaker is named only when the shot has more than one.
    const full = spoken.some((line) => line.shot === shot && line.speaker !== speaker) ? `${speaker}: ${text}` : text;
    const split = parts(full);
    const times = share(spans[index].startSec, spans[index].endSec, split);
    return split.map((part, at) => ({ ...times[at], text: rows(part).join('\n') }));
  });
  return { text: writeSrt(out.sort((left, right) => left.startSec - right.startSec)), estimated };
}
