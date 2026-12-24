// Deletes a film take's file from the media library and takes it out of the script.
import { useEffect, useRef } from 'react';
import { useMediaDelete } from '../../hooks/useMediaDelete.js';
import useMounted from '../../hooks/useMounted.js';
import { filmScript, removeFilmTakes } from '../../lib/filmScript.js';
import { filmTakeAssetId } from './filmTakes.js';

const NO_ROWS = Object.freeze([]);
const ignorePending = () => {};

/**
 * Returns `(take, { force }) => Promise`. The deleted file leaves every shot that lists it, with no undo entry, because
 * undoing would list a missing file. A script with no unsaved edits is saved again, so the saved one stops naming the
 * file; with unsaved edits, saving stays the director's choice. A delete still waiting for the owning machine keeps the take.
 */
export default function useFilmTakeDelete({ body, dirty, onChange, onSave, setTakes, posterFile, onSetPoster }) {
  const mounted = useMounted();
  const latest = useRef({});
  latest.current = { body, dirty, onChange, posterFile, onSetPoster };
  const saveWhen = useRef(null);
  useEffect(() => {
    const due = saveWhen.current === body;
    saveWhen.current = null;
    if (due) onSave();
  }, [body, onSave]);
  const { deleteItem } = useMediaDelete({
    rows: NO_ROWS, onPending: ignorePending, notifyOnDelete: true,
    onRemoved: ({ filename, src }) => {
      if (!mounted.current) return;
      const now = latest.current;
      const next = removeFilmTakes(now.body, filmScript(now.body).scenes.flatMap((shot) => shot.takes).filter((take) => take.filename === filename));
      if (next !== now.body) {
        if (!now.dirty) saveWhen.current = next;
        now.onChange(next);
      }
      setTakes((prev) => Object.fromEntries(Object.entries(prev).map(([id, list]) => [id, list.filter((item) => item.src !== src)])));
      if (now.posterFile === filename) now.onSetPoster?.('');
    },
  });
  return (take, options) => deleteItem({ kind: take.video ? 'video' : 'image', id: filmTakeAssetId(take), filename: take.filename, src: take.src }, options);
}
