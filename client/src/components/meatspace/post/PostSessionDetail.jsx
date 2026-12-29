import { useState, useEffect } from 'react';
import { ArrowLeft, ArrowRight, AlertCircle, Target } from '../../icons';
import { Link } from '../../../lib/router/index.js';
import { getPostSession, getPostRecommendations } from '../../../services/apiMeatspace.js';
import { returnPageLabel } from '../../../lib/returnPath.js';
import ListLoadError from '../../ui/ListLoadError';
import { SkeletonCard, SkeletonRegion, SkeletonRows } from '../../ui/Skeleton';
import useMounted from '../../../hooks/useMounted';
import PostSessionSummary from './PostSessionSummary';
import WeakDrillPracticeCard, { findLowestScoringWeakDrill } from './WeakDrillPracticeCard';

// Deep-linkable view of ANY saved session (/post/session/:id). Reached after a
// just-completed session saves, and from a History row — the same summary the
// post-save screen shows, minus the Save button. A stale/deleted id renders a
// not-found fallback (URL-is-source-of-truth convention); transient fetch errors
// render a retryable error state instead of collapsing into not-found.
// `returnPath` is the page a one-tap drill was started from; `justCompleted`
// shows routine continuation actions after an auto-saved one-drill run.
export default function PostSessionDetail({
  id,
  onBack,
  returnPath = null,
  justCompleted = false,
  onContinue,
  onOpenLauncher,
  onPracticeDrill,
}) {
  const [session, setSession] = useState(null);
  const [loadedForId, setLoadedForId] = useState(null);
  const [status, setStatus] = useState('loading'); // loading | ready | notfound | error
  const [loadError, setLoadError] = useState(null);
  const [retryKey, setRetryKey] = useState(0);
  const [continuing, setContinuing] = useState(false);
  const [practicingWeakDrill, setPracticingWeakDrill] = useState(false);
  const [benchmarkDue, setBenchmarkDue] = useState(false);
  const mountedRef = useMounted();

  const weakDrill = findLowestScoringWeakDrill(session?.tasks);

  function handleContinue() {
    if (continuing || practicingWeakDrill || !onContinue) return;
    setContinuing(true);
    Promise.resolve()
      .then(onContinue)
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setContinuing(false);
      });
  }

  async function handlePracticeWeakDrill() {
    if (!weakDrill || !onPracticeDrill || practicingWeakDrill) return;
    setPracticingWeakDrill(true);
    try {
      await onPracticeDrill(weakDrill);
    } catch {
      // Errors from starting the drill are surfaced by the API/session layer.
    } finally {
      if (mountedRef.current) setPracticingWeakDrill(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setLoadedForId(null);
    setLoadError(null);
    // silent: this view owns its own not-found and retryable error UI, so
    // suppress the helper's default error toast.
    getPostSession(id, { silent: true })
      .then(s => {
        if (cancelled) return;
        if (s) { setSession(s); setLoadedForId(id); setStatus('ready'); }
        else setStatus('notfound');
      })
      .catch(err => {
        if (cancelled) return;
        if (err?.status === 404) {
          setStatus('notfound');
        } else {
          setLoadError(err);
          setStatus('error');
        }
      });
    return () => { cancelled = true; };
  }, [id, retryKey]);

  useEffect(() => {
    let cancelled = false;
    setBenchmarkDue(false);
    if (!justCompleted || status !== 'ready' || loadedForId !== id || !session || session.benchmark) {
      return () => { cancelled = true; };
    }
    getPostRecommendations(1, { silent: true })
      .then(recs => {
        if (!cancelled) setBenchmarkDue(recs?.benchmark?.due === true);
      })
      .catch(() => {
        if (!cancelled) setBenchmarkDue(false);
      });
    return () => { cancelled = true; };
  }, [id, justCompleted, status, loadedForId, session]);

  if (status === 'loading') {
    return (
      <SkeletonRegion label="Loading session summary" className="max-w-4xl mx-auto space-y-6">
        <SkeletonCard titleWidthClass="w-1/3" lineWidths={['w-2/3', 'w-1/2']} />
        <SkeletonRows rows={4} columnWidthClasses={['flex-1', 'w-20', 'w-14']} />
      </SkeletonRegion>
    );
  }

  if (status === 'error') {
    return (
      <div className="max-w-lg mx-auto space-y-4 py-8">
        <ListLoadError
          what="this session"
          error={loadError}
          onRetry={() => setRetryKey(k => k + 1)}
        />
        <button
          type="button"
          onClick={onBack}
          className="port-btn port-btn-secondary flex gap-2"
        >
          <ArrowLeft size={16} aria-hidden="true" />
          Back to History
        </button>
      </div>
    );
  }

  if (status === 'notfound') {
    return (
      <div className="max-w-lg mx-auto flex flex-col items-center justify-center h-64 gap-3 text-center">
        <AlertCircle size={32} className="text-port-warning" />
        <div className="text-port-text font-medium">Session not found</div>
        <p className="text-sm text-port-text-muted">This session may have been deleted, or the link is stale.</p>
        <button
          type="button"
          onClick={onBack}
          className="mt-2 port-btn port-btn-secondary flex gap-2"
        >
          <ArrowLeft size={16} aria-hidden="true" />
          Back to History
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex items-center gap-3">
        <button type="button" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-port-text-muted hover:text-port-text hover:bg-port-card transition-colors" aria-label="Back">
          <ArrowLeft size={20} />
        </button>
        <h2 className="text-xl font-bold text-port-text">Session</h2>
        <span className="text-sm text-port-text-muted">{session.date}</span>
      </div>

      <PostSessionSummary
        drillResults={session.tasks || []}
        sessionScore={session.score || 0}
        plan={session.plan}
        actualDurationMs={session.actualDurationMs}
      />

      <WeakDrillPracticeCard
        weakDrill={weakDrill}
        onPractice={onPracticeDrill ? handlePracticeWeakDrill : null}
        starting={practicingWeakDrill}
      />

      {justCompleted && !session.benchmark && benchmarkDue && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-port-border bg-port-card px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-port-text">
              Foundation Benchmark due
            </p>
            <p className="text-xs text-port-text-muted">
              Optional two-drill fixed battery to track progress over time.
            </p>
          </div>
          <Link
            to="/post/launcher?start=benchmark"
            className="port-btn port-btn-secondary shrink-0 flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 text-sm"
          >
            <Target size={15} aria-hidden="true" />
            Start Foundation Benchmark
          </Link>
        </div>
      )}

      {justCompleted ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {returnPath ? (
            <Link to={returnPath} className="port-btn port-btn-secondary flex gap-2">
              <ArrowLeft size={16} aria-hidden="true" />
              Back to {returnPageLabel(returnPath)}
            </Link>
          ) : onOpenLauncher ? (
            <button
              type="button"
              onClick={onOpenLauncher}
              disabled={continuing}
              className="port-btn port-btn-secondary flex gap-2"
            >
              <ArrowLeft size={16} aria-hidden="true" />
              Open Launcher
            </button>
          ) : null}
          {onContinue && (
            <button
              type="button"
              onClick={handleContinue}
              disabled={continuing}
              className="port-btn port-btn-primary flex gap-2"
            >
              {continuing ? 'Loading...' : "Continue Today's Routine"}
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      ) : returnPath && (
        <Link to={returnPath} className="port-btn port-btn-primary flex w-full gap-2">
          <ArrowLeft size={16} aria-hidden="true" />
          Back to {returnPageLabel(returnPath)}
        </Link>
      )}
    </div>
  );
}
