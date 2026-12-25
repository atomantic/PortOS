/**
 * Shared orchestration hook and page shell for series-scoped Pipeline runs
 * (Continuity Bible, Reverse Outline): initial load + redirect, supersession
 * guards, `useSeriesRunLifecycle` SSE wiring, POST-before-SSE kickoff, and
 * shared page chrome (`PageSkeleton`, `PageHeader`, `RunRecoveryBanner`,
 * stale warning, and three-branch `EmptyState`).
 */

import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useNavigate } from '../../lib/router/index.js';
import { Loader2, RefreshCw, X, ArrowLeft, BookOpen, AlertTriangle } from '../icons';
import PageHeader from '../PageHeader';
import toast from '../ui/Toast';
import PageSkeleton from '../ui/PageSkeleton';
import EmptyState from '../EmptyState';
import { getPipelineSeries } from '../../services/apiPipeline.js';
import { useSeriesRunLifecycle } from '../../hooks/useSeriesRunLifecycle';
import RunRecoveryBanner from './RunRecoveryBanner';

/** Series-run orchestration hook paired with `SeriesRunPageShell`. */
export function useSeriesRunPage({ fetchData, generate, cancel, fetchStatus, sseUrl, onBeforeGenerate, toasts }) {
  const { seriesId } = useParams();
  // Live series identity for async reads below; assigned during render so
  // comparisons always see the current series.
  const seriesIdRef = useRef(seriesId);
  seriesIdRef.current = seriesId;
  const navigate = useNavigate();
  const [series, setSeries] = useState(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const dataRequestRef = useRef(0);
  const configRef = useRef(null);
  configRef.current = { fetchData, generate, fetchStatus, onBeforeGenerate, toasts };

  // Re-read the saved result, dropping responses superseded by a newer read or series switch.
  const reload = () => {
    const req = ++dataRequestRef.current;
    const forSeries = seriesId;
    configRef.current.fetchData(seriesId, { silent: true })
      .then((result) => {
        if (req === dataRequestRef.current && seriesIdRef.current === forSeries) setData(result);
      })
      .catch(() => {});
  };

  const run = useSeriesRunLifecycle({
    scopeId: seriesId,
    urlBuilder: sseUrl,
    fetchStatus,
    requestCancel: cancel,
    onTerminal: (frame) => {
      const t = configRef.current.toasts;
      if (frame.type === 'complete') {
        reload();
        if (frame.status === 'no-content') toast.warning(t.noContent);
        else toast.success(t.complete(frame));
      } else if (frame.type === 'canceled') {
        toast.success(t.canceled);
      } else {
        toast.error(frame.error || t.failed);
      }
    },
    onReconciled: ({ canceled }) => {
      const t = configRef.current.toasts;
      reload();
      toast.success(canceled ? t.canceled : t.reconciled);
    },
  });
  const { active, adopt: adoptRun } = run;

  // Load series + data, and re-attach to an in-flight run on (re)mount.
  useEffect(() => {
    let canceled = false;
    setLoading(true);
    Promise.all([
      getPipelineSeries(seriesId, { silent: true }),
      configRef.current.fetchData(seriesId, { silent: true }),
      configRef.current.fetchStatus(seriesId, { silent: true }).catch(() => ({ active: false })),
    ])
      .then(([s, d, status]) => {
        if (canceled) return;
        setSeries(s);
        setData(d);
        if (status?.active) adoptRun();
      })
      .catch((err) => {
        if (canceled) return;
        toast.error(err.message || configRef.current.toasts.loadError);
        navigate('/pipeline');
      })
      .finally(() => { if (!canceled) setLoading(false); });
    return () => { canceled = true; };
  }, [seriesId, navigate, adoptRun]);

  const handleGenerate = async (force) => {
    const forSeries = seriesId;
    setStarting(true);
    configRef.current.onBeforeGenerate?.();
    // Await the POST so the run is registered server-side BEFORE the SSE
    // subscription connects — otherwise the progress stream 404s on attach.
    const res = await configRef.current.generate(seriesId, { force }, { silent: true }).catch((err) => {
      toast.error(err.message || configRef.current.toasts.startError);
      return null;
    });
    setStarting(false);
    // A kickoff acknowledged after the user switched series belongs to the old one.
    if (!res?.runId || seriesIdRef.current !== forSeries) return;
    adoptRun(res.runId);
  };

  return { seriesId, navigate, series, data, loading, starting, busy: active || starting, run, handleGenerate };
}

export default function SeriesRunPageShell({
  fetchData, generate, cancel, fetchStatus, sseUrl, onBeforeGenerate, toasts,
  hasContent, forceOnGenerate, icon, title, noun, skeleton, generateButton,
  staleMessage, emptyStates, children,
}) {
  const { seriesId, navigate, series, data, loading, busy, run, handleGenerate } = useSeriesRunPage({
    fetchData, generate, cancel, fetchStatus, sseUrl, onBeforeGenerate, toasts,
  });

  if (loading) {
    return (
      <PageSkeleton
        label={skeleton.label}
        fullHeight
        padded
        headerRowClass="flex flex-wrap items-center gap-2"
        titleWidthClass="w-56"
        showAction={false}
        cards={skeleton.cards}
        sidebar={false}
      />
    );
  }

  const contentReady = Boolean(hasContent(data));
  const shouldForce = Boolean(forceOnGenerate ? forceOnGenerate(data) : contentReady);

  return (
    <div className="h-full overflow-y-auto p-4 md:p-6">
      <PageHeader
        className="mb-4 -mx-4 md:-mx-6 -mt-4 md:-mt-6"
        leading={
          <Link
            to={`/pipeline/series/${seriesId}`}
            className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-port-text-muted hover:text-port-text border border-port-border bg-port-card shrink-0"
            title="Back to series"
          >
            <ArrowLeft size={12} /> Series
          </Link>
        }
        icon={icon}
        title={title}
        subtitle={series?.name || undefined}
        actions={
          <>
            {run.active ? (
              <button
                type="button"
                onClick={run.cancel}
                disabled={Boolean(run.cancelState)}
                className="port-btn port-btn-secondary"
              >
                <X size={14} /> {run.cancelState ? 'Canceling…' : 'Cancel'}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => handleGenerate(shouldForce)}
              disabled={busy}
              className="port-btn port-btn-primary gap-2"
              title={shouldForce ? generateButton.rebuildTitle : generateButton.buildTitle}
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              {busy ? generateButton.busyLabel : shouldForce ? generateButton.rebuildLabel : generateButton.buildLabel}
            </button>
          </>
        }
      />

      <RunRecoveryBanner
        recovery={run.recovery}
        cancelPending={run.cancelState === 'pending'}
        noun={noun}
        onReattach={run.reattach}
        onRetryStatus={run.retryStatus}
      />

      {data?.stale && contentReady ? (
        <div className="mb-4 flex items-center gap-2 px-3 py-2 rounded-lg border border-port-warning/40 bg-port-warning/10 text-port-warning text-sm">
          <AlertTriangle size={14} />
          {staleMessage}
        </div>
      ) : null}

      {!contentReady ? (
        busy ? (
          <EmptyState
            icon={Loader2}
            iconClassName="animate-spin text-port-text-muted mb-3"
            message={emptyStates.busy}
            messageClassName="max-w-lg"
          />
        ) : data?.status === 'no-content' ? (
          <EmptyState
            icon={BookOpen}
            message={emptyStates.noContent}
            messageClassName="max-w-lg"
          />
        ) : (
          <EmptyState
            icon={icon}
            message={emptyStates.initial}
            messageClassName="max-w-lg"
          />
        )
      ) : (
        children({ data, series, seriesId, navigate })
      )}
    </div>
  );
}
