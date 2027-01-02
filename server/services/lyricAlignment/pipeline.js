/**
 * File-level lyric forced alignment, independent of any Music Video project.
 *
 * Vocal stems use known-text MMS_FA CTC; a full mix falls back to Whisper.
 * `runLyricAlignment` decodes and runs the model (the slow, cancellable part),
 * `applyLyricAlignment` turns that raw result into cues on whatever cue list
 * the caller holds when the run ends (so a project can keep edits made while
 * the model ran), and `alignLyricsToAudio` composes both for callers with no
 * persistence of their own. No models load at boot.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { findFfmpeg, runFfmpegProcess } from '../../lib/ffmpeg.js';
import {
  alignDirectorWords,
  lyricAlignFfmpegArgs,
  mergeTranscripts,
  vocalPcm,
  wavDurationSec,
  findSilentWords,
  extendVoicedWordEnds,
} from '../musicVideo/lyrics/lyricAlignCore.js';
import { spreadVocableCues } from '../musicVideo/lyrics/lyricVocables.js';
import { lyricTokens } from '../musicVideo/timedText.js';
import { isManualWord, mergeManualWords } from '../../lib/musicVideo/musicVideoManualWords.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

export async function decodeSourceToWav(sourcePath) {
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const dir = await mkdtemp(join(tmpdir(), 'lyric-align-'));
  const outPath = join(dir, 'vocal.wav');
  try {
    const result = await runFfmpegProcess({ bin: ffmpeg, args: lyricAlignFfmpegArgs(sourcePath, outPath) });
    if (!result.ok) {
      console.error(`❌ Lyric alignment could not decode audio: ${result.reason}`);
      throw new ServerError('Could not decode the song for lyric alignment.', { status: 422, code: 'LYRIC_ALIGN_DECODE_FAILED' });
    }
    return await readFile(outPath);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Lazy: the runner pulls the download/spawn helpers only an alignment needs.
async function resolveTranscriber(onDownloadProgress) {
  const { resolveAlignmentTranscriber } = await import('../musicVideo/lyrics/lyricTranscriber.js');
  return resolveAlignmentTranscriber({ onDownloadProgress });
}

function alignmentPrompt(cues) {
  return (cues || []).map((cue) => cue?.text || '').filter(Boolean).join('\n').slice(0, 800);
}

// Measure the aligned word span, not an authored cue boundary that may be wider.
export function compressedWords(words) {
  // CTC stores milliseconds; compare there so a span of exactly 0.15 s/word
  // cannot become compressed through floating-point subtraction.
  return words.length >= 3 && Math.round((words.at(-1).endSec - words[0].startSec) * 1000) < words.length * 150;
}

// Two accepted repairs can each fit the whole-song pass and still overlap each other.
// Reverting one can expose another, so repeat until every accepted line fits.
function revertOverlappingRepairs(words, wholeSongWords, accepted) {
  let changed;
  do {
    changed = false;
    for (const index of accepted) {
      const retry = words[index];
      if (retry[0]?.startSec < words[index - 1]?.at(-1)?.endSec
        || retry.at(-1)?.endSec > words[index + 1]?.[0]?.startSec) {
        words[index] = wholeSongWords[index];
        accepted.delete(index);
        changed = true;
      }
    }
  } while (changed);
}

/** Re-align each run of compressed or silent lines in its own window; keep a retry only where it improves the line. */
async function repairStemLines(cues, wholeSongWords, { alignStemCues, silentCount, checkCancel, songEndSec }) {
  const words = [...wholeSongWords];
  const quality = wholeSongWords.map((line) => ({ compressed: compressedWords(line), silent: silentCount(line) }));
  const suspect = (index) => quality[index].compressed || quality[index].silent > 0;
  for (let first = 0, end; first < cues.length; first = end) {
    end = first + 1;
    if (!suspect(first)) continue;
    while (end < cues.length && suspect(end)) end++;
    checkCancel();
    const startSec = cues[first - 1]?.endSec ?? wholeSongWords[first - 1]?.at(-1)?.endSec ?? 0;
    const endSec = cues[end]?.startSec ?? wholeSongWords[end]?.[0]?.startSec ?? songEndSec;
    if (!(endSec > startSec)) continue;
    const retries = await alignStemCues(cues.slice(first, end), { startSec, endSec }).catch((err) => {
      if (err.canceled || !['LYRIC_ALIGN_CTC_FAILED', 'LYRIC_ALIGN_CTC_WINDOW_TOO_SHORT'].includes(err.code)) throw err;
      console.log(`⏭️ Skipped lyric repair for lines ${first + 1}-${end}: ${err.code}`);
      return null;
    });
    checkCancel();
    if (!retries) continue;
    const accepted = new Set();
    for (let index = first; index < end; index++) {
      const retry = retries[index - first];
      const { compressed, silent } = quality[index];
      if (!retry || retry.length !== wholeSongWords[index].length || compressedWords(retry)) continue;
      const retrySilent = silentCount(retry);
      if (retrySilent < silent || (compressed && retrySilent <= silent)) {
        words[index] = retry;
        accepted.add(index);
      }
    }
    revertOverlappingRepairs(words, wholeSongWords, accepted);
  }
  return words;
}


