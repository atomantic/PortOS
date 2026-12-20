/**
 * Pipeline Issue — the actual production page.
 *
 * Tab-driven stage navigation per /pipeline/issues/:issueId/:stage. Top action
 * bar exposes the auto-run-text button which kicks off idea→prose→(comicScript
 * + teleplay) and streams progress via SSE; a status line under the title names
 * where the issue stands and the one next action.
 */

import { Suspense, useCallback, useEffect, useRef, useState, useMemo } from 'react';
import RecordThreadsStrip from '../components/threads/RecordThreadsStrip.jsx';
import { Link, useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import {
  ArrowLeft, Sparkles, Loader2, Lightbulb, BookOpen, FileText, Film as FilmIcon,
  LayoutGrid, Image as ImageIcon, Clapperboard, Users, Settings, Mic, Lock, Unlock,
} from '../components/icons';
import toast from '../components/ui/Toast';
import PageSkeleton from '../components/ui/PageSkeleton';
import Drawer from '../components/Drawer';
import RecordStatusLine from '../components/ui/RecordStatusLine';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import {
  getPipelineConfig,
  getPipelineIssue,
  getPipelineSeries,
  updatePipelineIssue,
  startPipelineAutoRunText,
  cancelPipelineAutoRunText,
  pipelineAutoRunSseUrl,
  PIPELINE_STAGES,
  PIPELINE_TAB_STAGES,
  PIPELINE_STAGE_LABELS,
} from '../services/apiPipeline.js';
import { usePipelineProgress } from '../hooks/usePipelineProgress';
import { isTerminalSseFrame } from '../hooks/useSseProgress';
import { useLockToggle } from '../hooks/useLockToggle';
import { useSocketEvent } from '../hooks/useSocketEvent';
import { lazyWithReload } from '../lib/lazyWithReload';
import IssueJudgePanel from '../components/pipeline/IssueJudgePanel';
import SeriesLlmPicker from '../components/pipeline/SeriesLlmPicker';
import LengthProfilePicker from '../components/pipeline/LengthProfilePicker';
import ArcRolePicker from '../components/pipeline/ArcRolePicker';
import CatalogCastPanel from '../components/CatalogCastPanel';
import { VisualGenSettingsPanel } from '../components/pipeline/stages/VisualGenSettings';
import { MANUSCRIPT_STAGE_IDS } from '../../../server/lib/pipeline/pipelineStages.js';
import { describePipelineIssueStatus } from '../lib/pipelineIssueStatus';
import useRecordTitle from '../hooks/useRecordTitle.js';

const IdeaStage = lazyWithReload(() => import('../components/pipeline/stages/IdeaStage'));
const ProseStage = lazyWithReload(() => import('../components/pipeline/stages/ProseStage'));
const NounsStage = lazyWithReload(() => import('../components/pipeline/stages/NounsStage'));
const ComicScriptStage = lazyWithReload(() => import('../components/pipeline/stages/ComicScriptStage'));
const TeleplayStage = lazyWithReload(() => import('../components/pipeline/stages/TeleplayStage'));
const ComicPagesStage = lazyWithReload(() => import('../components/pipeline/stages/ComicPagesStage'));
const StoryboardsStage = lazyWithReload(() => import('../components/pipeline/stages/StoryboardsStage'));
const EpisodeVideoStage = lazyWithReload(() => import('../components/pipeline/stages/EpisodeVideoStage'));
const AudioStage = lazyWithReload(() => import('../components/pipeline/stages/AudioStage'));

// Stages that surface a header-level settings gear. The Comic editor
// (`comicScript`) owns its own image-gen drawer inside ComicScriptStage,
// so it stays off this list — only Storyboards needs the shared drawer.
const VISUAL_STAGE_LABELS = {
  storyboards: 'Storyboards',
};

const STAGE_ICONS = {
  idea: Lightbulb,
  prose: BookOpen,
  nouns: Users,
  comicScript: FileText,
  teleplay: FilmIcon,
  comicPages: LayoutGrid,
  storyboards: ImageIcon,
  episodeVideo: Clapperboard,
  audio: Mic,
};

const STAGE_COMPONENTS = {
  idea: IdeaStage,
  prose: ProseStage,
  nouns: NounsStage,
  comicScript: ComicScriptStage,
  teleplay: TeleplayStage,
  comicPages: ComicPagesStage,
  storyboards: StoryboardsStage,
  episodeVideo: EpisodeVideoStage,
  audio: AudioStage,
};

const STATUS_DOT = {
  empty: 'bg-gray-700',
  generating: 'bg-port-accent animate-pulse',
  ready: 'bg-port-success',
  edited: 'bg-port-warning',
  'needs-review': 'bg-port-warning',
  error: 'bg-port-error',
};

const lockStageIdsForTab = (id) => {
  if (id === 'nouns') return [];
  if (id === 'comicScript') return ['comicScript', 'comicPages'];
  return [id];
};

export default function PipelineIssue() {
  const { issueId, stage: stageParam } = useParams();
  // Supersession token + live issue identity for the post-frame issue re-read.
  // Assigned during render so the comparison always sees the CURRENT issue.
  const issueRequestRef = useRef(0);
  const issueIdRef = useRef(issueId);
  issueIdRef.current = issueId;
  const navigate = useNavigate();
  // `comicPages` URL still routes (folded into the Comic Script tab below);
  // we redirect those to `comicScript` since the merged editor lives there.
  const requested = PIPELINE_STAGES.includes(stageParam) ? stageParam : 'idea';
  const stageId = requested === 'comicPages' ? 'comicScript' : requested;

  const [issue, setIssue] = useState(null);
  useRecordTitle(issue && issue.id === issueId ? issue.title : null);
  const [series, setSeries] = useState(null);
  const [arcRoles, setArcRoles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [autoRunStarting, setAutoRunStarting] = useState(false);
  // Keyed by issue id rather than a bare boolean: the page stays mounted across
  // an issue switch, and a boolean would stay true for one render under the new
  // id, opening (and 404ing) the new issue's SSE stream before any effect reset.
  const [autoRunIssueId, setAutoRunIssueId] = useState(null);
  const autoRunActive = autoRunIssueId === issueId;
  const setAutoRunActive = useCallback((active) => setAutoRunIssueId(active ? issueIdRef.current : null), []);
  // Deep-linkable open state for the per-stage generation settings drawer; the
  // stage tabs navigate without a query string, so switching stage closes it.
  const [searchParams, setSearchParams] = useSearchParams();
  const settingsOpen = searchParams.get('settings') === '1';
  const setSettingsOpen = (next) => setSearchParams((prev) => {
    const params = new URLSearchParams(prev);
    if (next) params.set('settings', '1'); else params.delete('settings');
    return params;
  }, { replace: !next });
  const [lengthProfileSaving, setLengthProfileSaving] = useState(false);
  const [arcRoleSaving, setArcRoleSaving] = useState(false);
  const [genConfigSaving, setGenConfigSaving] = useState(false);
  const { latest, latestUrl, closed, frames } = usePipelineProgress(pipelineAutoRunSseUrl, [issueId], { enabled: autoRunActive });
  // The page stays mounted across an issue switch, so a PATCH answered after
  // the route moved on must not paint the previous issue under the new URL.
  const applyIssueUpdate = useCallback((updated) => {
    // No read-generation bump: a read started by a later write's event may still
    // be in flight, and this response must not cancel it. The PATCH's own
    // pipeline-series:changed read starts after the save and supersedes older reads.
    if (updated && updated.id === issueIdRef.current) setIssue(updated);
  }, []);

  useEffect(() => {
    let canceled = false;
    setAutoRunIssueId(null);
    setAutoRunStarting(false);
    setIssue(null);
    setSeries(null);
    setLoading(true);
    getPipelineConfig({ silent: true })
      .then((config) => { if (!canceled) setArcRoles(config.arcRoles || []); })
      .catch(() => null);
    getPipelineIssue(issueId, { silent: true })
      .then((iss) => {
        if (canceled) return iss;
        if (!iss) throw new Error('Pipeline issue not found');
        if (!iss?.seriesId) {
          setSeries(null);
          setIssue(iss);
          return null;
        }
        return getPipelineSeries(iss.seriesId, { silent: true })
          .catch((err) => {
            if (!canceled) toast.error(err.message || 'Failed to load series');
            return null;
          })
          .then((s) => {
          if (!canceled) {
            setSeries(s || null);
            setIssue(iss);
          }
          return s;
          });
      })
      .catch((err) => {
        if (canceled) return;
        toast.error(err.message || 'Failed to load issue');
        navigate('/pipeline');
      })
      .finally(() => { if (!canceled) setLoading(false); });
    return () => { canceled = true; };
  }, [issueId, navigate]);

  // Re-read the current issue so panels show freshly-persisted output. A
  // request-generation ref, not a `let active` flag: callers' dependency arrays
  // change on every progress frame, so a lifetime-scoped flag would drop the
  // read. Superseded only by a newer read or a different issue.
  const refreshIssue = useCallback(() => {
    const req = ++issueRequestRef.current;
    const forIssue = issueIdRef.current;
    getPipelineIssue(forIssue, { silent: true })
      .then((i) => { if (req === issueRequestRef.current && issueIdRef.current === forIssue) setIssue(i); })
      .catch(() => null);
  }, []);

  // Another writer (autopilot, peer sync, a review fix) changed this issue's
  // series. Shares refreshIssue's request generation with the auto-run stream
  // reads, so whichever read started last wins and an older response is dropped.
  const issueSeriesId = issue?.seriesId;
  useSocketEvent('pipeline-series:changed', (payload) => {
    if (issueSeriesId && payload?.id === issueSeriesId) refreshIssue();
  }, { enabled: !!issueSeriesId, reconcile: refreshIssue });

  // A retained `latest` from the previous issue's stream must not drive this
  // issue, so frames only count when they came from this issue's stream URL.
  const frameIsCurrent = latest != null && latestUrl === pipelineAutoRunSseUrl(issueId);
  const frameIsTerminal = frameIsCurrent && isTerminalSseFrame(latest);

  // When auto-run reports a completed stage, refresh the issue so the panels
  // re-render with the freshly-persisted output. Cheaper than re-fetching on
  // every frame.
  useEffect(() => {
    if (!frameIsCurrent) return;
    if (latest.type === 'stage:complete' || isTerminalSseFrame(latest)) refreshIssue();
    if (isTerminalSseFrame(latest)) setAutoRunActive(false);
  }, [latest, frameIsCurrent, refreshIssue, setAutoRunActive]);

  // The stream can close without a terminal frame (404, evicted replay window,
  // server restart); nothing else would ever clear autoRunActive.
  useEffect(() => {
    if (!autoRunActive || !closed || frameIsTerminal) return;
    setAutoRunActive(false);
    refreshIssue();
  }, [autoRunActive, closed, frameIsTerminal, refreshIssue, setAutoRunActive]);

  const handleAutoRun = async (opts = {}) => {
    const forIssue = issueId;
    setAutoRunStarting(true);
    const res = await startPipelineAutoRunText(issueId, {
      providerId: series?.llm?.provider || undefined,
      model: series?.llm?.model || undefined,
      ...opts,
    }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to start auto-run');
      return null;
    });
    // The route may have moved on while the start request was in flight.
    if (issueIdRef.current !== forIssue) return;
    setAutoRunStarting(false);
    if (!res) return;
    setAutoRunActive(true);
    toast.success(res.alreadyRunning
      ? 'Auto-run already in progress'
      : (opts.includeVideo ? 'Auto-run started (with video)' : 'Auto-run started'));
  };

  const handleCancelAutoRun = async () => {
    await cancelPipelineAutoRunText(issueId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Couldn’t cancel text auto-run');
    });
  };

  // Persist length-profile changes from the header picker. The patch is a
  // flat issue-level patch (no `stages.*` envelope) so the issue sanitizer
  // routes lengthProfile / pageTarget / minutesTarget straight onto the record.
  const handleLengthChange = async (patch) => {
    setLengthProfileSaving(true);
    updatePipelineIssue(issueId, patch, { silent: true })
      .then(applyIssueUpdate)
      .catch((err) => { toast.error(err.message || 'Couldn’t save length profile'); })
      .finally(() => setLengthProfileSaving(false));
  };

  const handleArcRoleChange = async (arcRole) => {
    setArcRoleSaving(true);
    updatePipelineIssue(issueId, { arcRole }, { silent: true })
      .then(applyIssueUpdate)
      .catch((err) => { toast.error(err.message || 'Couldn’t save arc role'); })
      .finally(() => setArcRoleSaving(false));
  };

  // Persist genConfig changes from the header settings drawer. The active
  // visual stage owns the config record (we keep per-stage genConfig so a
  // user can pin "codex" for comicPages but "local" for storyboards).
  const handleGenConfigChange = async (next) => {
    setGenConfigSaving(true);
    const updated = await updatePipelineIssue(issueId, {
      stages: { [stageId]: { genConfig: next } },
    }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Couldn’t save generation settings');
      return null;
    }).finally(() => setGenConfigSaving(false));
    applyIssueUpdate(updated);
  };

  const activeLockStageIds = useMemo(() => lockStageIdsForTab(stageId), [stageId]);
  const activeStageLocked = activeLockStageIds.some((id) => issue?.stages?.[id]?.locked === true);
  const canLockActiveStage = activeLockStageIds.length > 0;

  // Toggle the per-stage lock for the currently-active tab. Routes through
  // the generic issue PATCH path so the issue sanitizer + write queue handle
  // the merge; the server enforces the lock semantics at the regenerate
  // boundary (textStages.generateStage, visualStages.enqueueXxx, etc.).
  // The merged Comic tab owns both text (`comicScript`) and render/page
  // artifacts (`comicPages`), so it toggles both persisted stages together.
  const { busy: stageLockSaving, toggle: toggleStageLock } = useLockToggle({
    patchFn: (next) => {
      const stages = Object.fromEntries(activeLockStageIds.map((id) => [id, { locked: next }]));
      return updatePipelineIssue(issueId, { stages }, { silent: true });
    },
    onSuccess: applyIssueUpdate,
    lockedMessage: `${PIPELINE_STAGE_LABELS[stageId]} locked — regeneration is now blocked`,
    unlockedMessage: `${PIPELINE_STAGE_LABELS[stageId]} unlocked`,
    errorMessage: `${PIPELINE_STAGE_LABELS[stageId]} lock update failed`,
  });
  const handleStageLockToggle = () => {
    if (!issue || !canLockActiveStage) return;
    toggleStageLock(activeStageLocked);
  };

  // `forIssueId` is bound at render, so a stage-only result from a run that
  // started on another issue is not merged into this one.
  const handleStageUpdate = (forIssueId, id, updatedStage, updatedIssue) => {
    if (updatedIssue) {
      applyIssueUpdate(updatedIssue);
      return;
    }
    setIssue((prev) => prev && prev.id === forIssueId ? ({
      ...prev,
      stages: { ...prev.stages, [id]: updatedStage },
    }) : prev);
  };

  // Surface parent-season + arc lock state on the strip — generation actions
  // routed through generateSeasonEpisodes / arc-resolve are gated on these
  // server-side, so the user sees WHY the buttons inside each stage panel
  // refuse to fire. The lock indicator replaces the status dot when locked
  // because lock > status (a locked stage's status is frozen by definition).
  // Per-stage locks (issue.stages.{id}.locked) layer on top — they refuse
  // regeneration of one stage while sibling stages remain runnable. The
  // pill trailing element prefers per-stage lock first, then the arc/season-
  // wide lock, then the status dot.
  const parentSeason = useMemo(() => {
    if (!series?.seasons || !issue?.seasonId) return null;
    return series.seasons.find((s) => s.id === issue.seasonId) || null;
  }, [series?.seasons, issue?.seasonId]);
  const seasonLocked = parentSeason?.locked === true;
  const arcLocked = series?.locked?.arc === true;
  const ambientLockHint = seasonLocked
    ? `Volume ${parentSeason.number || ''} is locked — unlock it on the Arc Canvas to enable regeneration`
    : arcLocked
      ? 'Arc is locked — unlock it on the Arc Canvas to enable regeneration'
      : null;

  const stageTabs = useMemo(() => PIPELINE_TAB_STAGES
    // Audio is only meaningful when the series ships video — comic-only
    // series don't render dialogue as sound, so the tab is hidden to keep
    // the strip uncluttered. Showing the audio data still works for users
    // who navigate to `/pipeline/issues/:id/audio` directly.
    .filter((id) => id !== 'audio' || series?.targetFormat !== 'comic')
    .map((id) => {
      const status = issue?.stages?.[id]?.status || 'empty';
      const tabLockStageIds = lockStageIdsForTab(id);
      const stageLocked = tabLockStageIds.some((lockId) => issue?.stages?.[lockId]?.locked === true);
      const tabLockHint = stageLocked
        ? `${PIPELINE_STAGE_LABELS[id]} stage is locked — unlock it to regenerate`
        : ambientLockHint;
      const trailing = tabLockHint
        // biome-ignore lint/correctness/useJsxKeyInIterable: this callback returns an object, not JSX — `trailing` is passed as a prop, so it needs no key.
        ? <Lock size={11} className="text-port-warning" aria-label={tabLockHint} />
        // biome-ignore lint/correctness/useJsxKeyInIterable: this callback returns an object, not JSX — `trailing` is passed as a prop, so it needs no key.
        : <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[status] || STATUS_DOT.empty}`} aria-hidden="true" />;
      return {
        id,
        label: PIPELINE_STAGE_LABELS[id],
        icon: STAGE_ICONS[id],
        trailing,
      };
    }), [issue, series?.targetFormat, ambientLockHint]);

  // Active-tab specific banner: prefer per-stage lock when the current tab is
  // locked, fall back to the arc/season-wide message otherwise.
  const lockHint = activeStageLocked
    ? `${PIPELINE_STAGE_LABELS[stageId]} stage is locked — unlock it to regenerate`
    : ambientLockHint;

  const statusStages = stageTabs.map((tab) => tab.id).filter((id) => id !== 'nouns');
  const status = describePipelineIssueStatus(issue, {
    stages: statusStages,
    labels: PIPELINE_STAGE_LABELS,
    autoRunActive,
    latest,
    activeStage: stageId,
  });
  const runNext = () => {
    if (status?.next?.id === 'cancel-auto-run') handleCancelAutoRun();
    else if (status?.next?.id === 'goto') navigate(`/pipeline/issues/${issueId}/${status.next.stage}`);
  };

  // Effects run after the route's first render. Gate on identity as well as
  // loading so the prior issue can never appear beneath the newly selected URL.
  if (loading || (issue && issue.id !== issueId)) {
    return (
      <PageSkeleton
        header="bar"
        label="Loading pipeline issue"
        fullHeight
        padded
        barClassName="p-4 md:p-6"
        bodyClassName="p-4 md:p-6"
        headerRowClass="flex items-center justify-between gap-3 flex-wrap"
        titleWidthClass="w-64"
        tabs={stageTabs.length}
        cards={2}
        sidebar={false}
      />
    );
  }
  if (!issue) return null;

  const StageComponent = STAGE_COMPONENTS[stageId];
  const isVisualStage = stageId in VISUAL_STAGE_LABELS;

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="p-4 md:p-6 border-b border-port-border space-y-3">
        <div className="flex items-center gap-3 flex-wrap text-sm">
          <Link to="/pipeline" className="text-gray-400 hover:text-white inline-flex items-center gap-1">
            <ArrowLeft size={14} /> All Series
          </Link>
          {series ? (
            <>
              <span className="text-gray-600">/</span>
              <Link to={`/pipeline/series/${series.id}`} className="text-gray-400 hover:text-white truncate max-w-[200px]">
                {series.name}
              </Link>
            </>
          ) : null}
          <span className="text-gray-600">/</span>
          <span className="text-white truncate">#{issue.number} {issue.title}</span>
        </div>

        <RecordThreadsStrip kind="issue" id={issue.id} label={`#${issue.number} ${issue.title}`} />

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h1
            className="min-w-0 line-clamp-2 break-words text-xl font-bold text-white"
            title={`#${issue.number} — ${issue.title}`}
          >
            #{issue.number} — {issue.title}
          </h1>
          <div className="flex items-center gap-2 flex-wrap">
            <ArcRolePicker
              issue={issue}
              arcRoles={arcRoles}
              onChange={handleArcRoleChange}
              disabled={autoRunStarting || autoRunActive || arcRoleSaving}
            />
            <LengthProfilePicker
              issue={issue}
              onChange={handleLengthChange}
              disabled={autoRunStarting || autoRunActive || lengthProfileSaving}
            />
            {series ? (
              <SeriesLlmPicker
                series={series}
                onSeriesUpdate={setSeries}
                disabled={autoRunStarting || autoRunActive}
              />
            ) : null}
            <button
              type="button"
              onClick={() => handleAutoRun({})}
              disabled={autoRunStarting || autoRunActive || arcRoleSaving || lengthProfileSaving || genConfigSaving}
              className="port-btn port-btn-primary gap-2"
              title={lengthProfileSaving ? 'Saving length profile…' : genConfigSaving ? 'Saving visual settings…' : 'Run idea → prose → (comic script + teleplay) end to end'}
            >
              {autoRunStarting || autoRunActive ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              Auto-run text
            </button>
            <button
              type="button"
              onClick={() => handleAutoRun({ includeVideo: true })}
              disabled={autoRunStarting || autoRunActive || arcRoleSaving || lengthProfileSaving || genConfigSaving}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-port-card border border-port-accent/40 text-white text-sm font-medium disabled:opacity-50 hover:bg-port-accent/10"
              title={lengthProfileSaving ? 'Saving length profile…' : genConfigSaving ? 'Saving visual settings…' : 'Run text stages and then kick off episode video via Creative Director (burns GPU)'}
            >
              {autoRunStarting || autoRunActive ? <Loader2 size={14} className="animate-spin" /> : <Clapperboard size={14} />}
              Run everything (incl. video)
            </button>
            {isVisualStage && (
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center p-2 rounded-lg bg-port-card border border-port-border text-gray-300 hover:text-white hover:border-port-accent/50"
                title={`${VISUAL_STAGE_LABELS[stageId]} generation settings`}
                aria-label={`${VISUAL_STAGE_LABELS[stageId]} generation settings`}
              >
                <Settings size={16} />
              </button>
            )}
            {canLockActiveStage ? (
              <button
                type="button"
                onClick={handleStageLockToggle}
                disabled={stageLockSaving || autoRunStarting || autoRunActive}
                aria-pressed={activeStageLocked}
                title={activeStageLocked
                  ? `Unlock ${PIPELINE_STAGE_LABELS[stageId]} — allows regeneration again`
                  : `Lock ${PIPELINE_STAGE_LABELS[stageId]} — blocks regeneration of this stage; siblings stay runnable`}
                aria-label={activeStageLocked ? `Unlock ${PIPELINE_STAGE_LABELS[stageId]}` : `Lock ${PIPELINE_STAGE_LABELS[stageId]}`}
                className={`inline-flex items-center justify-center p-2 rounded-lg border text-sm transition-colors disabled:opacity-40 ${
                  activeStageLocked
                    ? 'bg-port-warning/10 text-port-warning border-port-warning/40 hover:bg-port-warning/20'
                    : 'bg-port-card text-gray-300 border-port-border hover:text-white hover:border-port-accent/40'
                }`}
              >
                {stageLockSaving
                  ? <Loader2 size={16} className="animate-spin" />
                  : (activeStageLocked ? <Lock size={16} /> : <Unlock size={16} />)}
              </button>
            ) : null}
          </div>
        </div>

        <RecordStatusLine status={status} nextAction={status?.next} onNextAction={runNext} />
      </div>

      {/* Stage tabs */}
      <TabPills
        tabs={stageTabs}
        activeTab={stageId}
        onChange={(id) => navigate(`/pipeline/issues/${issueId}/${id}`)}
        ariaLabel="Pipeline stages"
        controlsIdPrefix="pipeline-stage-panel"
      />

      {lockHint ? (
        <div className="px-4 md:px-6 py-1.5 border-b border-port-border bg-port-warning/5 text-xs text-port-warning flex items-center gap-1.5">
          <Lock size={11} /> {lockHint}.
        </div>
      ) : null}

      {/* Active stage panel */}
      <TabPanel prefix="pipeline-stage-panel" tabId={stageId} className="flex-1 overflow-auto p-4 md:p-6 space-y-4">
        <CatalogCastPanel
          refKind="issue"
          refId={issue.id}
          refLabel={issue.title ? `#${issue.number} ${issue.title}` : `issue #${issue.number}`}
        />
        {StageComponent ? (
          <Suspense fallback={<PageSkeleton header="none" label="Loading stage" cards={3} sidebar={false} />}>
            <StageComponent
              issue={issue}
              series={series}
              onStageUpdate={(id, updatedStage, updatedIssue) => handleStageUpdate(issue.id, id, updatedStage, updatedIssue)}
              onSeriesUpdate={setSeries}
              actionsGated={arcRoleSaving || lengthProfileSaving || genConfigSaving}
            />
          </Suspense>
        ) : (
          <div className="text-gray-500 text-sm">Unknown stage.</div>
        )}
        {/* Calibrated quality judge (#2167) — qualityScore = judge − slop. Renders
            only for text stages with drafted content (the panel self-gates). */}
        {MANUSCRIPT_STAGE_IDS.includes(stageId) ? (
          <IssueJudgePanel issue={issue} stageId={stageId} />
        ) : null}
        {/* Raw auto-run progress frames — the only place JSON renders, collapsed. */}
        {frames.length > 0 ? (
          <details className="mt-6 text-xs text-gray-600">
            <summary className="cursor-pointer text-gray-500">Debug details · auto-run frames ({frames.length})</summary>
            <pre className="mt-2 p-3 bg-port-bg border border-port-border rounded overflow-auto max-h-64">{frames.map((f) => JSON.stringify(f)).join('\n')}</pre>
          </details>
        ) : null}
      </TabPanel>

      {/* Per-stage generation settings — only available on visual stages. */}
      {isVisualStage && (
        <Drawer
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          title={`${VISUAL_STAGE_LABELS[stageId]} — Generation settings`}
          size="md"
          closeLabel="Close generation settings"
        >
          <VisualGenSettingsPanel
            value={issue.stages?.[stageId]?.genConfig || null}
            onChange={handleGenConfigChange}
            stageLabel={VISUAL_STAGE_LABELS[stageId]}
            series={series}
          />
        </Drawer>
      )}
    </div>
  );
}
