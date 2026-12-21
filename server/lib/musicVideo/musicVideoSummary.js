/**
 * Music Video project summary projection (#10169).
 *
 * `summarizeMusicVideoProject(project, readiness)` bounded index/picker projection (stage, run status,
 * spend, preview/poster, card badges) and `compareMusicVideoProjectsNewestFirst` for `GET
 * /api/music-video?summary=1` (#10169).
 *
 * `GET /api/music-video?summary=1` returns one bounded record per project — just
 * what the project index card and the header picker render — so the index never
 * ships every project's scenes, excerpts, revisions, runs and reviews. The stage
 * / spend / preview rules mirror `client/src/lib/musicVideoStages.js` and
 * `musicVideoPreview.js`, which still derive them for a full record.
 */
import { isLayeredComposition, sceneTakeProblems } from './musicVideoLayers.js';
import { latestMusicVideoReviewDraft } from './musicVideoReviewDraft.js';
import { supersededStillsCheckpoint } from './musicVideoAutonomous.js';
import { currentRun, selectCurrentStage, shotsFacts } from './musicVideoStageSelection.js';

export { currentRun };
import { isSafeHref } from '../isSafeHref.js';
import { projectSpend } from './musicVideoSpend.js';
import { musicVideoCompletionOverride } from './musicVideoCompletion.js';

/**
 * A verified stale export returns to In Progress; legacy exports keep their stored status.
 * The director's completion mark (musicVideoCompletion.js) decides over both.
 */
export const isMusicVideoCompleted = (project) => project?.isCompleted
  ?? musicVideoCompletionOverride(project)
  ?? (project?.status === 'complete' && project.renderDependencyState?.status !== 'stale');

/** The archive is library-only, independent of workflow and render state. */
export function matchesMusicVideoLibraryFilter(project, filter) {
  if (!filter) return true;
  if (project.libraryArchived === true) return filter === 'archived';
  return filter === 'all' || (filter !== 'archived' && isMusicVideoCompleted(project) === (filter === 'completed'));
}

/**
 * True when the project's word timings came from the full mix but a vocal
 * stem has since been attached: they are provisional until re-aligned.
 */
function isLyricAlignStale(project) {
  const hasWords = (project?.lyricCues || []).some((cue) => (cue.words || []).length > 0);
  return Boolean(hasWords && project.vocalStemFilename && project.lyricAlignSource !== 'vocal-stem');
}


// Plan comes before Look, so the storyboard gate's art prerequisite does not hold Plan open (mirrors the client's deriveStages).
const ART_APPROVAL_PROBLEM = /^Review and approve the current art direction/;

const nonEmptyString = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const imageSrc = (assetId) => (/^(https?:|data:|blob:)/i.test(assetId) || assetId.startsWith('/') ? assetId : `/data/images/${assetId}`);
const imageFallback = (assetId) => (assetId.includes('.') ? null : `/data/images/${assetId}.png`);

// Song is done once its lyrics are in and their timing verified, or the song
// is an explicit instrumental — mirrors the client's lyricSetupState.
function lyricsReady(project, readiness) {
  const draft = project.productionReview?.draft || {};
  const instrumental = draft.lyricsMode === 'instrumental';
  const lines = (project.lyricCues || []).filter((cue) => nonEmptyString(cue?.text)).length;
  const alignment = readiness?.alignment?.status || (instrumental ? 'instrumental' : draft.timingStatus === 'verified' ? 'verified' : 'provisional');
  const verified = alignment === 'verified' || alignment === 'instrumental';
  return Boolean(readiness?.storyboard?.approved) || ((instrumental || lines > 0) && verified);
}

// The first step not yet done; a live production run pins Make. Footage, run and shot-sheet rules are shared with the client.
function currentStage(project, readiness, run) {
  const scenes = project.scenes || [];
  const planned = Boolean(readiness?.storyboard?.approved);
  const { produceDone, liveRun } = shotsFacts(project, { planned, run });
  return selectCurrentStage(project, {
    setup: Boolean(project.trackId || project.uploadedAudioFilename) && Boolean(project.audioAnalysis) && lyricsReady(project, readiness),
    'cast-sets': Boolean(readiness?.art?.approved),
    board: !project.storyboardReopenedAt && (planned || (scenes.length > 0 && Boolean(readiness) && !(readiness.storyboard?.problems || []).some((text) => !ART_APPROVAL_PROBLEM.test(text)))),
    produce: produceDone,
    // A render made before later scene edits no longer counts as the final video — mirrors the client's isFinalRenderStale.
    review: Boolean(project.renderHistoryId) && project.renderDependencyState?.status !== 'stale',
    publish: Object.keys(project.publishKit?.posts || {}).length > 0,
  }, { liveRun });
}

