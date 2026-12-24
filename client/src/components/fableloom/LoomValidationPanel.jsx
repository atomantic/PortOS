/**
 * FableLoom validation panel — the deterministic graph checks plus the
 * optional episode-level AI story review. Structural checks run instantly
 * server-side (no LLM); the series-level "Review full teleplay" action lives
 * in the series plan. Clicking a scene-anchored finding selects that node on
 * the canvas.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import {
  AlertTriangle, CircleAlert, Film, Layers, ListChecks, Loader2, Sparkles, Waypoints,
} from '../icons';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { reviewLoomEpisode, reviewLoomEpisodeContinuity, validateLoomEpisode } from '../../services/apiFableLoom.js';
import ListLoadError from '../ui/ListLoadError';
import TabPills, { TabPanel } from '../ui/TabPills';
import LoomContinuityPanel from './LoomContinuityPanel';
import LoomProductionPanel from './LoomProductionPanel';
import LoomWorkflowPanel from './LoomWorkflowPanel';


const severityIcon = (severity) => (severity === 'error' || severity === 'high'
  ? <CircleAlert size={13} className="text-port-error shrink-0 mt-0.5" />
  : <AlertTriangle size={13} className="text-port-warning shrink-0 mt-0.5" />);

const PRODUCTION_TABS = new Set(['workflow', 'story', 'continuity', 'render']);

export default function LoomValidationPanel({
  loom,
  episode,
  onSelectNode,
  onOpenSettings,
  onOpenSeriesPlan,
  onOpenEpisodeSetup,
  onOpenPlay,
  onLoomUpdate,
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('production');
  const activeTab = PRODUCTION_TABS.has(requestedTab) ? requestedTab : 'workflow';
  const [structuralByEpisode, setStructuralByEpisode] = useState({});
  const [reviewByEpisode, setReviewByEpisode] = useState({});
  const [continuityByEpisode, setContinuityByEpisode] = useState({});
  // A failed read must not look like "still validating" / "no review has run".
  const [structuralErrors, setStructuralErrors] = useState({});
  const [continuityErrors, setContinuityErrors] = useState({});
  const [validationReload, setValidationReload] = useState(0);
  const [continuityReload, setContinuityReload] = useState(0);
  const activeLoomIdRef = useRef(loom.id);
  activeLoomIdRef.current = loom.id;
  // Episode ids are read through a ref so a prose edit (new loom.episodes
  // identity, same structureKey) doesn't re-run validation for every episode.
  const episodesRef = useRef(loom.episodes);
  episodesRef.current = loom.episodes;
  const structural = structuralByEpisode[episode.id] || null;
  const review = reviewByEpisode[episode.id] || null;
  const continuityReview = continuityByEpisode[episode.id] || null;

  const setActiveTab = (tab) => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    if (tab === 'workflow') next.delete('production');
    else next.set('production', tab);
    return next;
  }, { replace: true });


  // Re-validate only when something the check reads changes. A prose edit or a
  // node drag bumps episode.updatedAt but can't change the result, so keying on
  // updatedAt would re-run the full-loom server analysis on every blur-save.
  const structureKey = useMemo(
    () => JSON.stringify([
      loom.participationMode, loom.protagonistCharacterId, loom.universeId, loom.seriesId,
      (loom.episodes || []).map((item) => [
        item.id,
        item.startNodeId,
        (item.nodes || []).map((node) => {
          // The render record of a clip holds its prompts, which the check does not read.
          const { visualConditioningByAsset: _prompts, ...clips } = node.playbackAssets || {};
          return [
            node.id, Boolean(node.isEnding), node.playbackMode || 'decision', node.audienceConnection, node.protagonistPresence,
            node.interactionWindow, clips, node.videoHistoryId,
            (node.transitions || []).map((transition) => [transition.targetNodeId, transition.intent]),
          ];
        }),
      ])]),
    [loom.participationMode, loom.protagonistCharacterId, loom.universeId, loom.seriesId, loom.episodes],
  );

  useEffect(() => {
    let active = true;
    Promise.all((episodesRef.current || []).map(async (item) => {
      try {
        return [item.id, await validateLoomEpisode(loom.id, item.id, { silent: true }), null];
      } catch (err) {
        return [item.id, null, err];
      }
    })).then((entries) => {
      if (!active) return;
      setStructuralByEpisode(Object.fromEntries(entries.map(([id, value]) => [id, value])));
      setStructuralErrors(Object.fromEntries(entries.filter(([, , err]) => err).map(([id, , err]) => [id, err])));
    });
    return () => { active = false; };
  }, [loom.id, structureKey, validationReload]);

  useEffect(() => {
    let active = true;
    Promise.all((episodesRef.current || []).map(async (item) => {
      try {
        return [item.id, await reviewLoomEpisodeContinuity(loom.id, item.id, {}, { silent: true }), null];
      } catch (err) {
        return [item.id, null, err];
      }
    })).then((entries) => {
      if (!active) return;
      setContinuityByEpisode(Object.fromEntries(entries.map(([id, value]) => [id, value])));
      setContinuityErrors(Object.fromEntries(entries.filter(([, , err]) => err).map(([id, , err]) => [id, err])));
    });
    return () => { active = false; };
  }, [loom.id, loom.updatedAt, continuityReload]);

  const handleWorkflowAction = (action) => {
    if (action === 'settings') onOpenSettings?.();
    if (action === 'series-arc') onOpenSeriesPlan?.('arc');
    if (action === 'challenges') onOpenSeriesPlan?.('challenges');
    if (action === 'editorial') onOpenSeriesPlan?.('editorial');
    if (action === 'handoffs') onOpenSeriesPlan?.('handoffs');
    if (action === 'episode-setup') onOpenEpisodeSetup?.();
    if (action === 'story-review') setActiveTab('story');
    if (action === 'continuity') setActiveTab('continuity');
    if (action === 'render') setActiveTab('render');
    if (action === 'play') onOpenPlay?.();
  };

  const [runReview, reviewing] = useAsyncAction(async () => {
    const requestedLoomId = loom.id;
    const requestedEpisodeId = episode.id;
    const result = await reviewLoomEpisode(requestedLoomId, requestedEpisodeId, {}, { silent: true });
    if (activeLoomIdRef.current !== requestedLoomId) return;
    setReviewByEpisode((current) => ({ ...current, [requestedEpisodeId]: result.review }));
    // reviewLoomEpisode omits productionReadiness (only the validate route
    // computes it); merge so the readiness section and workflow gate survive.
    setStructuralByEpisode((current) => ({
      ...current,
      [requestedEpisodeId]: {
        ...(current[requestedEpisodeId]?.productionReadiness
          ? { productionReadiness: current[requestedEpisodeId].productionReadiness }
          : {}),
        ...result.structural,
      },
    }));
    setStructuralErrors((current) => {
      if (!current[requestedEpisodeId]) return current;
      const { [requestedEpisodeId]: _cleared, ...rest } = current;
      return rest;
    });
  }, { errorMessage: 'Story review failed' });

  const findingRow = (item, key, nodeId) => {
    const advice = item.suggestion || item.remediation;
    return (
      <button
        key={key}
        type="button"
        onClick={() => nodeId && onSelectNode(nodeId)}
        disabled={!nodeId}
        className={`w-full text-left flex items-start gap-2 text-xs rounded px-2 py-1.5 border border-port-border ${
          nodeId ? 'hover:border-port-accent cursor-pointer' : 'cursor-default'
        }`}
      >
        {severityIcon(item.severity)}
        <span>
          {item.message || item.problem}
          {advice ? <span className="block text-port-text-muted mt-0.5">{advice}</span> : null}
        </span>
      </button>
    );
  };

  return (
    <div className="p-3 sm:p-4 space-y-3 sm:space-y-4">
      <TabPills
        tabs={[
          { id: 'workflow', label: 'Workflow', icon: ListChecks },
          { id: 'story', label: 'Story', icon: Waypoints },
          { id: 'continuity', label: 'Continuity', icon: Film },
          { id: 'render', label: 'Render', icon: Layers },
        ]}
        activeTab={activeTab}
        onChange={setActiveTab}
        variant="underline"
        size="xs"
        stretch
        mobileCompact
        ariaLabel="Episode production sections"
        controlsIdPrefix="loom-production-panel"
      />

      <TabPanel prefix="loom-production-panel" tabId={activeTab} className="space-y-3 sm:space-y-4">
      {activeTab === 'workflow' ? (
        <LoomWorkflowPanel
          loom={loom}
          episode={episode}
          structural={structural}
          structuralByEpisode={structuralByEpisode}
          continuityReview={continuityReview}
          continuityByEpisode={continuityByEpisode}
          onAction={handleWorkflowAction}
          onLoomUpdate={onLoomUpdate}
        />
      ) : activeTab === 'render' ? (
        <LoomProductionPanel
          loom={loom}
          episode={episode}
          onSelectNode={onSelectNode}
          onLoomUpdate={onLoomUpdate}
        />
      ) : activeTab === 'continuity' ? (
        <LoomContinuityPanel
          loom={loom}
          episode={episode}
          review={continuityReview}
          onReviewChange={(reviewEpisodeId, result) => setContinuityByEpisode((current) => ({
            ...current,
            [reviewEpisodeId]: result,
          }))}
          onSelectNode={onSelectNode}
          loadError={continuityErrors[episode.id] || null}
          onRetryLoad={() => setContinuityReload((n) => n + 1)}
        />
      ) : (
        <>
          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 mb-2">
              <h3 className="text-sm font-semibold">Structure</h3>
              {structural?.stats && (
                <span className="text-xs text-port-text-muted">
                  {structural.stats.automaticCutCount} cuts · {structural.stats.decisionCount} decisions ·{' '}
                  {structural.stats.reachableEndingCount}/{structural.stats.endingCount} endings reachable
                  · depth {structural.stats.maxDepth}
                </span>
              )}
            </div>
            {structural?.issues?.length ? (
              <div className="space-y-1.5">
                {structural.issues.map((issue, i) => findingRow(issue, `s-${i}`, issue.nodeId))}
              </div>
            ) : structural ? (
              <p className="text-xs text-port-success">Graph is sound — every path reaches an ending.</p>
            ) : structuralErrors[episode.id] ? (
              <ListLoadError
                what="structure validation"
                error={structuralErrors[episode.id]}
                onRetry={() => setValidationReload((n) => n + 1)}
              />
            ) : (
              <p className="text-xs text-port-text-muted">Validating…</p>
            )}
          </div>

          {structural?.productionReadiness && (
            <div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 mb-2">
                <h3 className="text-sm font-semibold">Production readiness</h3>
                <span className="text-xs text-port-text-muted">
                  {!structural.productionReadiness.ready ? `${structural.productionReadiness.totalErrors} blocking error(s)`
                    : structural.productionReadiness.liveSceneCount ? 'Ready for live voice' : 'No live conversation in this episode'}
                </span>
              </div>
              {structural.productionReadiness.findings.length ? (
                <div className="space-y-1.5">
                  {structural.productionReadiness.findings.map((f, i) => findingRow(f, `pr-${i}`, f.nodeId))}
                </div>
              ) : (
                <p className="text-xs text-port-success">All scenes meet audio occupancy and off-screen voice standards.</p>
              )}
            </div>
          )}

          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 mb-2">
              <h3 className="text-sm font-semibold">Story review</h3>
              <button
                type="button"
                onClick={runReview}
                disabled={reviewing}
                className="flex items-center gap-1 text-xs text-port-accent hover:underline disabled:opacity-50"
              >
                {reviewing ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                Review episode teleplay with AI
              </button>
            </div>
            {review ? (
              <div className="space-y-2">
                {review.summary && <p className="text-xs text-port-text-muted">{review.summary}</p>}
                {review.findings.length ? (
                  <div className="space-y-1.5">
                    {review.findings.map((finding, i) => findingRow(finding, `r-${i}`, finding.nodeId))}
                  </div>
                ) : (
                  <p className="text-xs text-port-success">No narrative issues found.</p>
                )}
              </div>
            ) : (
              <p className="text-xs text-port-text-muted">
                Ask the AI story editor to critique this episode's intents, branches, scene craft, and endings.
              </p>
            )}
          </div>
        </>
      )}
      </TabPanel>
    </div>
  );
}