const defaultDeps = () => ({
  decodeAudio: decodeSourceToWav,
  resolveTranscriber,
  forceAlign: async (...args) => (await import('../musicVideo/lyrics/lyricForcedAlign.js')).forceAlignLyrics(...args),
});

/**
 * Decode `audioPath` and run the model over `cues` (or just `cue`'s window).
 * `source` is `'vocal-stem'` (MMS_FA CTC) or `'master'` (Whisper). Returns the
 * raw result for `applyLyricAlignment`; nothing is persisted.
 */
export async function runLyricAlignment({ audioPath, source, cues, cue = null, onProgress = () => {}, isCancelled, deps: depOverrides }) {
  // An undefined override keeps the default, so a caller can forward only the deps it was given.
  const deps = { ...defaultDeps(), ...Object.fromEntries(Object.entries(depOverrides || {}).filter(([, value]) => value !== undefined)) };
  const checkCancel = () => {
    if (isCancelled?.()) throw Object.assign(new Error('cancelled'), { canceled: true });
  };
  const wav = await deps.decodeAudio(audioPath);
  checkCancel();
  const windowed = cue
    && typeof cue.startSec === 'number'
    && typeof cue.endSec === 'number'
    && cue.endSec > cue.startSec
    ? { startSec: cue.startSec, endSec: cue.endSec }
    : null;
  const region = windowed || { startSec: 0, endSec: null };
  const promptCues = windowed ? [cue] : cues;
  const prompt = alignmentPrompt(promptCues);
  let forcedWords = null;
  let stemPcm = null;
  let recognized = [];
  let kind;
  if (source === 'vocal-stem') {
    onProgress({ stage: 'loading-model' });
    checkCancel();
    stemPcm = vocalPcm(wav);
    const silentCount = (words) => findSilentWords([{ words }], stemPcm).length;
    // Both explicit cue alignment and automatic repairs use the same runner,
    // decoded stem, cancellation and progress callbacks. Save only once by the caller.
    const alignStemCues = (entries, window) => deps.forceAlign(wav, entries, {
      ...window, onProgress, isCancelled,
    });
    forcedWords = await alignStemCues(promptCues, region);
    if (!cue) {
      forcedWords = await repairStemLines(cues, forcedWords, { alignStemCues, silentCount, checkCancel, songEndSec: wavDurationSec(wav) });
    }
    kind = 'MMS_FA';
  } else {
    onProgress({ stage: 'loading-model' });
    const transcriber = await deps.resolveTranscriber((download) => onProgress({ stage: 'downloading-model', percent: download.percent }));
    kind = transcriber.kind;
    try {
      checkCancel();
      onProgress({ stage: 'transcribing', current: 1, total: 1, percent: 0 });
      recognized = mergeTranscripts(await transcriber.transcribe(wav, { ...region, prompt }), [], promptCues.map((entry) => entry.text).join('\n'));
    } finally {
      await Promise.resolve(transcriber.release?.()).catch((err) => console.error(`❌ Could not stop the alignment runner: ${err.message}`));
    }
    if (!windowed && recognized.length === 0) {
      throw new ServerError('Speech-to-text heard no words in this audio. Check the song has vocals, then try Align words again.',
        { status: 422, code: 'LYRIC_ALIGN_EMPTY' });
    }
  }
  checkCancel();
  return { forcedWords, recognized, stemPcm, kind, source, windowed, durationSec: wavDurationSec(wav) };
}

