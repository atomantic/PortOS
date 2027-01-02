// Deletes a film take's file from the media library and takes it out of the script.
import { useRef } from 'react';
import { useMediaDelete } from '../../hooks/useMediaDelete.js';
import useMounted from '../../hooks/useMounted.js';
import { filmScript, removeFilmTakes } from '../../lib/filmScript.js';
import { filmTakeAssetId } from './filmTakes.js';

const NO_ROWS = Object.freeze([]);
const ignorePending = () => {};

/** The script `body` with no take of the file `filename`. */
export const withoutTakeFile = (body, filename) => removeFilmTakes(body, filmScript(body).scenes.flatMap((shot) => shot.takes).filter((take) => take.filename === filename));

/**
 * Returns `(take, { force }) => Promise`. The deleted file leaves every shot that lists it through
 * `onDropDeleted(body, filename)`, which allows no undo of it, because undoing would list a missing file. A delete still waiting for the owning machine keeps the take.
 */
export default function useFilmTakeDelete({ body, onDropDeleted, setTakes, posterFile, onSetPoster }) {
  const mounted = useMounted();
  const latest = useRef({});
  latest.current = { body, onDropDeleted, posterFile, onSetPoster };
  const { deleteItem } = useMediaDelete({
    rows: NO_ROWS, onPending: ignorePending, notifyOnDelete: true,
    onRemoved: ({ filename, src }) => {
      if (!mounted.current) return;
      const now = latest.current;
      const next = withoutTakeFile(now.body, filename);
      if (next !== now.body) now.onDropDeleted(next, filename);
      setTakes((prev) => Object.fromEntries(Object.entries(prev).map(([id, list]) => [id, list.filter((item) => item.src !== src)])));
      if (now.posterFile === filename) now.onSetPoster?.('');
    },
  });
  return (take, options) => deleteItem({ kind: take.video ? 'video' : 'image', id: filmTakeAssetId(take), filename: take.filename, src: take.src }, options);
}
