// Keeps the settings a script edit changed in step with the script that reaches the disk.
//
// Finishing and sound save at once while the script can wait, so discarding the script has to take them back. 3D blocking
// goes the other way: the server refuses blocking for a shot its saved script does not have, or that was sent against an
// older script, so it waits until the script is saved and no other save of it is due.

import { useCallback, useEffect, useRef } from 'react';
import { filmScript, stableFilmShotIds } from '../../../lib/filmScript.js';
import { moveBlocking } from './blockingSplits.js';

/**
 * `track(settings, redo, text)` notes that an edit was made or made again (`redo`), or undone, and left the script as
 * `text`. `revert(savedText)` is for dropping the unsaved script: it takes back, through `applySettings(settings, redo)`,
 * every change the saved script does not have. `savedText` is that script when it was just read, for a save that reached
 * the server although its answer did not reach this page.
 */
export default function useUnsavedSettings({ draft, autosaving, previz, applySettings }) {
  const { body, savedBody, saving, switchingDraft } = draft;
  // Edits whose text is not saved yet, oldest first, and the texts sent since then, each with the edits it covers.
  const unsaved = useRef([]);
  const sends = useRef([]);
  const sending = useRef(false);
  // Blocking moves whose script is saved, and what each split changed once it was carried.
  const ready = useRef([]);
  const carried = useRef(new WeakMap());
  // The newest script known to be saved. After a reload it can be ahead of `savedBody`.
  const savedScript = useRef(savedBody);

  const savedCount = (text) => Math.max(
    sends.current.findLast((sent) => sent.text === text)?.count ?? 0,
    unsaved.current.findLastIndex((edit) => edit.text === text) + 1,
  );
  // Takes the first `count` edits off the list: `text` is saved and has them.
  const land = (count, text) => {
    const landed = unsaved.current.splice(0, count).filter(({ settings }) => settings.blocking);
    sends.current = [];
    if (!landed.length) return;
    const ids = stableFilmShotIds(filmScript(text).scenes);
    for (const { settings: { blocking }, redo } of landed) {
      const last = ready.current.at(-1);
      if (last?.blocking === blocking && last.redo !== redo) { ready.current.pop(); continue; }
      // `text` can lack a new shot: the split was undone, or the shot typed away, before the save. The move is listed even
      // with no split left, so that its undo cancels it here and not a later redo.
      const splits = redo ? blocking.splits.filter(({ toId }) => ids.has(toId)) : blocking.splits;
      ready.current.push({ blocking, splits, redo });
    }
  };
  const carry = () => {
    const moves = ready.current;
    if (!moves.length) return;
    ready.current = [];
    // A later save can have removed a new shot again (a merge), and the server refuses blocking for a shot it does not have.
    const ids = stableFilmShotIds(filmScript(savedScript.current).scenes);
    previz.commit((current) => moves.reduce((state, { blocking, splits: all, redo }) => {
      const splits = redo ? all.filter(({ toId }) => ids.has(toId)) : all;
      if (!splits.length) return state;
      const next = moveBlocking(state, splits, redo, carried.current.get(blocking) ?? null);
      if (next.changes) carried.current.set(blocking, next.changes);
      return next.previz;
    }, current));
  };

  useEffect(() => { savedScript.current = savedBody; }, [savedBody]);

  useEffect(() => {
    if (saving) {
      if (!sending.current) sends.current.push({ text: body, count: unsaved.current.length });
      sending.current = true;
      return;
    }
    sending.current = false;
    const count = body === savedBody ? unsaved.current.length : savedCount(savedBody);
    if (count || body === savedBody) land(count, savedBody);
    if (!autosaving && !switchingDraft) carry();
  }, [body, savedBody, saving, switchingDraft, autosaving]);

  return {
    track: useCallback((settings, redo, text) => { unsaved.current.push({ settings, redo, text }); }, []),
    revert:(savedText = null) => {
      if (savedText !== null) savedScript.current = savedText;
      land(savedText === null ? 0 : savedCount(savedText), savedText);
      const dropped = unsaved.current.splice(0).reverse();
      for (const { settings, redo } of dropped) applySettings(settings, !redo);
    },
  };
}
