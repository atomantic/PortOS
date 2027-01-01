// Holds the 3D blocking half of a shot split until the script that has the new shot is saved: the server refuses blocking
// for a shot its saved script does not have, or that was sent against an older script.

import { useCallback, useEffect, useRef } from 'react';
import { filmScript, stableFilmShotIds } from '../../../lib/filmScript.js';
import { splitFilmPrevizShot } from '../../../../../server/lib/film/filmPreviz.js';
import { fieldChanges, restoreChanges } from './settingChanges.js';

const shotIds = (text) => stableFilmShotIds(filmScript(text).scenes);

/** The blocking before the splits. A new shot's entry goes whole or stays whole: part of one is not valid blocking. */
function undoSplits(previz, splits, changes) {
  const shots = restoreChanges(previz.shots, changes, 'undo');
  if (shots === previz.shots) return previz;
  for (const { toId } of splits) if (Object.hasOwn(shots, toId)) shots[toId] = previz.shots[toId];
  return { ...previz, shots };
}

/**
 * Returns `hold(edit)` for an edit `{ splits: [{ fromId, toId, ratio }] }` the script just made, undid or made again. Once
 * the text on screen and the saved text agree on the new shots, their blocking follows: split when they are there, put back
 * when they are gone. A split whose shots left the script before a save never reaches the blocking.
 */
export default function useHeldBlocking({ draft, draftId, previz }) {
  const { body, savedBody, saving, switchingDraft } = draft;
  const waiting = useRef([]);
  // What each split changed, once it did.
  const carried = useRef(new WeakMap());
  useEffect(() => () => { waiting.current = []; }, [draftId]);
  useEffect(() => {
    if (!waiting.current.length || saving || switchingDraft) return;
    const shown = shotIds(body);
    const saved = body === savedBody ? shown : shotIds(savedBody);
    waiting.current = waiting.current.filter((edit) => {
      if (edit.splits.some(({ toId }) => shown.has(toId) !== saved.has(toId))) return true;
      const splits = edit.splits.filter(({ toId }) => saved.has(toId));
      const changes = carried.current.get(edit);
      if (splits.length && !changes) {
        previz.commit((current) => {
          const next = splits.reduce((state, { fromId, toId, ratio }) => splitFilmPrevizShot(state, fromId, toId, ratio), current);
          carried.current.set(edit, fieldChanges(current.shots, next.shots));
          return next;
        });
      } else if (!splits.length && changes) {
        carried.current.delete(edit);
        previz.commit((current) => undoSplits(current, edit.splits, changes));
      }
      return false;
    });
  }, [body, savedBody, saving, switchingDraft, draftId]);
  return useCallback((edit) => {
    if (!waiting.current.includes(edit)) waiting.current.push(edit);
  }, []);
}
