import { useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { getNavPageForPath } from '../../../../../server/lib/navManifest.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { getCatalogIdeaReview, queueCatalogIdeaReview, saveCatalogIdeaRating } from '../../../services/apiCatalog';

const REVIEW_EVENTS = ['catalog:idea-review-changed'];
const RUNTIMES_PATH = '/models/llms-runtimes';

// `revision` changes when the idea's saved text changes, so a shown assessment is revalidated.
export default function IdeaReviewPanel({ id, revision }) {
  const ratingId = useId();
  // Unsaved rating/readiness edits; null until the owner changes a control.
  const [draft, setDraft] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [pending, setPending] = useState(false);
  const { data: review, error: loadError, refetch, updateData } = useSocketResource(
    ({ signal }) => getCatalogIdeaReview(id, { silent: true, signal }),
    { events: REVIEW_EVENTS, resourceKey: id, matchesEvent: event => event?.id === id },
  );

  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    refetch();
  }, [revision, refetch]);

  const rating = draft ? draft.rating : review?.rating ?? null;
  const ready = draft ? draft.ready : review?.ready ?? false;
  const editDraft = change => setDraft({ rating, ready, ...change });

  async function act(action, { keepsDraft = true } = {}) {
    setPending(true);
    setActionError(null);
    try {
      updateData(await action());
      if (!keepsDraft) setDraft(null);
    } catch (err) {
      setActionError(err.message);
    } finally {
      setPending(false);
      // The worker may have settled while this request was in flight; reconcile after it.
      refetch();
    }
  }

  const error = actionError ?? (!review && loadError ? loadError.message : null);
  return <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
    <h2 className="font-semibold">Idea review</h2>
    {error && <p role="alert">{error}</p>}
    {!review ? (loadError ? <button type="button" className="bg-port-bg border border-port-border rounded px-3 py-1"
      onClick={refetch}>Retry</button>
      : <p>Loading idea review…</p>) : <>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={ratingId}>Your rating</label>
        <select id={ratingId} className="bg-port-bg border border-port-border rounded px-2 py-1"
          value={rating ?? ''} disabled={pending} onChange={event => editDraft({ rating: event.target.value ? Number(event.target.value) : null })}>
          <option value="">Not rated</option>
          {[1, 2, 3, 4, 5].map(score => <option value={score} key={score}>{score} / 5</option>)}
        </select>
        <label className="flex items-center gap-2"><input type="checkbox" checked={ready} disabled={pending}
          onChange={event => editDraft({ ready: event.target.checked })} /> Ready for development</label>
        <button type="button" className="bg-port-bg border border-port-border rounded px-3 py-1 disabled:opacity-50"
          disabled={pending || (rating === review.rating && ready === review.ready)}
          onClick={() => act(() => saveCatalogIdeaRating(id, { rating, ready }, { silent: true }), { keepsDraft: false })}>
          Save rating
        </button>
      </div>
      <div className="border-t border-port-border pt-3 space-y-2">
        <h3 className="font-medium">Local Inkling assessment</h3>
        {review.status === 'queued' ? <div role="status" className="space-y-1">
          <p>Queued. Inkling assesses the last saved text when the local model is available.</p>
          {review.waitingForInkling && <p>
            Waiting for Splash to serve Inkling 2 Mini. Start it in{' '}
            <Link to={RUNTIMES_PATH} className="text-port-accent hover:underline">
              {getNavPageForPath(RUNTIMES_PATH)?.breadcrumb || 'Runtimes'}
            </Link>.
          </p>}
        </div> : <>
          {review.status === 'stale' && <p>The idea changed. Request a new assessment.</p>}
          {review.status === 'failed' && <p>Inkling couldn’t assess this idea. Check that Splash is running, then retry.</p>}
          {review.status === 'reviewed' && review.assessment ? <div className="space-y-1">
            <p>{review.assessment.score} / 5 · {review.assessment.ready ? 'Suggests developing' : 'Suggests holding'}</p>
            <p>{review.assessment.rationale}</p>
            <p><strong>Next step:</strong> {review.assessment.nextStep}</p>
          </div> : <button type="button" className="bg-port-bg border border-port-border rounded px-3 py-1 disabled:opacity-50"
            disabled={pending} onClick={() => act(() => queueCatalogIdeaReview(id, { silent: true }))}>
            Queue local assessment
          </button>}
        </>}
      </div>
    </>}
  </section>;
}
