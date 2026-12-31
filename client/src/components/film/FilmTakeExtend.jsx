import { useState } from 'react';
import TakeExtend, { useTakeExtendModel } from '../shotStudio/TakeExtend.jsx';
import { filmTakeAssetId } from './filmTakes.js';

/**
 * "Extend this clip" on a saved Film clip take, when its model can extend. The result is filed on the shot as
 * another take. `blocked` says why the saved script cannot be named yet; `onQueued` receives the queued jobs.
 */
export default function FilmTakeExtend({ workId, draftId, shotId, take, busy = false, blocked = '', onQueued = null, open: openProp, onOpenChange, hideTrigger = false }) {
  const assetId = filmTakeAssetId(take);
  const model = useTakeExtendModel(assetId);
  const [innerOpen, setInnerOpen] = useState(false);
  const open = openProp ?? innerOpen;
  const setOpen = (next) => {
    if (onOpenChange) onOpenChange(next);
    else setInnerOpen(next);
  };
  if (!model) return null;
  return (
    <div className={open ? 'min-w-0 basis-full' : 'flex flex-wrap items-center gap-1.5'}>
      <TakeExtend assetId={assetId} owner="filmShot" target={{ workId, draftId, shotId }}
        open={open} onOpenChange={setOpen} hideTrigger={hideTrigger} busy={busy || Boolean(blocked)}
        triggerClassName="port-studio-btn" triggerTitle="The result is a new take. The take in the cut does not change."
        onQueued={({ jobId }) => onQueued?.([{ jobId, shotId, extension: true }])} />
      {blocked && !open && <span className="text-[11px] text-port-text-muted">{blocked}</span>}
    </div>
  );
}
