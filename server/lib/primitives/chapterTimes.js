/**
 * YouTube chapter text shared by Music Video's publish kit and Film's chapter copy.
 *
 * YouTube only turns a description's timestamps into chapters when the first is 0:00,
 * there are at least three, and each runs at least 10 seconds.
 */
export const MIN_CHAPTER_SEC = 10;
export const MIN_CHAPTERS = 3;

/** `m:ss`, or `h:mm:ss` from an hour up. */
export function formatChapterTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** One `0:00 Title` line per `{ startSec, label }`. */
export const chaptersText = (chapters) => chapters.map((c) => `${formatChapterTime(c.startSec)} ${c.label}`).join('\n');

/**
 * `{ startSec, endSec, label }` spans as YouTube chapters: spans shorter than 10 s fold into the one
 * before (a short opener folds forward) and the first starts at 0:00. Empty when fewer than three remain.
 */
export function youtubeChapterSpans(spans) {
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.endSec - span.startSec < MIN_CHAPTER_SEC) last.endSec = span.endSec;
    else merged.push({ ...span });
  }
  if (merged.length > 1 && merged[0].endSec - merged[0].startSec < MIN_CHAPTER_SEC) {
    merged[1].startSec = merged[0].startSec;
    merged.shift();
  }
  if (merged.length < MIN_CHAPTERS) return [];
  merged[0].startSec = 0;
  return merged.map(({ startSec, label }) => ({ startSec, label }));
}
