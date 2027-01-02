// "Review export" for one rendered export, with its latest review's open-item count, opening the shared review panel.
import { useEffect, useState } from 'react';
import { listExportReviews } from '../../services/apiExportReview.js';
import ExportReviewPanel from './ExportReviewPanel.jsx';

const badgeOf = (review) => ({
  reviewId: review.id, state: review.state, total: review.summary.total, observed: review.summary.observed,
  unresolved: review.summary.unresolved.length, partial: review.summary.partial,
});

/**
 * `badge` is the latest review's summary when the caller already has it (the Film cut list); without
 * it the button reads the export's reviews once. Opening the panel starts a review only on a click.
 */
export default function ExportReviewButton({ historyId, title, badge: givenBadge, className = 'port-btn port-btn-secondary' }) {
  const [open, setOpen] = useState(false);
  const [badge, setBadge] = useState(givenBadge ?? null);
  useEffect(() => { if (givenBadge !== undefined) setBadge(givenBadge); }, [givenBadge]);
  useEffect(() => {
    if (givenBadge !== undefined || !historyId) return undefined;
    let live = true;
    listExportReviews(historyId, { silent: true })
      .then(([latest]) => { if (live) setBadge(latest ? badgeOf(latest) : null); })
      .catch(() => {});
    return () => { live = false; };
  }, [historyId, givenBadge]);

  const status = !badge ? null
    : badge.state !== 'current' ? `Review ${badge.state}`
      : badge.unresolved ? `${badge.unresolved} to check${badge.partial ? ' · partial' : ''}` : 'All observed';
  return (
    <>
      <button type="button" className={className} aria-label={`Review export ${title}${status ? ` (${status})` : ''}`} onClick={() => setOpen(true)}>
        Review export{status && <span className={`ml-1 ${badge.unresolved || badge.state !== 'current' ? 'text-port-warning' : 'text-port-success'}`}>({status})</span>}
      </button>
      {open && <ExportReviewPanel open onClose={() => setOpen(false)} historyId={historyId} title={title} onReviewChange={(review) => setBadge(badgeOf(review))} />}
    </>
  );
}
