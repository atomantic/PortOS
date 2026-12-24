/**
 * Editorial-roadmap aggregate + batch lifecycle (load, re-attach, SSE, start/cancel, reload).
 *
 * Use when: Any view of the editorial roadmap (panel or Reader Map page).
 */

import {
  getSeriesEditorial,
  getSeriesEditorialStatus,
  analyzeSeriesEditorial,
  cancelSeriesEditorial,
  pipelineEditorialSseUrl,
} from '../services/apiPipeline.js';
import { projectAnalyzedPoints } from '../lib/editorialRoadmap';
import { useSeriesSnapshotRun } from './useSeriesSnapshotRun';

const EMPTY_COVERAGE = { analyzed: 0, total: 0, withContent: 0, stale: 0, noContent: 0 };

// Force a recompute on explicit user action ("Interpret reader map" / "Re-run all") so
// re-runs bypass the unchanged-content cache short-circuit; on a first run it is a no-op.
const SERIES_EDITORIAL_CONFIG = {
  fetchSnapshot: getSeriesEditorial,
  fetchStatus: getSeriesEditorialStatus,
  startRun: analyzeSeriesEditorial,
  cancelRun: cancelSeriesEditorial,
  sseUrlBuilder: pipelineEditorialSseUrl,
  startPayload: { force: true },
  startErrorMessage: 'Failed to start analysis',
};

/**
 * Owns the editorial-roadmap aggregate for a series plus the batch-analysis
 * lifecycle: initial load, re-attach to an in-flight run on (re)mount, SSE
 * progress, start/cancel, and a reload when the batch ends. Shared by the
 * EditorialRoadmapPanel (Series page) and the Reader Map detail page so the two
 * views can't drift (e.g. when to reload, how points are projected).
 *
 * Returns the aggregate + derived `coverage`/`roadmap`/`analyzedPoints`, `loadError`
 * (a failed read, kept apart from an empty aggregate) and `noDraftedContent` (the
 * Run-analysis gate: true only for a successful zero-content read), the
 * run state (`running`/`starting`/`progressText`), and `reload`/`startAnalysis`
 * /`cancelAnalysis`. Callers render however they like on top.
 */
export function useSeriesEditorial(seriesId) {
  const {
    data: aggregate, loading, loadError, reload, running, starting, latest,
    start: startAnalysis, cancel: cancelAnalysis,
  } = useSeriesSnapshotRun(seriesId, SERIES_EDITORIAL_CONFIG);

  const coverage = aggregate?.coverage || EMPTY_COVERAGE;
  const roadmap = aggregate?.roadmap || [];
  const analyzedPoints = projectAnalyzedPoints(roadmap);
  // True only when a SUCCESSFUL read says there is nothing drafted (or the first
  // read is still pending). A failed first read leaves the actions enabled and
  // retryable instead of claiming the series is empty.
  const noDraftedContent = aggregate ? coverage.withContent === 0 : !loadError;
  const progressText = running && latest?.total ? `Analyzing ${latest.done || 0}/${latest.total}…` : null;

  return {
    aggregate,
    loading,
    loadError,
    noDraftedContent,
    reload,
    running,
    starting,
    startAnalysis,
    cancelAnalysis,
    coverage,
    roadmap,
    analyzedPoints,
    progressText,
  };
}