const trusted = (word) => word.conf === 'matched' || word.conf === 'manual';

/**
 * Carry word times a director set by hand (`conf: 'manual'`) from `old` into a
 * fresh whole-song line. Returns `fresh` when nothing can be kept: the text
 * changed (the words no longer spell it) or the word count moved.
 */
function keepManualWords(old, fresh) {
  const kept = old?.words;
  if (!Array.isArray(kept) || !kept.some((word) => word.conf === 'manual')) return fresh;
  const tokens = lyricTokens(old.text);
  if (kept.length !== tokens.length || kept.some((word, index) => word.w !== tokens[index].w)) return fresh;
  if (kept.every((word) => word.conf === 'manual')) return { ...fresh, ...old };
  if (!fresh.words || fresh.words.length !== kept.length) return fresh;
  const words = mergeManualWords(kept, fresh.words);
  return { ...fresh, words, matched: words.filter(trusted).length / words.length,
    suspect: compressedWords(words) || words.some((word) => !trusted(word)) };
}

// Shorter than this a word cannot be read, and a zero-length one makes the whole line unplayable.
const MIN_FITTED_WORD_MS = 50;

/** `words` spread evenly over `from`..`to`, or null when a word would be shorter than the minimum. */
function shareRoom(words, from, to) {
  if (Math.round((to - from) * 1000) / words.length < MIN_FITTED_WORD_MS) return null;
  const at = (index) => round3(from + (to - from) * index / words.length);
  return words.map((word, index) => ({ ...word, startSec: at(index), endSec: at(index + 1), conf: 'interpolated' }));
}

/**
 * Word times moved to begin at `startSec`. Words heard before it share the room up to the next
 * later word, and take later words into the group while that room is too short. Null when every
 * word ends before it (they were measured somewhere the line is not) or the words cannot fit.
 */
function fitWordsToStart(words, startSec) {
  if (words.at(-1).endSec <= startSec) return null;
  const endOf = (size) => (words[size - 1].endSec > startSec ? words[size - 1].endSec : words[size].startSec);
  const tight = (size) => Math.round((endOf(size) - startSec) * 1000) / size < MIN_FITTED_WORD_MS;
  let count = words.filter((word) => word.startSec <= startSec).length;
  while (count < words.length && tight(count)) count++;
  if (tight(count)) return null;
  const end = endOf(count);
  if (count === 1 && words[0].endSec > startSec) return [{ ...words[0], startSec }, ...words.slice(1)];
  return [...shareRoom(words.slice(0, count), startSec, end), ...words.slice(count)];
}

/**
 * Keep a line start a person set (`startSet`) whatever the model heard, and fit the line's words to it.
 */
export function keepHandStart(old, fresh) {
  if (old?.startSet !== true || typeof old.startSec !== 'number') return fresh;
  const { startSec } = old;
  const next = { ...fresh, startSet: true, startSec };
  if (fresh.words?.[0]?.startSec < startSec && !fresh.words.some((word) => word.conf === 'manual')) {
    const words = fitWordsToStart(fresh.words, startSec);
    if (words) {
      next.words = words;
      if (words.some((word) => !trusted(word))) Object.assign(next, { matched: words.filter(trusted).length / words.length, suspect: true });
    } else {
      delete next.words;
      delete next.matched;
      delete next.suspect;
      delete next.unconfirmed;
      delete next.silentWords;
    }
  }
  if (!(next.endSec > startSec)) next.endSec = null;
  return next;
}

// The length a re-placed word gets when there is room to spare.
const PLACED_WORD_MS = 500;

// A hand-set first word is a hand-set line start too.
const hasHandStart = (cue) => typeof cue.startSec === 'number' && (cue.startSet === true || isManualWord(cue.words?.[0]));
const wordCount = (cue) => lyricTokens(cue.text).length || 1;

