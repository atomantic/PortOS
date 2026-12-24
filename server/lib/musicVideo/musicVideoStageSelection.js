/**
 * Music Video stage facts, the one `done` map and current-stage selection shared by the summary and `deriveStages` (#18453).
 *
 * Steps finish when the work is done (#25767): approvals gate unattended runs, not steps.
 * Callers pass the inputs only they own (readiness, publish progress); client decoration and actions stay client-side.
 */
import { composedDrawsLyrics, isLayeredComposition, sceneRenderReady } from './musicVideoLayers.js';
import { blenderShotsReady } from './musicVideoBlender.js';
import { AUTONOMOUS_LIVE_STATUSES } from './musicVideoAutonomous.js';
import { musicVideoCompletionOverride } from './musicVideoCompletion.js';
import { previzCoversShots } from './musicVideoPreviz.js';
import { isNonBlankStr } from '../textUtils.js';
import { shotSheetDoneProgress } from './musicVideoShotSheet.js';

/** A production run in one of these states can still be resumed (or is live). */
export const RESUMABLE_RUN_STATUSES = new Set(['running', 'stopped', 'limit-reached', 'blocked', 'needs-replan', 'awaiting-video']);

/** Footage-optional modes draw their own picture, so scene footage never gates Shots. */
export const FOOTAGE_OPTIONAL_MODES = new Set(['code', 'document', 'eidoverse', 'blender']);

/** Stage ids in the order the director decides them; optional stages are never "current". */
export const STAGE_ORDER = [
  { id: 'story', optional: true },
  { id: 'setup' },
  { id: 'board' },
  { id: 'cast-sets' },
  { id: 'previz', optional: true },
  { id: 'produce' },
  { id: 'review' },
  { id: 'publish' },
];

/** The live production run, else the latest: the run whose cap and status a project shows. */
export const currentRun = (project) => {
  const runs = Array.isArray(project?.productionRuns) ? project.productionRuns : [];
  return runs.find((r) => RESUMABLE_RUN_STATUSES.has(r.status)) || runs[runs.length - 1] || null;
};

/** A footage mode needs at least one scene and every scene render-ready; self-drawn modes skip the gate. */
export function footageReady(project) {
  if (FOOTAGE_OPTIONAL_MODES.has(project?.composition?.mode || 'concat')) return true;
  const scenes = project?.scenes || [];
  const layered = isLayeredComposition(project);
  return scenes.length > 0 && scenes.every((scene) => sceneRenderReady(scene, { layered, scenes, assetMarks: project.assetMarks }));
}

/** A code video is composed once it was generated or the director holds sections to render. */
export const codeComposed = (project) => {
  const code = project?.composition?.codeVideo;
  return !!code?.generatedAt || (code?.sections || []).length > 0;
};

/** A Blender film is composed once every shot has a complete, current final render (`project.blenderShots`). */
export const blenderShotsDone = (project) => blenderShotsReady(project?.blenderShots);

export function composeDone(project, mode = project?.composition?.mode || 'concat') {
  const composition = project?.composition || {};
  if (mode === 'composed') return composition.noTypography === true || (composition.textCues || []).length > 0 || composedDrawsLyrics(project);
  if (mode === 'document') return !!composition.document;
  if (mode === 'eidoverse') return !!composition.eidoverseScene?.inlineScript;
  if (mode === 'code') return codeComposed(project);
  if (mode === 'blender') return blenderShotsDone(project);
  return true;
}

// The editable art-direction fields the Look step (and the art approval) needs.
export const ART_DIRECTION_FIELDS = [['cast', 'cast'], ['environments', 'sets'], ['visualLanguage', 'visual language'], ['motionLanguage', 'motion']];

/**
 * What the Look still lacks: the unwritten art-direction fields (`missing`, by
 * label) and the chosen visual guide (null when none is chosen or it was
 * deleted). `ready` is true once both exist.
 */
export function artDirectionGaps(project) {
  const draft = project?.productionReview?.draft || {};
  const missing = ART_DIRECTION_FIELDS.filter(([key]) => !isNonBlankStr(draft[key])).map(([, label]) => label);
  const guide = (project?.devArtifacts || []).find((a) => a.id === draft.guideArtifactId && !a.deleted) || null;
  return { missing, guide, ready: missing.length === 0 && !!guide };
}

/** A final render that no scene edit has made stale since. */
const currentFinalRender = (project) => !!project?.renderHistoryId && project.renderDependencyState?.status !== 'stale';

/** The film is made: a current final render, or the director's completion mark. */
export const filmFinished = (project) => currentFinalRender(project) || musicVideoCompletionOverride(project) === true;

/**
 * Lyric half of Song: lyrics imported and their word timings verified (or an
 * explicit instrumental exception). `readiness.alignment` is the server's
 * verdict; the draft is the fallback before readiness loads. `ok` also holds
 * once the storyboard is approved, which implies both, or the final is rendered.
 */
