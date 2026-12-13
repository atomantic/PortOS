import { useEffect, useId, useState } from 'react';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { getCatalogIdeaReview, queueCatalogIdeaReview, saveCatalogIdeaRating } from '../../../services/apiCatalog';

export default function IdeaReviewPanel({ id }) {
  const ratingId = useId();
  const [review, setReview] = useState(null);
  const [rating, setRating] = useState(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [pending, setPending] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    getCatalogIdeaReview(id, { silent: true, signal: controller.signal }).then(data => {
      if (!alive) return;
      setReview(data);
      setRating(data.rating);
      setReady(data.ready);
    }).catch(err => { if (alive) setError(err.message); });
    return () => { alive = false; controller.abort(); };
  }, [id, reload]);

  const isQueued = review?.status === 'queued';
  function refreshAssessment() {
    getCatalogIdeaReview(id, { silent: true })
      .then(data => setReview(previous => previous && { ...previous, status: data.status, assessment: data.assessment }))
      .catch(err => setError(err.message));
  }
  useSocketEvent('catalog:idea-review-changed', event => {
    if (event?.id === id) refreshAssessment();
  }, { reconcile: refreshAssessment });

  async function act(action) {
    setPending(true);
    setError(null);
    try {
      setReview(await action());
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(false);
    }
  }

  return <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
    <h2 className="font-semibold">Idea review</h2>
    {error && <p role="alert">{error}</p>}
    {!review ? (error ? <button type="button" onClick={() => { setError(null); setReload(n => n + 1); }}>Retry</button>
      : <p>Loading idea review…</p>) : <>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={ratingId}>Your rating</label>
        <select id={ratingId} className="bg-port-bg border border-port-border rounded px-2 py-1"
          value={rating ?? ''} disabled={pending} onChange={event => setRating(event.target.value ? Number(event.target.value) : null)}>
          <option value="">Not rated</option>
          {[1, 2, 3, 4, 5].map(score => <option value={score} key={score}>{score} / 5</option>)}
        </select>
        <label className="flex items-center gap-2"><input type="checkbox" checked={ready} disabled={pending}
          onChange={event => setReady(event.target.checked)} /> Ready for development</label>
        <button type="button" className="bg-port-bg border border-port-border rounded px-3 py-1 disabled:opacity-50"
          disabled={pending || (rating === review.rating && ready === review.ready)}
          onClick={() => act(() => saveCatalogIdeaRating(id, { rating, ready }, { silent: true }))}>
          Save rating
        </button>
      </div>
      <div className="border-t border-port-border pt-3 space-y-2">
        <h3 className="font-medium">Local Inkling assessment</h3>
        {isQueued ? <p role="status">Queued. Inkling assesses the last saved text when the local model is available.</p> : <>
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