function projectPreview(project) {
  const finalId = nonEmptyString(project.renderHistoryId);
  const video = (jobId, label, src = `/data/videos/${jobId}.mp4`) => ({
    kind: 'video', jobId, src, poster: jobId ? `/data/video-thumbnails/${jobId}.jpg` : null, label,
  });
  if (finalId) return { ...video(finalId, project.renderDependencyState?.status === 'stale' ? 'Previous final' : 'Final video'), source: 'final',
    ...(project.renderDependencyState?.status === 'stale' ? { stale: true } : {}) };

  const draft = latestMusicVideoReviewDraft(project);
  if (draft) return draft;

  const excerpts = Array.isArray(project.excerpts) ? project.excerpts : [];
  const excerpt = [...excerpts].reverse().find((e) => e.status === 'complete' && (e.filename || e.jobId));
  if (excerpt) {
    const jobId = nonEmptyString(excerpt.jobId);
    const filename = nonEmptyString(excerpt.filename);
    return video(jobId, excerpt.label || 'Latest excerpt', filename ? `/data/videos/${filename}` : (jobId ? `/data/videos/${jobId}.mp4` : null));
  }

  const scenes = Array.isArray(project.scenes) ? project.scenes : [];
  for (let i = scenes.length - 1; i >= 0; i -= 1) {
    const jobId = nonEmptyString(scenes[i]?.videoHistoryId);
    if (jobId) return video(jobId, `Scene ${i + 1} clip`);
  }
  for (let i = scenes.length - 1; i >= 0; i -= 1) {
    const frameId = nonEmptyString(scenes[i]?.referenceImageId);
    if (frameId) return { kind: 'image', src: imageSrc(frameId), fallbackSrc: imageFallback(frameId), label: `Scene ${i + 1} frame` };
  }
  const reference = project.visualSpec?.references?.[0];
  const refId = nonEmptyString(reference?.imageId);
  if (refId) return { kind: 'image', src: imageSrc(refId), fallbackSrc: imageFallback(refId), label: reference.label || 'Style reference' };
  return { kind: 'none', label: 'No render yet' };
}

function shotSummary(project) {
  const draft = project.productionReview?.draft;
  const document = project.composition?.mode === 'document' && draft?.storyboardSource === 'document';
  const count = (document ? draft.storyboard : project.scenes)?.length || 0;
  return `${count} ${document ? 'document shot' : 'scene'}${count === 1 ? '' : 's'}`;
}

export const LYRICS_SEARCH_MAX_CHARS = 20000;

/** A project's own lyric cue text, one cue per line, bounded for ⌘K; non-array or non-string cues read as empty. */
export function lyricsSearchText(lyricCues) {
  if (!Array.isArray(lyricCues)) return '';
  return lyricCues.map((cue) => (typeof cue?.text === 'string' ? cue.text.trim() : '')).filter(Boolean).join('\n').slice(0, LYRICS_SEARCH_MAX_CHARS);
}

/** Searchable text of a project for ⌘K; a legacy string concept reads as the prompt. */
export function toProjectSearchRow({ id, name, conceptPrompt, conceptStyle, legacyConcept, description, lyricsText, updatedAt }) {
  const text = (value) => (typeof value === 'string' ? value : '');
  return { id, name: text(name), conceptPrompt: text(conceptPrompt) || text(legacyConcept), conceptStyle: text(conceptStyle), description: text(description), lyricsText: text(lyricsText), updatedAt };
}

/** The identity and song fields shared by cards and the header-only pickers. */
export function projectPickerHeader(project) {
  return {
    id: project.id,
    name: project.name,
    version: project.version || 1,
    rootProjectId: project.rootProjectId || project.id,
    versionRoot: project.rootProjectId || project.id,
    parentProjectId: project.parentProjectId || null,
    status: project.status || 'draft',
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    trackId: project.trackId || null,
    uploadedAudioFilename: project.uploadedAudioFilename || null,
  };
}

