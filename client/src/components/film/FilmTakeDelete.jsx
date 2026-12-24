import { useState } from 'react';
import { Loader2, Trash2 } from '../icons';
import TakeDeleteConfirm from '../media/TakeDeleteConfirm.jsx';
import { filmTakeAssetId } from './filmTakes.js';

/** Delete for a saved film take: the file goes to the Trash and its TAKE notes leave the script. `onDelete(take, { force })` resolves when done. */
export default function FilmTakeDelete({ take, workId, shotId, inUse, onDelete, disabled = false, className = 'port-btn port-btn-danger' }) {
  const [asking, setAsking] = useState(null);
  const [deleting, setDeleting] = useState(null);
  if (!onDelete || !take?.filename || take.file) return null;
  const busy = deleting === take.filename;
  const remove = (options) => {
    setDeleting(take.filename);
    options.then((settled) => onDelete(take, settled)).finally(() => setDeleting(null));
  };
  return (
    <>
      <button type="button" className={className} disabled={disabled || deleting !== null} aria-expanded={asking === take.filename}
        title="Delete the file: it moves to the Trash and leaves this film"
        onClick={() => setAsking(asking === take.filename ? null : take.filename)}>
        {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Trash2 size={12} aria-hidden="true" />} {busy ? 'Deleting…' : 'Delete'}
      </button>
      {asking === take.filename && !disabled && (
        <TakeDeleteConfirm key={take.filename} kind={take.video ? 'video' : 'image'} assetId={filmTakeAssetId(take)} name={take.name} inUse={inUse}
          isOwnUse={(usage) => usage.source === 'film' && usage.id === workId && usage.role === `Shot ${shotId} take`}
          onDelete={remove} onCancel={() => setAsking(null)} />
      )}
    </>
  );
}
