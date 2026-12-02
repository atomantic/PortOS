import { useState } from 'react';
import { FileText, Maximize2, Minimize2 } from '../icons';
import MarkdownOutput from '../cos/MarkdownOutput';
import Modal from '../ui/Modal';
import { formatDateTime, formatCount, formatDateShort } from '../../utils/formatters';

// A briefing generated within a day is news; older ones are history context.
const BRIEFING_FRESH_MS = 24 * 60 * 60 * 1000;

export default function ReviewHistoryDisclosure({ briefing, pendingCount, partial }) {
  const [briefingFullscreen, setBriefingFullscreen] = useState(false);
  const showBriefing = Boolean(briefing);
  // A CoS briefing is dated by calendar day, which has no time to show and starts at local midnight.
  const briefingIsDayOnly = showBriefing && /^\d{4}-\d{2}-\d{2}$/.test(briefing.generatedAt);
  const briefingStart = showBriefing && new Date(briefingIsDayOnly ? `${briefing.generatedAt}T00:00:00` : briefing.generatedAt);
  const briefingIsFresh = showBriefing && Date.now() - briefingStart.getTime() < BRIEFING_FRESH_MS;
  const historySummary = showBriefing
    ? `Daily briefing · ${formatDateShort(briefing.generatedAt)}`
    : 'Actions summary';

  const renderBriefing = (fullscreen) => (
    <section
      className={`bg-port-card border border-port-border rounded-xl p-4 ${fullscreen ? 'h-full overflow-y-auto m-0 rounded-none' : 'mt-2'}`}
    >
      <div className="flex items-center justify-between gap-2 mb-2">
        <h2 className="text-sm font-semibold text-white flex items-center gap-2">
          <FileText size={16} className="text-gray-400" />
          Daily Briefing
        </h2>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-gray-400">
            {briefing.source} &middot; {briefingIsDayOnly ? formatDateShort(briefing.generatedAt) : formatDateTime(briefing.generatedAt)}
          </span>
          <button
            onClick={() => setBriefingFullscreen(prev => !prev)}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-white transition-colors rounded-md hover:bg-white/5"
            title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          >
            {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
      </div>
      <div className={`text-gray-400 text-sm overflow-y-auto ${fullscreen ? '' : 'max-h-[32rem]'}`}>
        <MarkdownOutput content={briefing.content} />
      </div>
    </section>
  );

  return (
    <details open={briefingIsFresh}>
      <summary className="text-xs text-port-text-muted">{historySummary}</summary>
      {pendingCount != null && (
        <p className="mt-2 text-sm text-port-text-muted">
          {partial ? 'At least ' : ''}{formatCount(pendingCount)} pending
        </p>
      )}
      {/* Stays mounted (hidden) in fullscreen so the Modal can return focus to this toggle. */}
      {showBriefing && <div hidden={briefingFullscreen}>{renderBriefing(false)}</div>}
      {/* Fullscreen is a <Modal>: portaled to <body>, focus-trapped, Esc-layered. */}
      <Modal
        open={showBriefing && briefingFullscreen}
        onClose={() => setBriefingFullscreen(false)}
        usePortal
        size="none"
        align="none"
        backdropClassName="bg-port-bg"
        panelClassName="w-full h-dvh"
        ariaLabel="Daily Briefing"
      >
        {showBriefing && renderBriefing(true)}
      </Modal>
    </details>
  );
}