export function lyricSetupState(project, readiness = project?.productionReadiness) {
  const draft = project?.productionReview?.draft || {};
  const instrumental = draft.lyricsMode === 'instrumental';
  const lines = (project?.lyricCues || []).filter((cue) => isNonBlankStr(cue?.text)).length;
  const alignment = readiness?.alignment?.status || (instrumental ? 'instrumental' : draft.timingStatus === 'verified' ? 'verified' : 'provisional');
  const imported = instrumental || lines > 0;
  const verified = alignment === 'verified' || alignment === 'instrumental';
  return {
    instrumental, lines, alignment, imported, verified,
    ok: !!readiness?.storyboard?.approved || currentFinalRender(project) || (imported && verified),
  };
}

const APPROVAL_REQUIRED = 'MUSIC_VIDEO_APPROVAL_REQUIRED';
const needsApprovalCode = (run) => run?.stopCode === APPROVAL_REQUIRED || run?.errorCode === APPROVAL_REQUIRED;

/** A production run parked on its rendered pilot, before paid bulk generation. */
export const pilotProofParked = (run, readiness) => run?.status === 'blocked' && !!run.pilot?.scenes?.length && !readiness?.proof?.approved;

/** True while a production run or autopilot has stopped for an approval only the director can give. */
export function approvalWaiting(project, run, readiness) {
  const auto = project?.autonomousRun;
  if (auto?.status === 'needs-human' && needsApprovalCode(auto)) return true;
  if (!run || run.status === 'running' || !RESUMABLE_RUN_STATUSES.has(run.status)) return false;
  return needsApprovalCode(run) || pilotProofParked(run, readiness);
}

/**
 * Whether approvals still matter to this project: a production run or autopilot
 * is open, or an autopilot brief is saved and the film is not finished.
 */
export function unattendedRunSetUp(project) {
  return RESUMABLE_RUN_STATUSES.has(currentRun(project)?.status)
    || AUTONOMOUS_LIVE_STATUSES.includes(project?.autonomousRun?.status)
    || (!!project?.automation && !filmFinished(project));
}

/** A document storyboard brings its shots from the authored source, so it has none on the board. */
export const hasDocumentShots = (project) => {
  const draft = project?.productionReview?.draft || {};
  return draft.storyboardSource === 'document' && (draft.storyboard || []).length > 0;
};

// Timed shots cover the song. Plan comes before Look, so the storyboard gate's art prerequisite does not hold it open.
function shotsPlanned(project, readiness) {
  return ((project?.scenes || []).length > 0 || hasDocumentShots(project)) && !!readiness
    && !(readiness.storyboard?.problemItems || []).some((problem) => problem.code !== 'art-unapproved');
}

const everyShotPictured = (scenes) => scenes.length > 0 && scenes.every((scene) => scene.referenceImageId || scene.videoHistoryId);

/**
 * Every step's `done` flag, plus `liveRun`: a run that still owns the project.
 * A run parked short of running whose shots are all done since is finished in
 * fact and holds nothing open, unless it is waiting for an approval.
 * `published` is the caller's own reading of the posting progress.
 */
export function stageDoneState(project, readiness, { published = false } = {}) {
  const run = currentRun(project);
  const finished = filmFinished(project);
  // Once the shot sheet is in use, Shots also waits on every shot being marked Done there.
  const shotsDone = footageReady(project) && composeDone(project) && shotSheetDoneProgress(project)?.all !== false;
  const liveRun = !!run && RESUMABLE_RUN_STATUSES.has(run.status)
    && (run.status === 'running' || (!finished && (!shotsDone || approvalWaiting(project, run, readiness))));
  // Reopened for rework, the storyboard waits for Rework done whatever else is done.
  const reopened = !!project?.storyboardReopenedAt;
  const done = {
    story: !!(project?.concept?.prompt?.trim() || project?.storySummary?.trim() || project?.treatment?.brief?.premise?.trim()),
    setup: finished || (!!(project?.trackId || project?.uploadedAudioFilename) && !!project?.audioAnalysis && lyricSetupState(project, readiness).ok),
    board: !reopened && (finished || !!readiness?.storyboard?.approved || shotsPlanned(project, readiness)),
    'cast-sets': finished || artDirectionGaps(project).ready || everyShotPictured(project?.scenes || []),
    // Optional: every timed shot has a cut in the greybox previz, or the director skipped previz.
    previz: finished || previzCoversShots(project) || !!project?.previzSkippedAt,
    produce: finished || shotsDone,
    review: finished,
    publish: published,
  };
  return { done, liveRun };
}

/** The first required stage not done; a live run pins Shots. A missing key is not done. Falls back to Publish. */
export function selectCurrentStage(done, { liveRun = false } = {}) {
  if (liveRun) return 'produce';
  return STAGE_ORDER.find((stage) => !stage.optional && !done[stage.id])?.id || 'publish';
}