/** The director-typed YouTube link when it is http(s); anything else (javascript:, data:) is null. */
export const releaseUrlOf = (project) => {
  const url = project?.publishKit?.links?.youtube;
  return isSafeHref(url) ? url : null;
};

/** Newest created first, then newest updated — the order the index and picker show. */
export function compareMusicVideoProjectsNewestFirst(a, b) {
  const created = (Date.parse(b?.createdAt || b?.updatedAt) || 0) - (Date.parse(a?.createdAt || a?.updatedAt) || 0);
  return created || (Date.parse(b?.updatedAt) || 0) - (Date.parse(a?.updatedAt) || 0);
}

const byUpdatedAt = (a, b) => (Date.parse(b?.updatedAt) || 0) - (Date.parse(a?.updatedAt) || 0);

export const MUSIC_VIDEO_LIBRARY_SORTS = Object.freeze(['created', 'updated', 'name']);

/**
 * Comparator for the library sort (`created` is the default order). Ties fall
 * back to newest-first so a page boundary never reorders between reads.
 */
export function compareMusicVideoProjectsBy(sort) {
  if (sort === 'updated') return (a, b) => byUpdatedAt(a, b) || compareMusicVideoProjectsNewestFirst(a, b);
  if (sort === 'name') {
    return (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), undefined, { sensitivity: 'base', numeric: true })
      || compareMusicVideoProjectsNewestFirst(a, b);
  }
  return compareMusicVideoProjectsNewestFirst;
}

/**
 * Bounded projection of one project. `readiness` is the server's
 * `productionReadiness(project)` (approvals decide the stage, and only the
 * server computes them). Nested objects keep the shape of the full record so
 * the project card reads a summary and a full project the same way.
 */
export function summarizeMusicVideoProject(project, readiness) {
  const run = currentRun(project);
  const scenes = Array.isArray(project.scenes) ? project.scenes : [];
  const preview = projectPreview(project);
  const video = project.videoSettings || {};
  const concept = project.concept || {};
  const takeContext = { layered: isLayeredComposition(project), scenes, assetMarks: project.assetMarks };
  const selectedTakeMarkedBad = scenes.some(scene => sceneTakeProblems(scene, takeContext).bad);
  const audioChange = project.songAudioChange;
  return {
    ...projectPickerHeader(project),
    mode: project.mode || 'director',
    libraryArchived: project.libraryArchived === true,
    isCompleted: isMusicVideoCompleted(project),
    // The one primary release link the card offers; Publish still lists every posted platform.
    releaseUrl: releaseUrlOf(project),
    stage: currentStage(project, readiness, run),
    runStatus: project.autonomousRun?.status || run?.status || null,
    runInterrupted: Boolean(project.autonomousRun?.interrupted || project.castAndSets?.interrupted || run?.interrupted),
    runAwaiting: project.autonomousRun?.status === 'awaiting-approval' && !supersededStillsCheckpoint(project, readiness),
    // 'schedule' when the Autonomous run task started it — the Schedule card names the project it is parked on (#10156).
    runOrigin: project.autonomousRun?.brief?.origin?.kind || null,
    poster: preview.poster || (preview.kind === 'image' ? preview.src : null),
    preview,
    spend: projectSpend(project, run),
    shotSummary: shotSummary(project),
    sceneCount: scenes.length,
    clipCount: scenes.filter((s) => s.videoHistoryId).length,
    frameCount: scenes.filter((s) => s.referenceImageId).length,
    selectedTakeMarkedBad,
    audioAnalysis: project.audioAnalysis?.bpm ? { bpm: project.audioAnalysis.bpm } : null,
    videoSettings: {
      backend: video.backend, modelId: video.modelId, generationMode: video.generationMode, audioReactiveLora: video.audioReactiveLora,
    },
    vocalStemFilename: project.vocalStemFilename || null,
    midiTranscription: Boolean(project.midiTranscription),
    lyricAlignStale: isLyricAlignStale(project),
    ...(audioChange ? { songAudioChange: { analysisStale: audioChange.analysisStale, lyricsStale: audioChange.lyricsStale } } : {}),
    lyricAlignSilentWords: project.lyricAlignSilentWords ?? null,
    composition: { mode: project.composition?.mode },
    concept: { style: concept.style || concept.prompt || null, universeId: concept.universeId || null },
    visualSpec: { palette: Array.isArray(project.visualSpec?.palette) ? project.visualSpec.palette.slice(0, 5) : [] },
  };
}
