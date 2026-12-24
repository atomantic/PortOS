import { useState } from 'react';
import { Loader2, X } from '../../icons';
import { takeControl, TAKE_SLOT } from '../../../lib/musicVideoTakes.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const BTN = 'inline-flex min-h-[44px] items-center gap-1 rounded px-2 py-1 text-xs disabled:opacity-50 pointer-fine:sm:min-h-0';

/** How many of a shot's takes are neither its selected frame, end frame nor clip, nor already rejected. */
export const unusedTakeCount = (scene) => (Array.isArray(scene?.takes) ? scene.takes : [])
  .filter((take) => take?.takeId && TAKE_SLOT[take.kind] && take.status !== 'rejected' && scene[TAKE_SLOT[take.kind]] !== take.assetId).length;

/**
 * Finalize a shot's takes: one tap, then a confirm, rejects every take that is
 * not in use from this shot. That is not a bad mark: the files stay, other
 * shots can still swap them in, and Use or Restore brings any back.
 * `pending` (useMusicVideoTakes): while its request waits on the reply the button says so and stays disabled.
 */
export default function SceneRejectUnused({ scene, busy = false, pending = null, onReject }) {
  const [confirming, setConfirming] = useState(false);
  const swapRef = useSwapFocus(confirming);
  const count = unusedTakeCount(scene);
  const saving = Boolean(pending?.has(takeControl.rejectUnused(scene)));
  if (!count || !onReject) return null;
  const takes = `${count} unused take${count === 1 ? '' : 's'}`;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {saving ? (
        <button type="button" disabled aria-busy="true" className={`${BTN} border border-port-border`}>
          <Loader2 size={12} className="animate-spin" aria-hidden="true" /> Rejecting {takes}…
        </button>
      ) : confirming ? (
        <>
          <span className="text-port-text-muted">Reject {takes} from this shot? Other shots can still use them.</span>
          <button type="button" disabled={busy} onClick={() => { setConfirming(false); onReject(scene); }}
            className={`${BTN} bg-port-error/20 text-port-error`}>
            <X size={12} aria-hidden="true" /> Reject {count}
          </button>
          <button ref={swapRef} type="button" onClick={() => setConfirming(false)} className={`${BTN} border border-port-border`}>Cancel</button>
        </>
      ) : (
        <button ref={swapRef} type="button" disabled={busy} onClick={() => setConfirming(true)}
          className={`${BTN} border border-port-border`} title="Keep only the frames and clip in use on this shot; the rest stay available to other shots">
          <X size={12} aria-hidden="true" /> Reject unused ({count})
        </button>
      )}
    </div>
  );
}
