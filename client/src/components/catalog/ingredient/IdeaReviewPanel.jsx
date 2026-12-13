import { useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { getNavPageForPath } from '../../../../../server/lib/navManifest.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { getCatalogIdeaReview, queueCatalogIdeaReview, saveCatalogIdeaRating } from '../../../services/apiCatalog';

// Provider and runtime changes can release a queued assessment that waits on them.
const REVIEW_EVENTS = ['catalog:idea-review-changed', 'providers:changed'];
const PREREQUISITES = {
  provider: { path: '/ai/presets', fallback: 'Providers', text: 'Waiting for the Splash / Inkling 2 Mini API preset. Enable it in' },
  runtime: { path: '/models/llms-runtimes', fallback: 'Runtimes', text: 'Waiting for Splash to serve Inkling 2 Mini. Start it in' },
};

function PrerequisiteNotice({ kind }) {
  const prerequisite = PREREQUISITES[kind];
  if (!prerequisite) return null;
  return <p>
    {prerequisite.text}{' '}
    <Link to={prerequisite.path} className="text-port-accent hover:underline">
      {getNavPageForPath(prerequisite.path)?.breadcrumb || prerequisite.fallback}
    </Link>.
  </p>;
}

// Drop draft fields that now match the saved review, so only real edits stay unsaved.
const pruneDraft = (draft, review) => {
  const kept = Object.entries(draft).filter(([field, value]) => value !== review[field]);
  return kept.length === Object.keys(draft).length ? draft : Object.fromEntries(kept);
};

/**
 * `revision` changes when the idea's saved text changes, so a shown assessment is revalidated.
 * `draft` holds only the rating/readiness fields the owner changed; the editor owns it so it
 * survives tab switches and counts toward the unsaved-changes guard.
 */
export default function IdeaReviewPanel({ id, revision, draft, onDraftChange }) {
  const ratingId = useId();
  const [actionError, setActionError] = useState(null);
  const [pending, setPending] = useState(false);
  const queuedRef = useRef(false);
  const { data: review, error: loadError, refetch, updateData } = useSocketResource(
    ({ signal }) => getCatalogIdeaReview(id, { silent: true, signal }),
    {
      events: REVIEW_EVENTS, resourceKey: id,
      matchesEvent: (payload, event) => event === 'providers:changed' ? queuedRef.current : payload?.id === id,
    },
  );
  queuedRef.current = review?.status === 'queued';

  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    refetch();
  }, [revision, refetch]);

  useEffect(() => {
    if (review) onDraftChange(previous => pruneDraft(previous, review));
  }, [review, onDraftChange]);

  const rating = 'rating' in draft ? draft.rating : review?.rating ?? null;
  const ready = 'ready' in draft ? draft.ready : review?.ready ?? false;
  const changes = review ? pruneDraft(draft, review) : {};
  const editDraft = (field, value) => onDraftChange(previous => pruneDraft({ ...previous, [field]: value }, review));

  async function act(action, { clearsDraft = false } = {}) {
    setPending(true);
    setActionError(null);
    try {
      updateData(await action());
      if (clearsDraft) onDraftChange({});
    } catch (err) {
      setActionError({ message: err.message, code: err.code });
    } finally {
      setPending(false);
      // The worker may have settled while this request was in flight; reconcile after it.
      refetch();
    }
  }

  const error = actionError?.message ?? (!review && loadError ? loadError.message : null);
  return <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
    <h2 className="font-semibold">Idea review</h2>
    {error && <div role="alert" className="space-y-1">
      <p>{error}</p>
      {actionError?.code === 'INKLING_PROVIDER_UNAVAILABLE' && <PrerequisiteNotice kind="provider" />}
    </div>}
    {!review ? (loadError ? <button type="button" className="bg-port-bg border border-port-border rounded px-3 py-1"
      onClick={refetch}>Retry</button>
      : <p>Loading idea review…</p>) : <>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={ratingId}>Your rating</label>
        <select id={ratingId} className="bg-port-bg border border-port-border rounded px-2 py-1"
          value={rating ?? ''} disabled={pending} onChange={event => editDraft('rating', event.target.value ? Number(event.target.value) : null)}>
          <option value="">Not rated</option>
          {[1, 2, 3, 4, 5].map(score => <option value={score} key={score}>{score} / 5</option>)}
        </select>
        <label className="flex items-center gap-2"><input type="checkbox" checked={ready} disabled={pending}
          onChange={event => editDraft('ready', event.target.checked)} /> Ready for development</label>
        <button type="button" className="bg-port-bg border border-port-border rounded px-3 py-1 disabled:opacity-50"
          disabled={pending || !Object.keys(changes).length}
          onClick={() => act(() => saveCatalogIdeaRating(id, changes, { silent: true }), { clearsDraft: true })}>
          Save rating
        </button>
      </div>
      <div className="border-t border-port-border pt-3 space-y-2">
        <h3 className="font-medium">Local Inkling assessment</h3>
        {review.status === 'queued' ? <div role="status" className="space-y-1">
          <p>Queued. Inkling assesses the last saved text when the local model is available.</p>
          <PrerequisiteNotice kind={review.waitingFor} />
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
