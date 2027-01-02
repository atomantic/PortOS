/**
 * Render history gallery for a Creative Commission's detail page (#2657).
 *
 * Every scheduled/manual fire records a run pointing at the Creative Director
 * project it produced (`run.projectId`). This gallery resolves each run's project
 * to its representative produced asset (via ProjectPreview / selectProjectPreview)
 * so the user SEES what the commission has made — video/image thumbnails with a
 * play affordance — instead of a list of text rows. Each card also carries the
 * run's status, a "View output" deep link into the Creative Director, and the
 * per-run 👍/👎 + note control that steers the next scheduled run.
 *
 * `projectsById` is a `Map<projectId, project>` the parent page fetches once (the
 * CD list route returns full, non-slim payloads, so previews compute with no
 * extra per-card fetch). A run whose project hasn't loaded yet (or was pruned)
 * degrades to a state-only card ("Render removed" once loaded) with no "View output"
 * link; removed renders collapse into one expandable row below the live cards.
 */

import { useEffect, useMemo, useState } from 'react';
import { commissionOutputLink } from '../../../../server/lib/creative/commissionProduction.js';
import { Link } from '../../lib/router/index.js';
import { ExternalLink, Film, Trash2 } from '../icons';
import ProjectPreview from '../creative-director/ProjectPreview.jsx';
import VideoGifExport from '../media/VideoGifExport.jsx';
import { previewMaxWidthClass, selectProjectPreview } from '../../lib/creativeDirectorPreview.js';
import { stepResultLink } from '../../lib/creativeDirectorPlan.js';
import { timeAgo } from '../../lib/formatters';

import { canRemoveCommissionRun } from '../../../../server/lib/creative/creativeCommissionSpec.js';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import { useConfirmDelete } from '../../hooks/useConfirmDelete.js';
import { sketchReaction } from '../ideas/ideaRows';
import { RunFeedback } from './RunFeedback.jsx';
import RunReason from './RunReason.jsx';
import SketchSetRun, { SketchLink } from './SketchSetRun.jsx';

// Launch status (`run.status`) is written once when the commission fires and never
// advances, so only a skipped/failed launch is worth printing. The render's real
// state comes from the Creative Director project.
const LAUNCH_PROBLEM_CLASS = {
  skipped: 'text-port-warning',
  failed: 'text-port-error',
};

export const PROJECT_STATE = {
  complete: ['Complete', 'text-port-success'],
  rendering: ['Rendering', 'text-port-accent'],
  stitching: ['Stitching', 'text-port-accent'],
  planning: ['Planning', 'text-port-accent'],
  draft: ['Draft', 'text-port-text-muted'],
  paused: ['Paused', 'text-port-warning'],
  failed: ['Failed', 'text-port-error'],
};

// A project that ended or waits says why: it stopped, or its finished video lacks something.
const SAYS_WHY = ['paused', 'failed', 'complete'];

// How long the finished clip or track of a commission plays, and why it is that long. Null for other work.
function lengthNote(project) {
  const isTrack = project?.directive?.constraints?.targetAbility === 'music';
  const seconds = isTrack ? project.musicBed?.durationSec : project?.plan?.steps?.findLast((step) => step.toolName === 'media_enqueueVideoJob' && step.status === 'done')?.result?.durationSeconds;
  if (!seconds) return null;
  const played = Math.round(seconds);
  if (project.directive?.constraints?.generation?.durationMode === 'auto') return `${played} seconds, chosen by the Creative Director`;
  const set = project.targetDurationSeconds;
  if (played >= set - 1) return `${played} seconds`;
  return `${played} seconds. You set ${set}, but the ${isTrack ? 'music engine made a shorter track' : 'renderer made a shorter clip'}.`;
}

// The series a finished series run made. Its project has no picture or video of its own to show.
function seriesLink(project) {
  if (project?.status !== 'complete' || project.directive?.constraints?.targetAbility !== 'series') return null;
  return (project.plan?.steps || []).map(stepResultLink).find((link) => link?.label === 'Open series') || null;
}

// A reaction from while the run was made still steers the next one, so it stays on the card until the finished work has its own.
const hasOnlyRunReaction = (run, { rating, note }, reaction) => !rating && !note && reaction?.id === `cfeedback-${run.id}`;

