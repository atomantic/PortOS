import { useState, useEffect } from 'react';
import { ArrowLeft, ArrowRight, Loader, AlertCircle } from '../../icons';
import { Link } from '../../../lib/router/index.js';
import { getPostSession } from '../../../services/apiMeatspace.js';
import { returnPageLabel } from '../../../lib/returnPath.js';
import PostSessionSummary from './PostSessionSummary';

// Deep-linkable view of ANY saved session (/post/session/:id). Reached after a
// just-completed session saves, and from a History row — the same summary the
// post-save screen shows, minus the Save button. A stale/deleted id renders a
// not-found fallback (URL-is-source-of-truth convention). `returnPath` is the page
// a one-tap drill was started from; `justCompleted` shows routine continuation
// actions after an auto-saved one-drill run.
export default function PostSessionDetail({
  id,
  onBack,
  returnPath = null,
  justCompleted = false,
  onContinue,
  onOpenLauncher,
}) {
  const [session, setSession] = useState(null);
  const [status, setStatus] = useState('loading'); // loading | ready | notfound
  const [continuing, setContinuing] = useState(false);

  function handleContinue() {
    if (continuing || !onContinue) return;
    setContinuing(true);
    Promise.resolve()
      .then(onContinue)
      .catch(() => {})
      .finally(() => setContinuing(false));
  }

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    // silent: this view owns its own not-found UI, so suppress the helper's
    // default error toast (a 404 for a stale/deleted id isn't a toast-worthy error).
    getPostSession(id, { silent: true })
      .then(s => {
        if (cancelled) return;
        if (s) { setSession(s); setStatus('ready'); }
        else setStatus('notfound');
      })
      .catch(() => { if (!cancelled) setStatus('notfound'); });
    return () => { cancelled = true; };
  }, [id]);

  if (status === 'loading') {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3">
        <Loader size={32} className="text-port-accent animate-spin" />
        <div className="text-gray-400">Loading session...</div>
      </div>
    );
  }

  if (status === 'notfound') {
    return (
      <div className="max-w-lg mx-auto flex flex-col items-center justify-center h-64 gap-3 text-center">
        <AlertCircle size={32} className="text-port-warning" />
        <div className="text-white font-medium">Session not found</div>
        <p className="text-sm text-gray-500">This session may have been deleted, or the link is stale.</p>
        <button
          onClick={onBack}
          className="mt-2 flex items-center gap-2 px-4 py-2 bg-port-card border border-port-border hover:border-port-accent text-white text-sm font-medium rounded-lg transition-colors"
        >
          <ArrowLeft size={16} />
          Back to History
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors" aria-label="Back">
          <ArrowLeft size={20} />
        </button>
        <h2 className="text-xl font-bold text-white">Session</h2>
        <span className="text-sm text-gray-500">{session.date}</span>
      </div>

      <PostSessionSummary
        drillResults={session.tasks || []}
        sessionScore={session.score || 0}
        plan={session.plan}
        actualDurationMs={session.actualDurationMs}
      />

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
