import { useEffect, useRef, useState } from 'react';
import { lookupMediaUsages } from '../../services/apiMedia.js';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import InlineStatus from '../ui/InlineStatus.jsx';
import MediaDeleteConfirm from './MediaDeleteConfirm.jsx';

/**
 * The question behind a shot take's Delete, for Film and Music Video. It reads where the file is used when it opens, and
 * warns without blocking: `inUse` says this shot uses the take now, and any other place is listed. `isOwnUse(usage)`
 * leaves out the shot's own listing. `onDelete(options)` gets a promise for `{ force }`: the uses are read again on the
 * click, and `force` holds only while the person has seen every one, so a use added since still stops the delete.
 */
export default function TakeDeleteConfirm({ kind, assetId, name, inUse = false, isOwnUse, onDelete, onCancel }) {
  const [found, setFound] = useState(null);
  const ref = useRef(null);
  const key = `${kind}:${assetId}`;
  useEffect(() => {
    let active = true;
    setFound(null);
    lookupMediaUsages([key], { silent: true })
      .then(({ items }) => items[key] ?? [])
      .catch(() => 'unread')
      .then((usages) => { if (active) setFound(usages); });
    return () => { active = false; };
  }, [key]);
  const forceSeenUses = async () => {
    if (!found.length) return { force: false };
    const seen = new Set(found.map((usage) => JSON.stringify(usage)));
    const now = await lookupMediaUsages([key], { silent: true }).then(({ items }) => items[key] ?? []).catch(() => null);
    return { force: now !== null && now.every((usage) => seen.has(JSON.stringify(usage))) };
  };
  // A long strip of takes can leave the question below the fold.
  useEffect(() => { ref.current.scrollIntoView?.({ block: 'nearest' }); }, [found]);
  return (
    <div ref={ref} role="group" aria-label={`Delete ${name}`} className="max-h-[50dvh] w-full basis-full space-y-1 overflow-y-auto text-xs">
      <p className="break-words"><strong>{name}</strong>{inUse && <span className="text-port-warning"> is in use on this shot now.</span>}</p>
      {found === null ? <InlineStatus className="text-port-text-muted">Checking where it is used…</InlineStatus>
        : found === 'unread' ? (
          <InlineConfirmRow question="PortOS could not check where else this file is used. Delete it anyway?" confirmText="Delete anyway"
            onConfirm={() => { onCancel(); onDelete(Promise.resolve({ force: true })); }} onCancel={onCancel} />
        ) : (
          <MediaDeleteConfirm item={{ kind }} usages={found.filter((usage) => !isOwnUse(usage))}
            onDelete={() => onDelete(forceSeenUses())} onCancel={onCancel} />
        )}
    </div>
  );
}
