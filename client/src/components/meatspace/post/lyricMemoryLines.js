import { parseLyricSheet } from '../../../../../server/lib/lyricMarkers.js';
import { normalizeRecall } from '../../../../../server/lib/post/postMemoryText.js';

/**
 * A lyric sheet as Memory Builder lines: the sung words exactly as written, without
 * `[tags]`, and '' where a section starts so chunks follow the sections. A sheet
 * with fewer than two sections keeps its own blank lines instead.
 */
export function lyricMemoryLines(lyrics) {
  const rows = String(lyrics || '').split(/\r?\n/).map((row) => {
    const { cues, markers } = parseLyricSheet(row);
    // The parser reads a leading `Word:` as a singer's name, so take the words from the sheet.
    const text = cues.length ? row.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    return {
      text: normalizeRecall(text) ? text : '',
      blank: !row.trim(),
      section: markers.some((marker) => marker.type === 'section'),
    };
  });
  const bySection = rows.filter((row) => row.section).length > 1;
  return rows.flatMap(({ text, blank, section }) => [
    ...((bySection ? section : blank) ? [''] : []),
    ...(text ? [text] : []),
  ]);
}
