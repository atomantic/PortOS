/**
 * Hand-set lyric word times (`conf: 'manual'`, #24699): one browser-safe merge rule.
 *
 * The server (Align words, the sheet check) and the client (accepting checked
 * times) share it, so a director's timing is never overwritten.
 */

export const isManualWord = (word) => word?.conf === 'manual';

/** True when the line has words and the director set every one by hand. */
export const isHandTimedLine = (cue) => Array.isArray(cue?.words) && cue.words.length > 0 && cue.words.every(isManualWord);

/**
 * Merge machine `fresh` word times into a line's `kept` words: each manual word
 * keeps its times, the rest take the fresh ones. Neighbours of a hand-set word
 * give way to it (no overlap, never inverted). Both lists must be the same
 * length; otherwise `fresh` is returned unchanged.
 */
export function mergeManualWords(kept, fresh) {
  if (!Array.isArray(kept) || !Array.isArray(fresh) || kept.length !== fresh.length) return fresh;
  const words = fresh.map((word, index) => (isManualWord(kept[index]) ? kept[index] : { ...word }));
  for (let i = 1; i < words.length; i++) {
    if (!isManualWord(words[i])) words[i].startSec = Math.max(words[i].startSec, words[i - 1].endSec);
  }
  for (let i = words.length - 2; i >= 0; i--) {
    if (!isManualWord(words[i])) words[i].endSec = Math.min(words[i].endSec, words[i + 1].startSec);
  }
  for (const word of words) if (!isManualWord(word)) word.endSec = Math.max(word.endSec, word.startSec);
  return words;
}