/** The line with no times, so the editor asks for a start; word times set by hand stay stored. */
function withoutStart(cue) {
  const next = { ...cue, startSec: null, endSec: null };
  if (next.words?.some(isManualWord)) return next;
  for (const field of ['words', 'matched', 'suspect', 'unconfirmed', 'silentWords']) delete next[field];
  return next;
}

function placed(cue, at, first) {
  const count = wordCount(cue);
  const next = { ...cue, startSec: at(first), endSec: at(first + count) };
  if (!cue.words) return next;
  delete next.unconfirmed;
  delete next.silentWords;
  const words = lyricTokens(cue.text).map(({ w }, index) => (
    { w, startSec: at(first + index), endSec: at(first + index + 1), conf: 'interpolated' }));
  return { ...next, words, matched: 0, suspect: true };
}

/**
 * The line with only the words that start at or after `startSec` fitted in before it, or unchanged
 * when they do not fit or one was set by hand. The word before them ends earlier only if they need
 * the room.
 */
function fitTailBefore(cue, startSec) {
  const first = cue.words?.findIndex((word) => word.startSec >= startSec) ?? -1;
  if (first < 0) return cue;
  const tail = cue.words.slice(first);
  if (tail.some(isManualWord)) return cue;
  const kept = cue.words.slice(0, first);
  const last = kept.at(-1);
  let from = cue.startSec;
  if (last) {
    const needed = startSec - tail.length * MIN_FITTED_WORD_MS / 1000;
    from = isManualWord(last) ? last.endSec
      : Math.max(last.startSec + MIN_FITTED_WORD_MS / 1000, Math.min(last.endSec, needed));
  }
  const moved = shareRoom(tail, from, Math.min(startSec, from + tail.length * PLACED_WORD_MS / 1000));
  if (!moved) return cue;
  if (last && from < last.endSec) kept[kept.length - 1] = { ...last, endSec: round3(from) };
  const words = [...kept, ...moved];
  return {
    ...cue,
    words,
    endSec: cue.endSec > startSec ? moved.at(-1).endSec : cue.endSec,
    ...(cue.matched === undefined ? {} : { matched: words.filter(trusted).length / words.length }),
  };
}

/**
 * A start set by hand wins over the lines around it. A line without one that starts on the right
 * side keeps its times, except that words sung past a later hand-set start are fitted in before it.
 * A line that starts on the wrong side, or whose late words do not fit, is timed again between its
 * neighbours, or loses its start when its words do not fit there. Hand-set lines never move.
 */
export function settleAroundHandStarts(cues, { songEndSec = null } = {}) {
  const hand = cues.map(hasHandStart);
  const timed = cues.flatMap((cue, index) => (typeof cue.startSec === 'number' ? [index] : []));
  const floor = [];
  const ceiling = [];
  let bound = -Infinity;
  for (const index of timed) {
    floor[index] = bound;
    if (hand[index]) bound = Math.max(bound, cues[index].startSec);
  }
  bound = Infinity;
  for (const index of timed.toReversed()) {
    ceiling[index] = bound;
    if (hand[index]) bound = Math.min(bound, cues[index].startSec);
  }
  const startsRight = (index) => cues[index].startSec > floor[index] && cues[index].startSec < ceiling[index];
  const fitted = cues.map((cue, index) => (
    typeof cue.startSec === 'number' && !hand[index] && startsRight(index) ? fitTailBefore(cue, ceiling[index]) : cue));
  const crosses = (index) => !hand[index] && (!startsRight(index)
    || Boolean(fitted[index].words?.some((word) => word.startSec >= ceiling[index])));

  const out = [...fitted];
  for (let first = 0, end; first < timed.length; first = end) {
    end = first + 1;
    if (!crosses(timed[first])) continue;
    while (end < timed.length && crosses(timed[end])) end++;
    const run = timed.slice(first, end);
    for (const index of run) out[index] = withoutStart(cues[index]);
    // Words set by hand are never re-placed.
    const movable = run.filter((index) => !cues[index].words?.some(isManualWord));
    const need = movable.reduce((sum, index) => sum + wordCount(cues[index]), 0);
    if (!need) continue;
    const prev = fitted[timed[first - 1]];
    const next = fitted[timed[end]];
    const hi = next?.startSec ?? songEndSec ?? Infinity;
    let lo = 0;
    if (prev) {
      const count = wordCount(prev);
      // A line with no word times shares the room up to `hi` with the lines placed after it.
      const sung = prev.words?.length ? Math.max(...prev.words.map((word) => word.endSec))
        : prev.startSec + Math.min(count * PLACED_WORD_MS / 1000, (hi - prev.startSec) * count / (count + need));
      lo = Math.max(sung, prev.startSec + count * MIN_FITTED_WORD_MS / 1000);
    }
    const room = Math.round((hi - lo) * 1000);
    if (!(room >= need * MIN_FITTED_WORD_MS)) continue;
    const span = Math.min(room, need * PLACED_WORD_MS) / 1000;
    // Lines that only lead up to a hand start sit against it.
    const from = hand[timed[end]] && !hand[timed[first - 1]] ? hi - span : lo;
    const at = (word) => round3(from + span * word / need);
    let word = 0;
    for (const index of movable) {
      out[index] = placed(cues[index], at, word);
      word += wordCount(cues[index]);
    }
  }
  return out;
}

