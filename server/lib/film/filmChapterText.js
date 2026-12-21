/** A film's chapters as the description text YouTube turns into chapters. */
import { chaptersText, youtubeChapterSpans, MIN_CHAPTERS, MIN_CHAPTER_SEC } from '../chapterTimes.js';

/**
 * `{ text, reason }` from `filmScript(...).chapters`: `text` is `0:00 Title` lines, or '' with the `reason`
 * it cannot be used. Chapters with no shots have no time on the film and are left out.
 */
export function filmChapterText(chapters) {
  const spans = (chapters ?? [])
    .filter(chapter => chapter.shotCount > 0 && chapter.endSec > chapter.startSec)
    .map(chapter => ({ startSec: chapter.startSec, endSec: chapter.endSec, label: chapter.title }));
  const list = youtubeChapterSpans(spans);
  if (!list.length) return { text: '', reason: `YouTube needs at least ${MIN_CHAPTERS} chapters of ${MIN_CHAPTER_SEC} seconds or more.` };
  return { text: chaptersText(list), reason: null };
}
