import { useState, useEffect, useCallback } from 'react';
import { Brain, RefreshCw, Database } from '../../icons';
import toast from '../../ui/Toast';
import {
  getCosLearningDashboard,
  backfillCosLearning,
  resetCosTaskTypeLearning,
} from '../../../services/apiAgents.js';
import { getReviewerVerdictStats } from '../../../services/apiReview.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import BrailleSpinner from '../../BrailleSpinner';
import useLatestRequest from '../../../hooks/useLatestRequest';
import { useSocketSubscription } from '../../../hooks/useSocketSubscription';
import ListLoadError from '../../ui/ListLoadError';
import LoadFailedState from '../../ui/LoadFailedState';
import ReviewerVerdictSummary from './ReviewerVerdictSummary';
import { formatDateTime } from '../../../lib/formatters';
import LearningTaskTable from './learning/LearningTaskTable';
import FeedbackSummary from './learning/FeedbackSummary';
import { getSuccessRateColor } from './learning/learningPresentation';

export default function LearningTab() {
  const [dashboard, setDashboard] = useState(null);
  const [reviewerVerdicts, setReviewerVerdicts] = useState(null);
  const [verdictsFailed, setVerdictsFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [learningFailed, setLearningFailed] = useState(false);
  const { totals, tasks, feedback, lastUpdated } = dashboard ?? {};
  const [backfilling, setBackfilling] = useState(false);
  const [resettingType, setResettingType] = useState(null);
  // Refresh, Retry and the post-mutation reloads can overlap; only the newest
  // batch may write, or an older failure replaces a newer successful read.
  const beginLoad = useLatestRequest();
  // The verdict panel also re-reads on its own socket event, so it keeps a
  // separate latest-wins guard that the full load takes too.
  const beginVerdictLoad = useLatestRequest();

  const loadData = useCallback(async () => {
    const isCurrent = beginLoad();
    const verdictsCurrent = beginVerdictLoad();
    setLoading(true);
    const snapshot = await getCosLearningDashboard({ silent: true }).catch(() => null);
    if (!isCurrent()) return;
    setLearningFailed(snapshot === null);
    if (snapshot) {
      setDashboard(snapshot);
      // An event can finish while the dashboard request is in flight.
      if (verdictsCurrent()) {
        setVerdictsFailed(snapshot.reviewerVerdicts === null);
        if (snapshot.reviewerVerdicts) setReviewerVerdicts(snapshot.reviewerVerdicts);
      }
    }
    setLoading(false);
  }, [beginLoad, beginVerdictLoad]);

  // A run that records a verdict while this tab is open, or a reconnect that may
  // have missed one, re-reads the panel. A failed re-read keeps the last good
  // aggregate and shows the section as not loaded, with the page's Retry.
  const refreshVerdicts = useCallback(() => {
    const isCurrent = beginVerdictLoad();
    return getReviewerVerdictStats({ silent: true }).then(
      (stats) => {
        if (!isCurrent()) return;
        setReviewerVerdicts(stats);
        setVerdictsFailed(false);
      },
      () => {
        if (!isCurrent()) return;
        setVerdictsFailed(true);
      },
    );
  }, [beginVerdictLoad]);
  // A reconnect can miss `cos:learning:changed` events, so re-read the whole dashboard too.
  useSocketSubscription('cos', { onResubscribe: () => { refreshVerdicts(); loadData(); } });
  useSocketEvent('cos:reviewer-verdict:recorded', refreshVerdicts);
  useSocketEvent('cos:agents:changed', refreshVerdicts);
  // Learning data persisted elsewhere (outcomes, resets, backfills) re-reads the whole dashboard.
  // A failed re-read keeps the last good dashboard and shows the page's Retry banner.
  useSocketEvent('cos:learning:changed', () => { loadData(); });

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleBackfill = useCallback(async () => {
    setBackfilling(true);
    const result = await backfillCosLearning().catch(() => null);
    if (result?.success) {
      await loadData();
    }
    setBackfilling(false);
  }, [loadData]);

  const handleResetTaskType = useCallback(async (taskType) => {
    setResettingType(taskType);
    const result = await resetCosTaskTypeLearning(taskType).catch(() => null);
    if (result?.reset) {
      toast.success(`Reset learning data for ${taskType}`);
      await loadData();
    }
    setResettingType(null);
  }, [loadData]);

  const hasData = totals?.completed > 0;
  const sectionFailures = [
    feedback === null && 'feedback',
    verdictsFailed && 'reviewer verdicts',
  ].filter(Boolean);
  // Verdicts come from agent records, not task-learning totals, so the panel
  // also shows when learning has no completed tasks yet.
  const verdictPanel = <ReviewerVerdictSummary stats={reviewerVerdicts} />;

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Brain className="w-5 h-5 text-port-accent-2" />
          <h2 className="text-lg font-semibold text-port-text">Learning Analytics</h2>
        </div>
        <div className="flex gap-2">
          {!hasData && !loading && !learningFailed && (
            <button
              type="button"
              onClick={handleBackfill}
              disabled={backfilling}
              className="port-btn port-btn-tint pointer-coarse:min-h-11"
            >
              <Database size={14} />
              {backfilling ? 'Backfilling...' : 'Backfill History'}
            </button>
          )}
          <button
            type="button"
            onClick={loadData}
            disabled={loading}
            className="port-btn port-btn-secondary pointer-coarse:min-h-11"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            Refresh
          </button>
        </div>
      </div>

      {dashboard && learningFailed && (
        <ListLoadError what="learning analytics" onRetry={loadData} retrying={loading} />
      )}
      {dashboard && !learningFailed && sectionFailures.length > 0 && (
        <ListLoadError what={`some learning sections (${sectionFailures.join(', ')})`} onRetry={loadData} retrying={loading} />
      )}

      {!dashboard && loading ? (
        <div className="flex items-center justify-center py-12">
          <BrailleSpinner text="Loading" />
        </div>
      ) : !dashboard ? (
        <LoadFailedState title="Could not load learning analytics" hint="Your learning history was not read, so nothing is shown here." onRetry={loadData} />
      ) : !hasData ? (
        <>
          <div className="bg-port-card border border-port-border rounded-lg p-8 text-center">
            <Brain className="w-12 h-12 text-port-text-muted mx-auto mb-3" />
            <p className="text-port-text-muted">No learning data available yet.</p>
            <p className="text-port-text-muted text-sm mt-1">
              Complete some tasks to see performance analytics, or click &quot;Backfill History&quot; to import existing data.
            </p>
          </div>
          {verdictPanel}
        </>
      ) : (
        <>
          <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1 bg-port-card border border-port-border rounded-lg px-3 py-1.5 text-xs">
            <div className="flex items-baseline gap-2">
              <dt className="text-port-text-muted">Tasks Analyzed</dt>
              <dd className="text-sm font-bold text-port-text">{totals.completed}</dd>
              <dd className="text-port-text-muted">{totals.succeeded} success / {totals.failed} failed</dd>
            </div>
            <div className="flex items-baseline gap-2">
              <dt className="text-port-text-muted">Success Rate</dt>
              <dd className={`text-sm font-bold ${getSuccessRateColor(totals.successRate)}`}>{totals.successRate}%</dd>
            </div>
            <div className="flex items-baseline gap-2">
              <dt className="text-port-text-muted">Avg Duration</dt>
              <dd className="text-sm font-bold text-port-accent">{totals.avgDurationMin}m</dd>
              <dd className="text-port-text-muted">per task</dd>
            </div>
          </dl>

          <LearningTaskTable tasks={tasks} resettingType={resettingType} onResetTaskType={handleResetTaskType} />

          <FeedbackSummary feedback={feedback} />

          {verdictPanel}

          {lastUpdated && (
            <div className="text-xs text-port-text-muted text-center">
              Learning data last updated: {formatDateTime(lastUpdated)}
            </div>
          )}
        </>
      )}
    </div>
  );
}