/**
 * Apply a `runLyricAlignment` result to `cues` (the list current when the run
 * ended). `cueId` re-aligns that line only. Returns `{ cues, silentWords }`.
 */
export function applyLyricAlignment(raw, cues, { cueId = null } = {}) {
  const { forcedWords, recognized, stemPcm, windowed, durationSec } = raw;
  const align = (entries) => {
    if (!forcedWords) return alignDirectorWords(entries, recognized).map((entry) => ({ ...entry, suspect: false }));
    return entries.map((entry, index) => {
      const words = forcedWords[index];
      return { ...entry, words, matched: words.length ? words.filter(word => word.conf === 'matched').length / words.length : 0, suspect: compressedWords(words) || words.some(word => !trusted(word)),
        startSec: entry.startSec ?? words[0]?.startSec ?? null,
        endSec: entry.endSec ?? words.at(-1)?.endSec ?? null };
    });
  };
  let nextCues;
  if (windowed) {
    const [aligned] = align([cues.find((entry) => entry.id === cueId)]);
    nextCues = cues.map((entry) => (entry.id === cueId ? { ...entry, ...aligned, id: entry.id } : entry));
  } else {
    const aligned = align(cues);
    nextCues = cueId ? cues.map((entry, index) => (entry.id === cueId ? aligned[index] : entry)) : aligned;
  }
  // CTC cannot anchor held oohs/ahs; re-time those runs from the stem energy.
  if (stemPcm && !cueId) nextCues = spreadVocableCues(nextCues, stemPcm, durationSec);
  if (stemPcm) {
    const extended = extendVoicedWordEnds(nextCues, stemPcm);
    nextCues = nextCues.map((entry, index) => !cueId || entry.id === cueId ? extended[index] : entry);
  }
  // A whole-song pass keeps hand-set words; a line asked for by id is replaced outright.
  if (!cueId) {
    const oldById = new Map(cues.map((entry) => [entry.id, entry]));
    nextCues = nextCues.map((entry) => {
      const old = oldById.get(entry.id);
      return keepHandStart(old, keepManualWords(old, entry));
    });
  }
  // Words placed where the vocal stem is silent are flagged on their line, not
  // refused: the caller needs the timings saved to hear and fix them.
  const silentWords = stemPcm ? findSilentWords(nextCues, stemPcm) : [];
  nextCues = nextCues.map((entry) => {
    const rest = { ...entry };
    delete rest.silentWords;
    // A line alignment just placed is no longer one the check could not hear.
    if (!cueId || entry.id === cueId) delete rest.unconfirmed;
    const indices = silentWords.filter((word) => word.cueId === entry.id).map((word) => word.wordIndex);
    return indices.length ? { ...rest, silentWords: indices } : rest;
  });
  return { cues: nextCues, silentWords };
}
