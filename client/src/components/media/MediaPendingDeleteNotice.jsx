/**
 * Status line for a delete waiting on the peer that owns a media row
 * (`item.pendingDelete`): it names where the delete waits and, given
 * `onCancel`, offers to withdraw it. Shared by MediaCard and MediaGalleryTile
 * so every view of a queued peer delete keeps the cancel control.
 */
export default function MediaPendingDeleteNotice({ item, peerName = null, onCancel, className = '' }) {
  if (!item?.pendingDelete) return null;
  return (
    <div className={`flex items-center justify-between gap-2 rounded border border-port-warning/40 bg-port-warning/10 pl-2 text-[11px] text-port-warning ${className}`}>
      <span role="status" className="min-w-0 break-words">Delete pending on {peerName || 'the owning machine'}</span>
      {onCancel && (
        <button
          type="button"
          onClick={() => onCancel(item)}
          className="min-h-[44px] shrink-0 px-2 rounded border border-port-warning/50 hover:bg-port-warning/20 focus:outline-hidden focus-visible:ring-1 focus-visible:ring-port-warning"
          aria-label="Cancel pending delete"
          title="Withdraw the delete waiting on the owning machine"
        >
          Cancel
        </button>
      )}
    </div>
  );
}
