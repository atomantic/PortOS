import Banner from '../../../ui/Banner';
import { SkeletonLines, SkeletonRegion } from '../../../ui/Skeleton';
import ConversationViewer from '../../ConversationViewer';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';

const STATE_ASIDE = 'bg-port-card border border-port-border rounded-lg p-4 flex flex-col w-full shadow-lg lg:sticky lg:top-4';

// Right-column reader: loading, inline edit, viewer, read error or not-found.
export default function MemoryDetailSidebar({
  fixedType, viewerLoading, viewerRecord, editPanel, detailError,
  onClose, onEdit, onSendToCatalog, onRetry,
}) {
  const swapRef = useSwapFocus(Boolean(editPanel));
  let body;
  if (viewerLoading) {
    body = (
      <aside aria-label="Loading entry" className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
        <SkeletonRegion label="Loading entry">
          <SkeletonLines tone="border" widths={['w-2/3', 'w-full', 'w-5/6', 'w-4/6']} gapClass="space-y-2.5" />
        </SkeletonRegion>
        <button onClick={onClose} className="block min-h-[44px] text-port-accent hover:underline">
          Back to entries
        </button>
      </aside>
    );
  } else if (viewerRecord && editPanel) {
    body = editPanel;
  } else if (viewerRecord) {
    body = (
      <ConversationViewer
        key={viewerRecord.id}
        record={viewerRecord}
        fillHeight={!fixedType}
        onClose={onClose}
        onEdit={onEdit}
        onSendToCatalog={onSendToCatalog}
      />
    );
  } else if (detailError) {
    body = (
      <aside aria-label="Preview failed to load" className={STATE_ASIDE}>
        <Banner tone="error" title="Couldn't load this entry">
          {detailError.message || 'The read failed.'}
          <button onClick={onRetry} className="block min-h-[44px] text-port-accent hover:underline">
            Retry
          </button>
          <button onClick={onClose} className="block min-h-[44px] text-port-accent hover:underline">
            Back to entries
          </button>
        </Banner>
      </aside>
    );
  } else {
    body = (
      <aside aria-label="Preview not found" className={STATE_ASIDE}>
        <Banner tone="warning" title="Entry not found">
          This entry may have been deleted, archived, or could not be loaded.
          <button onClick={onClose} className="block min-h-[44px] text-port-accent hover:underline">
            Back to entries
          </button>
        </Banner>
      </aside>
    );
  }
  return (
    <div ref={swapRef} role="group" aria-label="Open entry" className={`w-full lg:w-[480px] xl:w-[560px] 2xl:w-[640px] shrink-0 ${fixedType ? '' : 'h-full min-h-0 overflow-y-auto'}`}>
      {body}
    </div>
  );
}
