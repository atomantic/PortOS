/** Add a project bundle's video rows to the render history without replacing any. */
import { isDeepStrictEqual } from 'node:util';
import { HISTORY_UNCHANGED, mutateVideoHistory } from './history.js';

/** The prompt cap and length check every bundle importer applies to a saved row. */
export const importedVideoFields = source => ({
  prompt: typeof source.prompt === 'string' ? source.prompt.slice(0, 20000) : '',
  ...(Number.isFinite(source.durationSec) && source.durationSec >= 0 && source.durationSec <= 86400 ? { durationSec: source.durationSec } : {}),
});

/**
 * Adds a row that is not there, skips an equal one and throws `conflict()` on a different row with the same id,
 * writing nothing. With `oneRowPerFile`, a file that already has a row gets no second one, and a row that
 * `reusesFile` accepts takes that row even when they differ. Returns the row that now stands for each input.
 */
export async function addImportedVideoRows(rows, { conflict, oneRowPerFile = false, reusesFile = () => false }) {
  if (!rows.length) return [];
  let kept;
  await mutateVideoHistory(history => {
    let changed = false;
    kept = rows.map(row => {
      if (!reusesFile(row)) {
        const matches = history.filter(item => item?.id === row.id);
        if (matches.length > 1 || (matches.length && !isDeepStrictEqual(matches[0], row))) throw conflict();
        if (matches.length && !oneRowPerFile) return matches[0];
      }
      const sameFile = oneRowPerFile && history.find(item => item?.id && item.filename === row.filename);
      if (sameFile) return sameFile;
      if (history.some(item => item?.id === row.id)) throw conflict();
      history.push(row);
      changed = true;
      return row;
    });
    return changed ? history : HISTORY_UNCHANGED;
  }, { stampOrigin: false });
  return kept;
}
