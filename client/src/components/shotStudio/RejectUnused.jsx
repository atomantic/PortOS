import { useState } from 'react';
import { Loader2, X } from '../icons';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const BTN = 'inline-flex min-h-[44px] items-center gap-1 rounded px-2 py-1 text-xs disabled:opacity-50 pointer-fine:sm:min-h-0';

/**
 * Finalize a shot's takes: one tap, then a confirm, rejects the `count` takes that are not in use. That is
 * not a bad mark: the files stay and any of them can be brought back. While `saving`, the button says so.
 */
export default function RejectUnused({ count, saving = false, busy = false, onReject, title }) {
  const [confirming, setConfirming] = useState(false);
  const swapRef = useSwapFocus(confirming);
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
          <button type="button" disabled={busy} onClick={() => { setConfirming(false); onReject(); }}
            className={`${BTN} bg-port-error/20 text-port-error`}>
            <X size={12} aria-hidden="true" /> Reject {count}
          </button>
          <button ref={swapRef} type="button" onClick={() => setConfirming(false)} className={`${BTN} border border-port-border`}>Cancel</button>
        </>
      ) : (
        <button ref={swapRef} type="button" disabled={busy} onClick={() => setConfirming(true)}
          className={`${BTN} border border-port-border`} title={title}>
          <X size={12} aria-hidden="true" /> Reject unused ({count})
        </button>
      )}
    </div>
  );
}