function renderState(run, project, {
  projectsLoading,
  projectsError,
  projectsHydrated,
  sketchesLoading,
  sketchesError,
  sketchesHydrated,
  hasSketches,
}) {
  if (run.synthTrackId) return PROJECT_STATE.complete;
  if (project) return PROJECT_STATE[project.status] || (project.status ? [project.status, 'text-port-text-muted'] : null);
  if (!run.projectId) return null;
  if (projectsLoading) return ['Loading…', 'text-port-text-muted'];
  if (projectsError || !projectsHydrated) return ['Unavailable', 'text-port-warning'];
  if (hasSketches) return ['Project deleted', 'text-port-text-muted'];
  if (sketchesLoading) return ['Loading…', 'text-port-text-muted'];
  if (sketchesError || !sketchesHydrated) return ['Unavailable', 'text-port-warning'];
  return ['Render removed', 'text-port-text-muted'];
}

/**
 * `sketchesByRun` holds the newest sketches by run id; null while they load or when the initial read failed.
 * A sketch set has several. A finished render has one for each thing it made, and none when it finished before they were kept.
 */
export default function RenderHistory({
  runs,
  feedback,
  projectsById,
  projectsLoading,
  projectsError = null,
  projectsReady = !projectsLoading && !projectsError,
  focusRunId,
  onRate,
  onRemoveRun,
  sketchesByRun,
  sketchesLoading = false,
  sketchesError = null,
  sketchesReady = sketchesByRun !== null && !sketchesLoading && !sketchesError,
  onRateSketch,
  onSketchesLoaded,
}) {
  const { confirmingId, requestDelete, cancelDelete } = useConfirmDelete();
  const [removingId, setRemovingId] = useState(null);
  const confirmRemove = async (id) => {
    if (removingId) return;
    setRemovingId(id);
    try {
      await onRemoveRun(id);
    } finally {
      setRemovingId(null);
      cancelDelete();
    }
  };
  // Newest-first, memoized so the copy+reverse doesn't run on every render.
  const orderedRuns = useMemo(() => [...(runs || [])].reverse(), [runs]);
  // Latest reaction per run (last write wins), so the run reflects its most
  // recent rating.
  const feedbackByRun = useMemo(() => {
    const map = {};
    for (const f of feedback || []) { if (f?.runId) map[f.runId] = f; }
    return map;
  }, [feedback]);

  // Scroll the deep-linked run (`?run=<id>` from a scheduled-run notification)
  // into view once its card has rendered. Keyed on the run set too, so a card
  // that only appears after the run list loads still gets focused.
  const hasFocusRun = !!focusRunId && orderedRuns.some((r) => r.id === focusRunId);
  useEffect(() => {
    if (!hasFocusRun) return;
    const el = document.getElementById(`commission-run-${focusRunId}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [hasFocusRun, focusRunId]);

  if (orderedRuns.length === 0) {
    return (
      <div className="border border-dashed border-port-border rounded-lg p-10 text-center">
        <Film className="w-8 h-8 text-port-text-muted mx-auto mb-3" aria-hidden="true" />
        <p className="text-port-text-muted mb-1">No renders yet</p>
        <p className="text-port-text-muted text-sm">
          When this commission fires — on its schedule or via “Run now” — each render shows up here.
        </p>
      </div>
    );
  }

  const gridClass = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] items-start gap-4';
  const projectsHydrated = projectsReady && !projectsLoading && !projectsError;
  const sketchesHydrated = sketchesReady && !sketchesLoading && !sketchesError;
  const isDeleted = (r) => !!r.projectId && projectsHydrated && !projectsById.get(r.projectId);
  // What the run made stays in the Ideas feed when its project is deleted, so the run still shows it.
  // Only conclude a run is removed after both project and sketch hydration succeeded without error.
  const isRemoved = (r) => isDeleted(r) && sketchesHydrated && !sketchesByRun?.get(r.id)?.length;
  const liveRuns = orderedRuns.filter((r) => !isRemoved(r));
  const removedRuns = orderedRuns.filter(isRemoved);
  const focusIsRemoved = removedRuns.some((r) => r.id === focusRunId);
  const renderCard = (r) => {
    const made = sketchesByRun?.get(r.id);
    const project = r.projectId ? projectsById.get(r.projectId) : null;
    // A finished render's one idea; a set shows its ideas as tiles.
    const idea = !r.sketchIds && made?.length === 1 && made[0].status !== 'deleted' ? made[0] : null;
    return <RunCard
      key={r.id}
      run={r}
      project={project}
      focused={r.id === focusRunId}
      projectsLoading={projectsLoading}
      projectsError={projectsError}
      projectsHydrated={projectsHydrated}
      sketchesLoading={sketchesLoading}
      sketchesError={sketchesError}
      sketchesHydrated={sketchesHydrated}
      hasSketches={Boolean(made?.length)}
      current={feedbackByRun[r.id]}
      onRate={onRate}
      idea={idea}
      onlySketch={idea && !hasOnlyRunReaction(r, idea, feedbackByRun[r.id]) ? idea : null}
      onRateSketch={onRateSketch}
      sketches={(r.sketchIds || made?.length > 1 || (made?.length && !project)) && (sketchesByRun ? (
        <SketchSetRun run={r} sketches={made} onRateSketch={onRateSketch} onSketchesLoaded={onSketchesLoaded} />
      ) : sketchesError && !sketchesLoading ? (
        <p className="text-xs text-port-text-muted">Sketches unavailable</p>
      ) : <p role="status" className="text-xs text-port-text-muted">Loading sketches…</p>)}
      removeControl={onRemoveRun && canRemoveCommissionRun(r) ? (
        confirmingId === r.id ? (
          <ConfirmButtonPair
            prompt="Remove this history entry?"
            confirmText="Remove"
            busy={removingId === r.id}
            busyText="Removing…"
            onCancel={cancelDelete}
            onConfirm={() => confirmRemove(r.id)}
            stacked
          />
        ) : (
          <button
            type="button"
            onClick={() => requestDelete(r.id)}
            disabled={removingId !== null}
            className="inline-flex min-h-10 pointer-coarse:min-h-11 self-start items-center gap-1.5 rounded border border-port-border px-2 text-xs text-port-text-muted hover:text-port-error disabled:opacity-50"
          >
            <Trash2 size={14} aria-hidden="true" /> Remove run
          </button>
        )
      ) : null}
    />;
  };

  return (
    <div className="space-y-3">
      {liveRuns.length > 0 && <div className={gridClass}>{liveRuns.map(renderCard)}</div>}
      {removedRuns.length > 0 && (
        <details open={focusIsRemoved || undefined} className="border border-port-border rounded-lg bg-port-card/50">
          <summary className="cursor-pointer px-3 py-2 text-sm text-port-text-muted">
            {removedRuns.length === 1
              ? '1 older render is no longer available'
              : `${removedRuns.length} older renders are no longer available`}
          </summary>
          <div className={`${gridClass} p-3 pt-1`}>{removedRuns.map(renderCard)}</div>
        </details>
      )}
    </div>
  );
}

function RunCard({
  run: r,
  project,
  focused,
  projectsLoading,
  projectsError,
  projectsHydrated,
  sketchesLoading,
  sketchesError,
  sketchesHydrated,
  hasSketches,
  current,
  onRate,
  idea,
  onlySketch,
  onRateSketch,
  sketches,
  removeControl,
}) {
  const state = renderState(r, project, {
    projectsLoading,
    projectsError,
    projectsHydrated,
    sketchesLoading,
    sketchesError,
    sketchesHydrated,
    hasSketches,
  });
  const preview = selectProjectPreview(project);
  const launchProblem = LAUNCH_PROBLEM_CLASS[r.status];
  const length = lengthNote(project);
  const destination = commissionOutputLink(project?.commissionOutput);
  const series = preview.kind === 'none' ? seriesLink(project) : null;
  const reason = (launchProblem && (r.reason || r.error)) || (SAYS_WHY.includes(project?.status) && project.failureReason);
  const compact = !sketches && preview.kind === 'none';
  const output = project && (
    <Link to={`/creative-director/${encodeURIComponent(r.projectId)}`} className="text-port-accent hover:underline inline-flex items-center gap-1 text-xs font-medium py-1">
      View output <ExternalLink className="size-3.5" aria-hidden="true" />
    </Link>
  );
  const ideaLink = !sketches && idea && <SketchLink sketch={idea} />;
  return (
    <div
      id={`commission-run-${r.id}`}
      className={`min-w-0 wrap-anywhere bg-port-card border rounded-xl overflow-hidden shadow-sm ${compact || sketches ? 'col-span-full' : ''} ${focused ? 'border-port-accent ring-1 ring-port-accent' : 'border-port-border'}`}
    >
      {!compact && !sketches && (
        <div className="bg-port-bg">
          <div className={`mx-auto w-full ${previewMaxWidthClass(project.aspectRatio)} [&>div]:rounded-none [&>div]:border-0`}>
            <ProjectPreview project={project} to={`/creative-director/${encodeURIComponent(r.projectId)}`} />
          </div>
        </div>
      )}
      <div className={`flex gap-x-4 gap-y-2 p-3 ${compact ? 'flex-wrap items-center' : 'flex-col'}`}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {compact && project && !series && (
            <ProjectPreview compactEmpty project={project} to={`/creative-director/${encodeURIComponent(r.projectId)}`} />
          )}
          {state && (
            <span className={`inline-flex items-center gap-1.5 font-semibold ${state[1]}`}>
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{state[0]}
            </span>
          )}
          {launchProblem && (
            <span className={launchProblem}>
              {r.status}{r.skippedCount > 1 ? ` ×${r.skippedCount}` : ''}
            </span>
          )}
          {compact && !project && !r.projectId && !r.synthTrackId && <span className="text-port-text-muted">no render</span>}
          <span className="text-port-text-muted">{timeAgo(r.ranAt)}</span>
          {r.trigger === 'manual' && <span className="text-[10px] uppercase tracking-wide text-port-text-muted">manual</span>}
          {length && <span className="text-port-text-muted">Length: {length}</span>}
          {compact && output}
          {compact && ideaLink}
          {r.synthTrackId && (
            <Link to={`/music/daw/track/${encodeURIComponent(r.synthTrackId)}`} className="port-btn port-btn-secondary">Open Synth draft</Link>
          )}
          {destination && <Link to={destination.to} className="port-btn port-btn-secondary">Open {destination.label}</Link>}
          {series && <Link to={series.to} className="port-btn port-btn-secondary">{series.label}</Link>}
        </div>

        {reason && <p className="text-xs text-port-text break-words"><RunReason reason={reason} /></p>}
        {r.note && <p className="text-xs text-port-warning break-words">{r.note}</p>}

        {sketches}

        {!compact && (output || ideaLink) && (
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <div className="flex flex-wrap items-center gap-x-3 text-xs">{output}{ideaLink}</div>
            {preview.kind === 'video' && <VideoGifExport compact key={preview.jobId} videoId={preview.jobId} />}
          </div>
        )}

        {r.tasteRecipe
          ? <TasteRecipeSummary recipe={r.tasteRecipe} output={r.musicOutput || project?.musicBed} />
          : project?.musicBed && <MusicEngineNote output={project.musicBed} />}

        {removeControl}

        {r.projectId && !sketches && onRate && (
          <div className={compact ? 'min-w-0 flex-[1_1_17rem] max-w-sm ml-auto' : 'border-t border-port-border pt-2'}>
            {onlySketch
              ? <RunFeedback sketch runId={onlySketch.id} name={onlySketch.title} current={{ ...sketchReaction(onlySketch), tags: current?.tags }} onRate={onRateSketch} tasteAware={!!r.tasteRecipe} />
              : <RunFeedback runId={r.id} current={current} onRate={onRate} tasteAware={!!r.tasteRecipe} />}
          </div>
        )}
      </div>
    </div>
  );
}

function TasteRecipeSummary({ recipe, output }) {
  return (
    <div className="rounded border border-port-border bg-port-bg/60 p-2 space-y-1.5 text-xs">
      <div className="flex flex-wrap gap-1">
        {(recipe.anchors || []).map((anchor, index) => (
          <span key={`${anchor.kind}-${anchor.name}-${index}`} className="rounded bg-port-accent/15 px-1.5 py-0.5 text-port-accent">
            {anchor.name}{anchor.artist ? ` · ${anchor.artist}` : ''}
          </span>
        ))}
      </div>
      <p className="text-port-text-muted">
        {recipe.explorationPercent}% exploration · {recipe.window} window · recipe v{recipe.version}
      </p>
      <p className="text-port-text-muted truncate" title={recipe.sourceVersion}>
        Source {recipe.sourceHash || 'unknown'}
      </p>
      {output && <MusicEngineNote output={output} />}
    </div>
  );
}

function MusicEngineNote({ output }) {
  return (
    <p className="text-xs text-port-text-muted">
      Music rendered with {output.engine || 'default engine'}{output.modelId ? ` · ${output.modelId}` : ''}
    </p>
  );
}
