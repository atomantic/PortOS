/**
 * Video Timeline — non-linear editor backend.
 *
 * Lets users compose multiple already-generated video clips into a single
 * output video with per-clip in/out trim and drag-drop ordering. Distinct
 * from videoGen/stitchVideos.js#stitchVideos: that one is a stream-copy concat by
 * default (requires identical codec/dims), and only reaches a filter graph —
 * via lib/ffmpeg.js#buildTrimConcatArgs — when a chained render hands it
 * leading-frame cuts. This one always re-encodes through a filter_complex
 * graph, with per-clip in AND out points, so trims, mixed-audio inputs, and
 * dim mismatches across LTX-2 model versions all work safely.
 *
 * Projects persist to data/video-projects.json. Output entries land in the
 * existing data/video-history.json with a `timelineProjectId` flag so
 * Media History shows them alongside generated clips.
 */

import { checkAudioTrackGrowth } from './audioTrackLimit.js';
import { assertKeepsAttachments, settlePlacements } from './placements.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../lib/backupPublicationWait.js';
import { fileOwnedMediaBestEffort, videoItem } from '../mediaCollectionRules.js';
import { discardUnpublishedVideo } from '../videoGen/generateVideoHelpers.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';

import { spawn } from '../../lib/childProcess.js';
import { existsSync } from 'node:fs';
import { unlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ensureDir, PATHS, readJSONFile, atomicWrite } from '../../lib/fileUtils.js';
import { sha256Text } from '../../lib/fileCore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { broadcastSse, attachSseClient as attachSse, closeJobAfterDelay } from '../../lib/sseUtils.js';
import { findFfmpeg, hasAudioStream, safeUnder, generateThumbnail, probeVideoDuration, BT709_CONTAINER_ARGS, bt709TagFilter, STRIP_METADATA_ARGS } from '../../lib/ffmpeg.js';
import { atempoChain, fitAudio } from '../../lib/ffmpeg/audioFilters.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { clipSpeedRate } from '../../lib/musicVideo/musicVideoLayers.js';
import { musicVideoWipeFilter } from '../../lib/musicVideo/musicVideoWipes.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { attachFfmpegProgress } from '../../lib/ffmpegRenderGuard.js';
import { filterGraphViaFile } from '../../lib/ffmpegFilterGraph.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { loadHistory, mutateVideoHistory } from '../videoGen/history.js';
import {
  TIMELINE_SCHEMA_VERSION,
  IMAGE_ASSET_KINDS,
  AUDIO_ASSET_KINDS,
  normalizeProject,
  summarizeProject,
  validateSegments,
  validateOverlays,
  validateAudio,
  deriveLegacyClips,
  resolveAsset,
  fitFades,
  segmentEffects,
  storedFps,
} from './segments.js';
import { AUDIO_NORM, buildAudioBedMix, fmtSec } from './audioBedMix.js';
import { dissolveHalfFilters, hasDissolve, planTimelineFinish } from './finish.js';
import { timelineRenderNotes } from './renderNotes.js';
import { verifiedFilmExport } from './filmRenderVerification.js';
import { nativeRenderCurrent } from '../../lib/musicVideo/releaseVariants.js';
import { removeTimelineProposals } from './proposalStore.js';
import { historySourceDuration, resolveClipSpan, resolveStillFades, resolveAudioSpan, minTrimSec, timelineFrameBoundaries } from '../../lib/video/videoTimelineSourceSpans.js';
import { roundingPadFrames, trimEndSec } from '../../lib/video/videoTimelineCutFrames.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { trackedRenderMap } from '../renderActivity.js';
import { videoTimelineEditMap } from '../../lib/video/exportReviewMap.js';
import { nativeFilmContentHash } from '../../lib/film/filmNativeRenderProof.js';
import { filmCutIsStale, isFilmMadeCut } from '../../lib/film/filmCutStatus.js';
import { framingAt, isMovingCrop } from '../../lib/film/filmFrame.js';
import { framingMoveFilters } from '../../lib/video/framingMoveFilter.js';
import { timelineFinishingSchema, timelineSourceSchema } from '../../lib/video/videoTimelineValidation.js';
import { timelineFinishing } from '../../lib/video/videoTimelineScenes.js';
import { timelineFitFilter, timelinePictureFields, validTimelineCanvas, validTimelineFps, DEFAULT_CANVAS, TIMELINE_NAME_MAX } from '../../lib/video/videoTimelineConstraints.js';
import { uniqueFilmCutName } from '../../lib/video/filmCutNames.js';
import { renderedEntry } from '../../lib/video/videoTimelineAttachments.js';
import { lastRenderOf, latestTimelineRenders, rendersTimelineCut, repeatsTimelineRender, timelineCutHash } from '../../lib/video/timelineRenders.js';
import { timelineCanvas, timelineFps, timelineFrameToStore } from '../../lib/video/videoTimelineEdits.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';
import { stillInputOptions } from '../../lib/ffmpeg/stillInput.js';

const PROJECTS_FILE = join(PATHS.data, 'video-projects.json');

// ffprobe spawns one child per source, so cap the fan-out: a 200-segment
// project would otherwise fork-bomb on render startup.
const PROBE_CONCURRENCY = 8;

// A Film cut's finishing (Writers Room → Prepare cut): `{ filmLook, scenes }`
// for the footage film-look pass, or null when the timeline has none.
const validateFinishing = (finishing) => {
  if (finishing == null) return null;
  const parsed = timelineFinishingSchema.safeParse(finishing);
  if (!parsed.success) {
    throw new ServerError(`Invalid film finishing: ${parsed.error.issues[0]?.message || 'malformed'}`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  return parsed.data;
};

// Per-project render mutex map. Keyed by projectId so two different projects
// can render in parallel. A reserved ID has its jobs entry at once: probing a
// long cut takes a while, and SSE and Cancel already work meanwhile.
const jobs = new Map();
const projectRenders = trackedRenderMap('video-timeline', { noun: 'video timeline render', link: (projectId) => `/media/timeline/${encodeURIComponent(projectId)}` }); // projectId → jobId

const deleting = new Set();
export const activeTimelineJob = id => projectRenders.get(id);

export const attachSseClient = (jobId, res) => attachSse(jobs, jobId, res);

/**
 * What the editor shows about a project's renders: the running job, known only to this process, and the newest
 * finished one. The job is read first, so a render that ends meanwhile is in one of the two.
 */
export async function projectRenderState(projectId, project) {
  const activeRenderJobId = projectRenders.get(projectId);
  const last = latestTimelineRenders(await loadHistory()).get(projectId);
  return { ...(activeRenderJobId ? { activeRenderJobId } : {}), ...lastRenderOf(last, project) };
}

/**
 * Return the current status of a render job, or null if unknown.
 * Lets external callers (e.g. stitchRunner) detect ffmpeg failures fast
 * instead of waiting for a polling timeout.
 * @param {string} jobId
 * @returns {{ status: string, error?: string } | null}
 */
export function getRenderJobStatus(jobId) {
  const job = jobs.get(jobId);
  if (!job) return null;
  return { status: job.status, error: job.lastError };
}

// =====================================================================
// Project CRUD
// =====================================================================

// Raw, un-normalized read. Callers that touch a single record (or only compare
// ids) use this and normalize just what they need — normalizing every project
// on every request is pure waste on a library of any size.
const loadRawProjects = async () => {
  // Timeline projects are durable user edits; a mutator must never persist an
  // empty fallback over a present-but-unreadable project file.
  const raw = await readJSONFile(PROJECTS_FILE, [], { strict: true });
  return Array.isArray(raw) ? raw : [];
};

export const loadProjects = async () => {
  // The strict raw read rejects a corrupt or non-array root before any CRUD
  // path can mistake it for an empty project library and write that fallback.
  // Every read upgrades v1 (`clips`-only) projects to the v2 lane shape in
  // memory, so the rest of the service only ever sees `segments`/`overlays`/
  // `audio`. The on-disk upgrade is migration 296; this keeps a project the
  // migration missed (a restored backup, a hand-edited file) working anyway.
  return (await loadRawProjects()).map(normalizeProject);
};
// Every mutator read-modify-writes ONE shared file, so they share ONE tail:
// each waits for the previous to settle before it reads, and therefore merges
// against the freshest persisted state. Without it two concurrent PATCHes — a
// debounced lane save and the flush Render issues — can both read the same
// `updatedAt`, both pass the conflict check, and the later write silently
// erases the earlier one's lane (server/AGENTS.md, "write serialization").
const queueProjectWrite = createFileWriteQueue();

const saveProjects = async (projects) => {
  // First write on a fresh install lands before PATHS.data is created by any
  // other service — without ensureDir it would ENOENT on the temp-file write
  // inside atomicWrite.
  await ensureDir(PATHS.data);
  return atomicWrite(PROJECTS_FILE, projects);
};

export async function listProjects() {
  return loadProjects();
}

export async function listProjectSummaries() {
  return (await loadRawProjects()).map(summarizeProject);
}

export async function getProject(id) {
  const project = (await loadRawProjects()).find((p) => p.id === id);
  return project ? normalizeProject(project) : null;
}

export const createProject = (name, lanes) => queueProjectWrite(() => createProjectNow(name, lanes));

// Two cuts of one film never share a name. Read and written inside one queued write, so two cuts prepared at once differ too.
const cutNameFor = (name, { workId }, projects, exceptId) => uniqueFilmCutName(name,
  projects.filter((p) => p.source?.workId === workId && p.id !== exceptId).map((p) => p.name));

// A cut tied to a film announces itself so that film's cut list updates without a read on a timer.
const announceFilmCuts = (project) => {
  if (project?.source?.workId) writersRoomEvents.emit('film-cuts', { workId: project.source.workId });
};

/**
 * `project` with the size and rate it exports at, for a save to store, so that later edits cannot change them. A cut saved
 * before they were stored already renders with the ones of its clips as they were (`before`).
 */
export async function withTimelineFrame(project, before = project) {
  if (validTimelineCanvas(project.canvas) && validTimelineFps(project.fps)) return project;
  const history = await loadHistory();
  const clips = new Map((Array.isArray(history) ? history : []).map((entry) => [entry.id, entry]));
  return [before, project].reduce(
    (framed, { segments }) => ({ ...framed, ...timelineFrameToStore({ ...framed, segments }, (id) => clips.get(id)) }),
    project,
  );
}

async function createProjectNow(name, { segments: input, overlays: overlayInput, audio, finishing: finishingInput, canvas, fps, source: sourceInput } = {}) {
  const trimmed = (name || '').trim();
  if (!trimmed) throw new ServerError('Project name required', { status: 400, code: 'VALIDATION_ERROR' });
  const { segments, ...freeLanes } = await settlePlacements(null, {
    segments: input == null ? [] : validateSegments(input), overlays: overlayInput == null ? [] : validateOverlays(overlayInput), audio: validateAudio(audio),
  });
  const finishing = validateFinishing(finishingInput);
  const source = sourceInput == null ? null : timelineSourceSchema.parse(sourceInput);
  const projects = await loadProjects();
  const now = new Date().toISOString();
  const project = await withTimelineFrame({
    id: randomUUID(),
    name: source ? cutNameFor(trimmed, source, projects) : trimmed,
    createdAt: now,
    updatedAt: now,
    schemaVersion: TIMELINE_SCHEMA_VERSION,
    segments,
    ...freeLanes,
    clips: deriveLegacyClips(segments),
    ...(finishing ? { finishing } : {}),
    ...(validTimelineCanvas(canvas) ? { canvas: { width: canvas.width, height: canvas.height } } : {}),
    ...storedFps({ source, fps }),
    ...(source ? { source: { ...source, namedByFilm: true } } : {}),
  });
  if (project.source?.nativeReleaseId) project.source.nativeContentHash = nativeFilmContentHash(project);
  await checkAudioTrackGrowth(0, project.audio.tracks.length);
  projects.unshift(project);
  await saveProjects(projects);
  announceFilmCuts(project);
  console.log(`🎬 Timeline project created: ${project.id.slice(0, 8)}`);
  return project;
}

/**
 * A second, independent cut from a stored one. Media files are shared by reference; the exports, their keep list and the
 * suggested edits are filed under the original's id and stay there. A Film cut keeps its film link as a copy that no
 * Film render or update writes over; an adopted cut loses it, because one Film owns one timeline.
 */
export const duplicateProject = (id) => queueProjectWrite(async () => {
  const projects = await loadRawProjects();
  const original = projects.find((p) => p.id === id);
  if (!original) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const { keptRenders: _kept, source, ...cut } = normalizeProject(original);
  const { nativeReleaseId: _release, nativeContentHash: _hash, ...link } = source?.kind === 'film' && !source.adoptedTimeline ? source : {};
  const now = new Date().toISOString();
  const copy = {
    ...await withTimelineFrame(cut),
    id: randomUUID(),
    name: uniqueFilmCutName(`${cut.name.slice(0, TIMELINE_NAME_MAX - ' copy'.length)} copy`, projects.map((p) => p.name)),
    createdAt: now,
    updatedAt: now,
    ...(link.kind ? { source: { ...link, managed: false, independent: true, namedByFilm: false, copy: true } } : {}),
  };
  projects.unshift(copy);
  await saveProjects(projects);
  modelLifecycleEvents.emit('video-timeline:changed', { id: copy.id, updatedAt: copy.updatedAt });
  announceFilmCuts(copy);
  console.log(`🎬 Timeline project duplicated: ${id.slice(0, 8)} -> ${copy.id.slice(0, 8)}`);
  return copy;
});

// The video lane replaces v1's flat `clips` array. `validateSegments` owns
// every per-entry rule (clip trim bounds, still duration, asset containment,
// fades that fit inside their own duration) for both shapes — we don't trust
// client-supplied numFrames/fps here either; those come from the history
// entry at render time.

export const updateProject = (id, patch, expectedUpdatedAt) => queueProjectWrite(
  () => updateProjectNow(id, patch, expectedUpdatedAt),
);

async function updateProjectNow(id, patch, expectedUpdatedAt) {
  const projects = await loadProjects();
  const idx = projects.findIndex((p) => p.id === id);
  if (idx === -1) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const before = projects[idx];
  let project = { ...before };
  // Treat any explicitly-provided value (including '' or wrong type) as a
  // concurrency assertion — only `undefined` skips the check. A truthy guard
  // would silently let an empty-string `expectedUpdatedAt` clobber a
  // newer-than-claimed project.
  if (expectedUpdatedAt !== undefined) {
    if (typeof expectedUpdatedAt !== 'string' || project.updatedAt !== expectedUpdatedAt) {
      throw new ServerError('Project was modified by another writer', {
        status: 409, code: 'CONFLICT', context: { current: project.updatedAt },
      });
    }
  }
  assertKeepsAttachments(before, patch);
  if (patch.name != null) {
    const trimmed = String(patch.name).trim();
    if (!trimmed) throw new ServerError('Project name cannot be empty', { status: 400, code: 'VALIDATION_ERROR' });
    // Only Film sends a source with a name (its cut moved to another version); a name the user types is kept as typed.
    project.name = patch.source ? cutNameFor(trimmed, patch.source, projects, id) : trimmed;
    if (project.source && !patch.source) project.source = { ...project.source, namedByFilm: false };
  }
  if (patch.segments != null) {
    project.segments = validateSegments(patch.segments);
  } else if (patch.clips != null) {
    // Legacy v1 client: a flat clip array replaces the whole video lane, and is
    // upgraded in place so the persisted model stays single-shaped.
    //
    // A v1 build reads the `clips` mirror and cannot see stills, so letting it
    // write that mirror back would silently DELETE every still in the lane —
    // turning a degraded read into unrecoverable data loss on the next save.
    // Refuse instead, the way every other version-gated payload in PortOS does.
    if (!Array.isArray(patch.clips)) {
      throw new ServerError('clips must be an array', { status: 400, code: 'VALIDATION_ERROR' });
    }
    // A `clips` entry carries only { clipId, inSec, outSec }, so rebuilding the
    // lane from one erases every layered field it cannot express. Compare each
    // segment with its rebuilt self rather than listing fields, so a field added
    // to the segment model is covered too.
    const wouldDrop = (project.segments || []).filter((s) => s.type !== 'clip'
      || !isDeepStrictEqual(renderedEntry(s), validateSegments([{ type: 'clip', clipId: s.clipId, inSec: s.inSec, outSec: s.outSec }])[0]));
    if (wouldDrop.length > 0) {
      throw new ServerError('Project uses the layered timeline — a clips-only save would drop its stills or clip settings', {
        status: 409,
        code: 'SCHEMA_TOO_NEW',
        context: { schemaVersion: TIMELINE_SCHEMA_VERSION, droppedSegmentCount: wouldDrop.length },
      });
    }
    project.segments = validateSegments(patch.clips.map((c) => ({ type: 'clip', ...(c && typeof c === 'object' ? c : {}) })));
  }
  if (patch.overlays != null) project.overlays = validateOverlays(patch.overlays);
  if (patch.audio != null) {
    const audio = validateAudio(patch.audio);
    await checkAudioTrackGrowth(project.audio?.tracks?.length ?? 0, audio.tracks.length);
    project.audio = audio;
  }
  if (['segments', 'clips', 'overlays', 'audio'].some((key) => patch[key] != null)) {
    Object.assign(project, await settlePlacements(before, project, patch));
  }
  if (patch.finishing !== undefined) {
    const finishing = validateFinishing(patch.finishing);
    if (finishing) project.finishing = finishing;
    else delete project.finishing;
  }
  // Service-only (not in the HTTP PATCH keys): a Film cut refreshed in place records the revisions it now matches.
  if (patch.source !== undefined) project.source = timelineSourceSchema.parse(patch.source);
  if (validTimelineCanvas(patch.canvas)) project.canvas = { width: patch.canvas.width, height: patch.canvas.height };
  if (validTimelineFps(patch.fps)) project.fps = patch.fps;
  // `null` forgets the saved one: the clips of this save give it again, and a film its own rate.
  if (patch.canvas === null) delete project.canvas;
  if (patch.fps === null) delete project.fps;
  Object.assign(project, storedFps(project));
  // Taking over a Film output in the editor makes a separate cut. A later Film export must not rewrite manual edits.
  if (before.source?.managed && !patch.source && (patch.name != null || timelineCutHash(project) !== timelineCutHash(before))) {
    project.source = { ...project.source, managed: false, independent: true };
  }
  // `clips` is a derived mirror, never an input to the render — rebuild it from
  // the authoritative lane on every write so it can't drift.
  project.schemaVersion = TIMELINE_SCHEMA_VERSION;
  project.clips = deriveLegacyClips(project.segments || []);
  project.updatedAt = new Date().toISOString();
  // After the check above: storing the frame a cut already renders with is not an edit.
  project = await withTimelineFrame(project, patch.canvas === null || patch.fps === null ? project : before);
  projects[idx] = project;
  await saveProjects(projects);
  modelLifecycleEvents.emit('video-timeline:changed', { id, updatedAt: project.updatedAt });
  if (patch.name != null || patch.source !== undefined || before.source?.managed) announceFilmCuts(project);
  return project;
}

// Adoption is a source-only write: preserve the raw authored lanes (including
// compatibility fields), timestamps other than updatedAt, and all asset IDs.
export const adoptionRevision = project => sha256Text(JSON.stringify(project));
export function adoptProjectOwner(id, revision, prepareOwner) {
  return queueProjectWrite(() => withBackupAssetPublication(async () => {
    const projects = await loadRawProjects();
    const index = projects.findIndex(project => project.id === id);
    if (index < 0) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
    const raw = projects[index];
    const project = normalizeProject(raw);
    if (project.source?.adoptedTimeline) return prepareOwner(project);
    if (project.source || adoptionRevision(project) !== revision || activeTimelineJob(id) || deleting.has(id)) {
      throw new ServerError('The timeline changed or is rendering. Review the migration again.', { status: 409, code: 'CONFLICT' });
    }
    const source = timelineSourceSchema.parse(await prepareOwner(project));
    if (activeTimelineJob(id) || deleting.has(id)) {
      throw new ServerError('The timeline started rendering or is being removed. Review the migration again.', { status: 409, code: 'CONFLICT' });
    }
    projects[index] = { ...raw, source, updatedAt: new Date().toISOString() };
    await saveProjects(projects);
    modelLifecycleEvents.emit('video-timeline:changed', { id, updatedAt: projects[index].updatedAt });
    announceFilmCuts(projects[index]);
    return source;
  }));
}

export const keepProjectRender = (id, historyId, keep) => queueProjectWrite(async () => {
  const projects = await loadRawProjects();
  const project = projects.find(item => item.id === id);
  if (!project || !(await loadHistory()).some(entry => entry.id === historyId && entry.timelineProjectId === id)) {
    throw new ServerError('Render not found', { status: 404, code: 'NOT_FOUND' });
  }
  const kept = new Set(project.keptRenders ?? []);
  if (keep) kept.add(historyId);
  else kept.delete(historyId);
  project.keptRenders = [...kept];
  await saveProjects(projects);
  announceFilmCuts(project);
  return { kept: keep };
});

// A retention cleanup keeps the project, source takes, and latest verified
// master. Unlike timeline deletion it never removes the authored cut.
export async function retireEarlierFilmRenders(id, preview) {
  if (activeTimelineJob(id) || deleting.has(id)) throw new ServerError('Wait for the timeline to finish.', { status: 409, code: 'RENDER_IN_PROGRESS' });
  deleting.add(id);
  try {
    return await queueProjectWrite(async () => {
      const project = await getProject(id);
      if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
      const last = latestTimelineRenders(await loadHistory()).get(id);
      if (!project.source?.managed || !last?.inputStamp || !rendersTimelineCut(last, project)
        || !await usableFilmExport(last)) throw new ServerError('Render the current Film before retiring earlier exports.', { status: 409, code: 'CONFLICT' });
      const timeline = await resolveTimeline(project);
      if (!await isStillCurrent(project, last.inputStamp, timeline)) throw new ServerError('Render the current Film before retiring earlier exports.', { status: 409, code: 'CONFLICT' });
      const { retireRenders } = await import('./renderStorage.js');
      await retireRenders(project, { preview, earlierOnly: true });
      announceFilmCuts(project);
      return { ok: true };
    });
  } finally { deleting.delete(id); }
}

// Once a canonical release adopts a current rendered MP4, a superseded
// anchor no longer has to survive merely because its immutable receipt does.
async function boundFilmReplacement(releaseId, replacementId) {
  const { readRelease } = await import('../mediaPublish/releases.js');
  const release = await readRelease(releaseId);
  if (!release.filmVersion?.canPublish || release.filmVersion.canonicalId !== releaseId || release.source.chapterId !== null) return null;
  const primary = release.renderHistoryId === replacementId;
  const binding = primary
    ? { renderHistoryId: replacementId, source: release.source, ...release.renderMedia }
    : release.nativeRenders?.find(item => item.renderHistoryId === replacementId);
  if (!binding) return null;
  // Native slots are valid only with the current-release candidate proof. The
  // legacy canonical primary is already fenced by filmVersion.canPublish.
  if (!primary && (!binding.source?.timelineCutHash || !binding.source?.renderedAt || !nativeRenderCurrent(release, binding))) return null;
  const entry = (await loadHistory()).find(item => item.id === replacementId);
  const project = entry && await getProject(entry.timelineProjectId);
  if (!project || project.source?.kind !== 'film' || project.source.workId !== release.source.workId || project.source.chapterId !== null
    || !(project.source.managed === true && !project.source.independent || project.source.nativeReleaseId === releaseId)
    || entry.timelineProjectId !== binding.source.timelineId || entry.filename !== binding.source.filename
    || entry.width !== binding.width || entry.height !== binding.height || !rendersTimelineCut(entry, project)
    || (binding.source.timelineCutHash && binding.source.timelineCutHash !== entry.timelineCutHash)
    || (binding.source.renderedAt && binding.source.renderedAt !== entry.createdAt)
    || !await usableFilmExport(entry)) return null;
  return { release, project, entry };
}

/** Internal post-adoption cleanup. The previous native id is captured from
 * the locked slot by its caller, never accepted from a request body. */
export function retireFilmReleaseRenderStorage(releaseId, replacementId, previousRenderId) {
  return queueProjectWrite(async () => {
    const replacement = await boundFilmReplacement(releaseId, replacementId);
    if (!replacement) return;
    const { release, project, entry } = replacement;
    const priorNativeIds = new Set([previousRenderId, ...(release.versionHistory || []).flatMap(record => [
      record.renderHistoryId, ...(record.nativeRenders || []).map(item => item.renderHistoryId),
    ])].filter(Boolean));
    const proof = { releaseId, project, entry, priorNativeIds, previousRenderId, revalidate: async () => {
      const fresh = await boundFilmReplacement(releaseId, replacementId);
      return !!fresh && isDeepStrictEqual(fresh.entry, entry) && isDeepStrictEqual(fresh.project, project);
    } };
    const { retireRenders } = await import('./renderStorage.js');
    const owners = (await listProjects()).filter(owner => owner.source?.kind === 'film'
      && owner.source.workId === project.source.workId && owner.source.chapterId === null
      && (owner.source.managed === true && !owner.source.independent || owner.source.nativeReleaseId === releaseId));
    for (const owner of owners) {
      if (activeTimelineJob(owner.id) || deleting.has(owner.id)) continue;
      deleting.add(owner.id);
      try {
        await retireRenders(owner, { replacementId, proof });
        announceFilmCuts(owner);
      } finally { deleting.delete(owner.id); }
    }
  });
}

export async function deleteProject(id, preview) {
  if (activeTimelineJob(id) || deleting.has(id)) throw new ServerError('Wait for the timeline to finish.', { status: 409, code: 'RENDER_IN_PROGRESS' });
  deleting.add(id);
  const result = await queueProjectWrite(() => deleteProjectNow(id, preview)).finally(() => deleting.delete(id));
  // After the project's own turn: accepting a proposal holds this queue and waits for that one.
  await removeTimelineProposals(id).catch((err) => console.error(`❌ Could not remove the suggested edits of ${id.slice(0, 8)}: ${err.message}`));
  return result;
}

async function deleteProjectNow(id, preview) {
  // Only ids are compared here — nothing to normalize.
  const projects = await loadRawProjects();
  const filtered = projects.filter((p) => p.id !== id);
  if (filtered.length === projects.length) {
    throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  }
  if (preview) {
    const { retireRenders } = await import('./renderStorage.js');
    await retireRenders(projects.find(item => item.id === id), { preview });
  }
  await saveProjects(filtered);
  announceFilmCuts(projects.find((p) => p.id === id));
  console.log(`🗑️ Timeline project deleted: ${id.slice(0, 8)}`);
  return { ok: true };
}

// =====================================================================
// Render pipeline
// =====================================================================

// Run `probe` over the DISTINCT paths in `paths`, bounded by PROBE_CONCURRENCY,
// and return a path → result map. Deduping here rather than at the call site
// keeps a timeline that reuses one source from spawning an ffprobe per
// placement.
const probeByPath = async (paths, probe) => {
  const distinct = [...new Set(paths)];
  const results = await mapWithConcurrency(distinct, PROBE_CONCURRENCY, (path) => probe(path));
  return new Map(distinct.map((p, i) => [p, results[i]]));
};

// Resolve a project's three lanes to verified on-disk paths + durations +
// audio-presence. Throws ServerError(404) listing every missing clip AND every
// missing asset so the editor can highlight them all in one pass instead of
// surfacing one broken reference per failed render.
export async function resolveTimeline(rawProject, { pictureOnly = false } = {}) {
  // getProject already normalized — only a caller handing us a raw record pays
  // for a second full rebuild.
  const project = rawProject?.schemaVersion === TIMELINE_SCHEMA_VERSION ? rawProject : normalizeProject(rawProject);
  const segments = project.segments || [];
  if (segments.length === 0) {
    throw new ServerError('Project has no clips', { status: 400, code: 'EMPTY_PROJECT' });
  }
  const history = await loadHistory();
  // loadHistory comes from the JSON state file; defend against corruption so
  // a non-array root degrades to "all clips missing" rather than crashing.
  const historyList = Array.isArray(history) ? history : [];
  const historyMap = new Map(historyList.map((h) => [h.id, h]));
  const missing = [];
  const missingAssets = [];
  const prepared = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === 'still') {
      const assetPath = resolveAsset(seg.assetKind, seg.assetFile, { allowedKinds: IMAGE_ASSET_KINDS });
      if (!assetPath) { missingAssets.push(`${seg.assetKind}/${seg.assetFile}`); continue; }
      prepared.push({
        kind: 'still', i, seg, assetPath, duration: seg.durationSec,
        fades: resolveStillFades(seg),
      });
      continue;
    }
    const entry = historyMap.get(seg.clipId);
    if (!entry) { missing.push(seg.clipId); continue; }
    const videoPath = safeUnder(PATHS.videos, entry.filename);
    if (!videoPath || !existsSync(videoPath)) { missing.push(seg.clipId); continue; }
    // Shared with the editor preview (lib/video/videoTimelineSourceSpans.js): the
    // trim is clamped to the history entry's real length and the fades refit
    // against what is left, so a fade authored for the stored trim cannot
    // outlast a clip that has since been shortened (a negative fade start
    // renders as an all-black segment).
    const { inSec, outSec, duration, fadeInSec, fadeOutSec } = resolveClipSpan(seg, historySourceDuration(entry));
    // The editor builds a one-frame trim as `inSec + minTrimSec`, and `(a + b) - a` can land a
    // float ulp under `b`. Tolerate that, as clampFades does, so a frame the editor saved renders.
    if (duration < minTrimSec(entry.fps) - 1e-6) {
      throw new ServerError(`Clip ${i} trim too short — must be ≥ 1 frame`, {
        status: 400, code: 'CLIP_TOO_SHORT', context: { index: i, clipId: seg.clipId },
      });
    }
    // A hold appends the last frame after the trim (the fades already fit the held span).
    const holdSec = seg.holdSec > 0 ? seg.holdSec : 0;
    const rate = clipSpeedRate(seg);
    const outDuration = rate !== 1 ? duration / rate : duration;
    prepared.push({
      kind: 'clip', i, seg, entry, videoPath, inSec, outSec, duration: outDuration + holdSec,
      fades: { fadeInSec, fadeOutSec }, ...(holdSec > 0 ? { holdSec } : {}),
      ...(seg.speedFps ? { speedFps: seg.speedFps } : {}),
      ...(seg.reverse ? { reverse: true } : {}),
    });
  }

  const overlays = [];
  for (const ov of project.overlays || []) {
    const assetPath = resolveAsset(ov.assetKind, ov.assetFile, { allowedKinds: IMAGE_ASSET_KINDS });
    if (!assetPath) { missingAssets.push(`${ov.assetKind}/${ov.assetFile}`); continue; }
    overlays.push({ ...ov, assetPath });
  }

  const audioTracks = [];
  for (const tr of project.audio?.tracks || []) {
    const assetPath = resolveAsset(tr.assetKind, tr.assetFile, { allowedKinds: AUDIO_ASSET_KINDS });
    if (!assetPath) { missingAssets.push(`${tr.assetKind}/${tr.assetFile}`); continue; }
    audioTracks.push({ ...tr, assetPath });
  }

  if (missing.length > 0 || missingAssets.length > 0) {
    throw new ServerError(`Missing timeline sources: ${missing.length + missingAssets.length}`, {
      status: 404, code: 'MISSING_CLIPS', context: { missingClipIds: missing, missingAssets },
    });
  }

  // Probe once per distinct FILE, not per placement: a cut that returns to the
  // same source clip, or a bed placed twice, would otherwise spawn an identical
  // ffprobe per occurrence. Both fan-outs are independent, so they share the
  // wall clock — each stays capped at PROBE_CONCURRENCY on its own.
  const clipEntries = prepared.filter((p) => p.kind === 'clip');
  const [audioFlagByPath, durationByPath] = await Promise.all([
    pictureOnly ? new Map() : probeByPath(clipEntries.map((p) => p.videoPath), path => hasAudioStream(path, { timeoutMs: 15_000 })),
    probeByPath(audioTracks.map((tr) => tr.assetPath), probeVideoDuration),
  ]);

  for (const p of clipEntries) p.hasAudio = audioFlagByPath.get(p.videoPath) === true;

  for (const tr of audioTracks) {
    const probed = durationByPath.get(tr.assetPath);
    // An unknown probe (`null`: no ffprobe on PATH, unreadable container) keeps
    // the stored slice — it must not collapse into "0 seconds available".
    Object.assign(tr, resolveAudioSpan(tr, probed));
  }

  const resolvedSegments = prepared.map((p) => (p.kind === 'still'
    ? {
      type: 'still',
      index: p.i,
      assetKind: p.seg.assetKind,
      assetFile: p.seg.assetFile,
      assetPath: p.assetPath,
      duration: p.duration,
      fadeInSec: p.fades.fadeInSec,
      fadeOutSec: p.fades.fadeOutSec,
      ...timelinePictureFields(p.seg),
      ...segmentEffects(p.seg),
    }
    : {
      type: 'clip',
      index: p.i,
      clipId: p.seg.clipId,
      videoPath: p.videoPath,
      inSec: p.inSec,
      outSec: p.outSec,
      duration: p.duration,
      width: p.entry.width,
      height: p.entry.height,
      fps: p.entry.fps,
      hasAudio: p.hasAudio,
      fadeInSec: p.fades.fadeInSec,
      fadeOutSec: p.fades.fadeOutSec,
      volume: p.seg.volume,
      ...(p.holdSec ? { holdSec: p.holdSec } : {}),
      ...(p.speedFps ? { speedFps: p.speedFps } : {}),
      ...(p.reverse ? { reverse: true } : {}),
      sourceSec: historySourceDuration(p.entry),
      ...timelinePictureFields(p.seg),
      ...segmentEffects(p.seg),
    }));

  // The stored frame, or that of the clips. The editor's preview and its frame steps read the same two functions.
  const canvas = timelineCanvas(segments, (id) => historyMap.get(id), project.canvas);
  return {
    segments: resolvedSegments,
    overlays,
    audioTracks,
    clipVolume: project.audio?.clipVolume ?? 1,
    canonW: canvas.width,
    canonH: canvas.height,
    fps: timelineFps(segments, (id) => historyMap.get(id), project.fps),
  };
}

// Filter-graph number formatting. Raw interpolation of a subtraction result
// leaks float noise (`2.9000000000000004`) into the graph string, while
// toFixed would pad clean integers to `4.000`. Round to microseconds, then
// stringify.
const fmt = fmtSec;

const fadeChain = (prefix, { fadeInSec = 0, fadeOutSec = 0 }, duration, lead = []) => {
  const parts = [...lead];
  if (fadeInSec > 0) parts.push(`${prefix}=t=in:st=0:d=${fmt(fadeInSec)}`);
  if (fadeOutSec > 0) {
    parts.push(`${prefix}=t=out:st=${fmt(Math.max(0, duration - fadeOutSec))}:d=${fmt(fadeOutSec)}`);
  }
  return parts.length > 0 ? `,${parts.join(',')}` : '';
};

// Canvas fitting, format, aresample and aformat are unconditional
// belt-and-suspenders. Without them, mixed LTX-2 versions error with "Input
// link parameters do not match" mid-render — and an RGBA still concatenated
// after a yuv420p clip fails exactly the same way.
//
// Takes a RESOLVED timeline from resolveTimeline() — every segment already
// carries its on-disk path, its project-time `duration`, and (for a clip) its
// probed `hasAudio`. Geometry comes off the timeline rather than being
// re-derived here, so exactly one place decides the canvas.
//
// Every segment's picture and audio are fitted to its interval on the timeline's cumulative frame grid
// (`frameBounds`, planned from the segment durations unless the caller plans its own). concat advances by the
// longer of the two, so a segment left to its own rounding would open a gap at the cut and move every later one.
export function buildFfmpegArgs(timeline, outputPath, { colorTagFilter = null, pictureOnly = false, inputOptions = () => [], frameBounds = null } = {}) {
  const t = timeline || {};
  const segments = t.segments || [];
  if (segments.length === 0) throw new Error('buildFfmpegArgs: empty clips');
  const overlays = t.overlays || [];
  const audioTracks = pictureOnly ? [] : t.audioTracks || [];
  const clipVolume = t.clipVolume == null ? 1 : t.clipVolume;

  const canonW = t.canonW || DEFAULT_CANVAS.width;
  const canonH = t.canonH || DEFAULT_CANVAS.height;
  const fps = t.fps || DEFAULT_CANVAS.fps;

  const inputs = [];
  const filters = [];
  const concatStreams = [];
  let inputIdx = 0;

  const totalDuration = segments.reduce((sum, seg) => sum + seg.duration, 0);
  const bounds = frameBounds ?? timelineFrameBoundaries(segments.map((seg) => seg.duration), fps);
  // The effects each segment sets on its cuts, placed on the joined lane's own frames.
  const finish = planTimelineFinish(segments, { bounds, fps, width: canonW, height: canonH });
  const wipes = new Map(finish.wipes?.map(wipe => [Number(wipe.toSceneId), wipe]));
  const dissolves = new Map(finish.dissolves.map(dissolve => [dissolve.cutFrame, dissolve]));

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isStill = seg.type === 'still';
    const frames = bounds[i + 1] - bounds[i];
    const interval = frames / fps;

    const vIdx = inputIdx++;
    if (isStill) {
      // The still input is an endless stream; -t bounds it to the segment's
      // held duration so concat receives a finite input.
      inputs.push(...stillInputOptions(seg.assetPath), '-t', fmt(seg.duration), ...inputOptions(seg.assetPath), '-i', seg.assetPath);
    } else {
      inputs.push(...inputOptions(seg.videoPath), '-i', seg.videoPath);
    }

    // fps=<canon> resamples each source to the timeline's canonical frame rate;
    // without it, concat fails with "Input link parameters do not match" when a
    // project mixes clips of different fps (e.g. a 24fps generation next to a
    // 30fps one) or holds a still alongside them.
    // A held clip freezes its last frame for `holdSec` after the trim.
    const holdSec = !isStill && seg.holdSec > 0 ? seg.holdSec : 0;
    const rate = !isStill ? clipSpeedRate(seg) : 1;
    const reverseVideo = !isStill && seg.reverse ? ',reverse' : '';
    const speedVideo = !isStill && rate !== 1 ? `,setpts=PTS/${fmt(rate)},fps=${fps}` : '';
    const holdVideo = holdSec > 0 ? `,tpad=stop_mode=clone:stop_duration=${fmt(holdSec)}` : '';
    const trim = isStill
      ? `trim=start=0:end=${fmt(seg.duration)}`
      : `trim=start=${fmt(seg.inSec)}:end=${fmt(trimEndSec(seg, fps))}`;
    // The pad covers rounding only, so a source that is really short stays short instead of freezing.
    const frameFit = `,tpad=stop_mode=clone:stop=${roundingPadFrames(seg)},trim=end_frame=${frames}`;
    const wipeIn = wipes.get(i);
    const wipeOut = wipes.get(i + 1);
    const dissolveIn = dissolves.get(bounds[i]);
    const dissolveOut = dissolves.get(bounds[i + 1]);
    // What each cut effect lays over this segment, in order, each taking the picture so far. A dissolve puts the
    // segment before the cut over this one's first frames, and the segment after it over this one's last frames.
    const layers = [
      wipeIn && ((incoming, out) => musicVideoWipeFilter(wipeIn, { width: canonW, height: canonH, fps, outgoing: `held${i - 1}`, incoming, out, key: i })),
      dissolveIn?.after && ((picture, out) => dissolveHalfFilters({
        picture, other: `${dissolveIn.after.hold ? 'held' : 'past'}${i - 1}`, out, from: 0, frames: dissolveIn.after.frames, rising: false, fps, key: `din${i}`,
      })),
      dissolveOut?.before && ((picture, out) => dissolveHalfFilters({
        picture, other: `lead${i + 1}`, out, from: frames - dissolveOut.before.frames, frames: dissolveOut.before.frames, rising: true, fps, key: `dout${i}`,
      })),
    ].filter(Boolean);
    // What its neighbours' effects take from it, out of its own stream so no file is decoded twice: footage outside the
    // trim, or its picture at a cut.
    const footage = [
      dissolveIn?.before && !dissolveIn.before.hold && { ...dissolveIn.before, label: `lead${i}`, at: 0 },
      dissolveOut?.after && !dissolveOut.after.hold && { ...dissolveOut.after, label: `past${i}`, at: 1 },
    ].filter(Boolean);
    const heldFrames = wipeOut?.frames ?? (dissolveOut?.after?.hold ? dissolveOut.after.frames : 0);
    const edges = [dissolveIn?.before?.hold && `first${i}`, heldFrames > 0 && `tail${i}`].filter(Boolean);
    const split = (labels) => `${labels.length > 1 ? `,split=${labels.length}` : ''}[${labels.join('][')}]`;

    // A moving crop follows the shot's own frames, so it is drawn after the speed, the direction and the hold. Its picture
    // is made before them, as `reverse` holds every frame of the clip. Footage outside the shot rests at the end it meets.
    const moving = isMovingCrop(seg.crop) ? framingMoveFilters(seg.crop, canonW, canonH, { frames, reverse: Boolean(reverseVideo) }) : null;
    const fitted = moving ? (seg.mirror ? 'hflip,' : '') : `${timelineFitFilter(seg, canonW, canonH)},format=yuv420p,`;
    const source = `[${vIdx}:v]${fitted}fps=${fps}`;
    const shown = `${trim},setpts=PTS-STARTPTS${moving ? `,${moving.picture}` : ''}${reverseVideo}${speedVideo}${holdVideo}${frameFit}${moving ? `,${moving.move}` : ''}${fadeChain('fade', seg, interval)}`;
    let picture = layers.length ? `base${i}` : `v${i}`;
    if (footage.length) {
      filters.push(`${source}${split([`src${i}`, ...footage.map(({ label }) => `${label}src`)])}`, `[src${i}]${shown}${split([picture, ...edges])}`);
      for (const { label, at, startFrame, frames: count } of footage) {
        // Padded for rounding like the segment itself: a file whose picture starts or ends a frame off would leave the blend a frame short.
        const resting = moving ? `,${timelineFitFilter({ crop: framingAt(seg.crop, at) }, canonW, canonH)},format=yuv420p` : '';
        filters.push(`[${label}src]trim=start=${fmt(startFrame / fps)}:end=${fmt((startFrame + count) / fps)},tpad=stop_mode=clone:stop=${roundingPadFrames(seg)}${resting}[${label}]`);
      }
    } else {
      filters.push(`${source},${shown}${split([picture, ...edges])}`);
    }
    if (dissolveIn?.before?.hold) filters.push(`[first${i}]trim=end_frame=1,tpad=stop_mode=clone:stop=${dissolveIn.before.frames - 1}[lead${i}]`);
    if (heldFrames) {
      // Give all frames the same timestamp on the held branch. The fps filter keeps the last
      // picture at that time even when retiming rounded the segment to a different frame count.
      filters.push(`[tail${i}]setpts=0,tpad=stop_mode=clone:stop=${heldFrames + 1},fps=${fps}[held${i}]`);
    }
    layers.forEach((layer, k) => {
      const out = k === layers.length - 1 ? `v${i}` : `mix${i}x${k}`;
      filters.push(...layer(picture, out));
      picture = out;
    });

    if (pictureOnly) {
      concatStreams.push(`[v${i}]`);
      continue;
    }

    // The silent stub must share the real-audio branches' sample format and
    // layout — concat=v=1:a=1 fails fast with "Input link parameters do not
    // match" if they diverge.
    const vol = clipVolume * (seg.volume == null ? 1 : seg.volume);
    if (!isStill && seg.hasAudio && vol > 0) {
      const lead = vol === 1 ? [] : [`volume=${fmt(vol)}`];
      const reverseAudio = seg.reverse ? ',areverse' : '';
      let speedAudio = '';
      if (rate !== 1) {
        speedAudio = `,${atempoChain(rate)}`;
      }
      filters.push(
        `[${vIdx}:a]${AUDIO_NORM},atrim=start=${fmt(seg.inSec)}:end=${fmt(seg.outSec)},asetpts=PTS-STARTPTS${reverseAudio}${speedAudio},${fitAudio(interval)}${fadeChain('afade', seg, interval, lead)}[a${i}]`
      );
    } else {
      // -t bounds the otherwise-infinite anullsrc to the segment's interval so
      // concat gets a length-matched silent track. No volume or fade here — the
      // stream is already silence. A muted clip takes it too, never its own audio.
      const aIdx = inputIdx++;
      inputs.push('-f', 'lavfi', '-t', fmt(interval), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      filters.push(`[${aIdx}:a]${AUDIO_NORM},asetpts=PTS-STARTPTS,${fitAudio(interval)}[a${i}]`);
    }
    concatStreams.push(`[v${i}][a${i}]`);
  }

  // Label the concat outputs as the FINAL outputs whenever no later lane
  // post-processes them, so a plain clip-only project still produces the exact
  // minimal graph it always has.
  // From ffmpeg 8 the encoder reads colour properties off the FRAMES, silently
  // overriding the container flags — so a flags-only output still decodes
  // washed-out. `setparams` stamps the frames; the caller probes for it once
  // (`bt709TagFilter()`) and passes the string in, keeping this builder pure.
  const tag = typeof colorTagFilter === 'string' && colorTagFilter ? colorTagFilter : null;
  const videoOut = tag ? '[vpre]' : '[outv]';
  const vFinishedOut = overlays.length > 0 ? '[cv]' : videoOut;
  const vConcatOut = finish.filters.length ? '[cat]' : vFinishedOut;
  const aConcatOut = audioTracks.length > 0 ? '[ca]' : '[outa]';
  filters.push(`${concatStreams.join('')}concat=n=${segments.length}:v=1:a=${pictureOnly ? 0 : 1}${vConcatOut}${pictureOnly ? '' : aConcatOut}`);

  // Fades and glitches over the joined picture, before the overlay lane so a logo is never faded or glitched.
  if (finish.filters.length) filters.push(`[cat]${finish.filters.join(',')}${vFinishedOut}`);

  // Overlay lane. Each overlay input is looped for the WHOLE timeline rather
  // than just its own window: overlay() blocks waiting on a secondary frame
  // when the secondary stream starts late, so we keep it always-available and
  // gate visibility with enable=between() on the output frame number. The alpha
  // fades therefore run on the shared timeline clock, not an overlay-local one.
  let overlayIn = '[cv]';
  overlays.forEach((ov, j) => {
    const oIdx = inputIdx++;
    inputs.push(...stillInputOptions(ov.assetPath), '-t', fmt(totalDuration), '-i', ov.assetPath);
    // -2 keeps the auto-derived height even — libx264 rejects odd dimensions
    // once the overlay is composited back into yuv420p.
    const w = Math.max(2, Math.round((ov.width * canonW) / 2) * 2);
    const x = Math.round(ov.x * canonW);
    const y = Math.round(ov.y * canonH);
    const end = Math.min(totalDuration, ov.startSec + ov.durationSec);
    // An overlay running past the end of the video lane has its window cut
    // short, which can leave its fades longer than the window itself. Refit
    // them against the VISIBLE span — the same rule the preview applies — or
    // the ramp never completes before `enable` cuts the overlay off, and the
    // render pops from most-of-opaque to nothing on the last frame.
    const fades = fitFades(ov.fadeInSec, ov.fadeOutSec, end - ov.startSec);
    const chain = [`scale=${w}:-2`, `fps=${fps}`, 'format=rgba'];
    if (ov.opacity < 1) chain.push(`colorchannelmixer=aa=${fmt(ov.opacity)}`);
    if (fades.fadeInSec > 0) chain.push(`fade=t=in:st=${fmt(ov.startSec)}:d=${fmt(fades.fadeInSec)}:alpha=1`);
    if (fades.fadeOutSec > 0) {
      chain.push(`fade=t=out:st=${fmt(end - fades.fadeOutSec)}:d=${fmt(fades.fadeOutSec)}:alpha=1`);
    }
    filters.push(`[${oIdx}:v]${chain.join(',')}[ov${j}]`);
    const out = j === overlays.length - 1 ? videoOut : `[ovc${j}]`;
    // Chosen by frame number: `between` includes its end, and a rounded time can miss the first frame.
    const first = Math.round(ov.startSec * fps);
    const last = Math.max(first, Math.round(end * fps) - 1);
    filters.push(
      `${overlayIn}[ov${j}]overlay=x=${x}:y=${y}:eof_action=pass:enable='between(n,${first},${last})'${out}`
    );
    overlayIn = out;
  });

  // Audio bed — the mix chain lives in audioBedMix.js, shared with the Music
  // Video render's optional sound-design bed (#8988).
  if (audioTracks.length > 0) {
    const bed = buildAudioBedMix({ beds: audioTracks, firstInputIdx: inputIdx, mainLabel: '[ca]', outLabel: '[outa]',
      limitPeak: audioTracks.some(track => track.volume > 1) });
    inputs.push(...bed.inputs);
    filters.push(...bed.filters);
  }

  if (tag) filters.push(`[vpre]${tag}[outv]`);

  const args = [
    ...inputs,
    // Each scaler opens its own pool of one thread per core, and a dissolve adds one for each side. Small pools keep a
    // long film under the system's threads-per-process limit (16,384 on macOS).
    ...(finish.dissolves.length ? ['-filter_complex_threads', '4'] : []),
    '-filter_complex', filters.join(';'),
    '-map', '[outv]',
    ...(pictureOnly ? ['-an'] : ['-map', '[outa]']),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    ...(pictureOnly ? [] : ['-c:a', 'aac', '-b:a', '192k']),
    // Untagged H.264 decodes washed-out or over-saturated depending on the
    // player; stills and overlays re-encoded here must match the tagged stitch
    // path or one output file carries two colour interpretations.
    ...BT709_CONTAINER_ARGS,
    ...STRIP_METADATA_ARGS,
    '-movflags', '+faststart',
    '-progress', 'pipe:2',
    '-y',
    outputPath,
  ];

  return { args, totalDuration, frameBounds: bounds, canonW, canonH, fps, notes: finish.notes };
}

export function cancelRender(jobId) {
  const job = jobs.get(jobId);
  if (!job) return false;
  // The film-look pass runs after ffmpeg exits; its browsers stop on this signal.
  if (job.lookPass && !job.lookPass.signal.aborted) {
    job.cancelRequested = true;
    job.lookPass.abort();
    return true;
  }
  if (job.starting) {
    job.cancelRequested = true;
    return true;
  }
  const proc = job.process;
  if (!proc || proc.exitCode != null || proc.signalCode != null) return CANCEL_ALREADY_TERMINAL;
  // ffmpeg can handle SIGTERM itself and report an exit code with no signal.
  job.cancelRequested = true;
  killWithEscalation(proc, { label: 'ffmpeg render', stillRunning: () => job.process === proc });
  return true;
}

async function filmInputStamp(timeline) {
  const files = new Set([...timeline.segments, ...timeline.overlays, ...timeline.audioTracks]
    .map(item => item.videoPath ?? item.assetPath).filter(Boolean));
  // Bump the rendering version when an encoder change invalidates identical source edits. A change to some cuts only
  // marks those, so the other films keep their MP4: exports before #28324 played most dissolves as hard cuts.
  const changed = hasDissolve(timeline.segments) ? ['dissolve-held'] : [];
  const stamps = await mapWithConcurrency([...files], 8, async path => {
    const { size, mtimeMs } = await stat(path);
    return [path, size, mtimeMs];
  });
  return sha256Text(JSON.stringify([1, stamps, ...changed]));
}

const usableFilmExport = async last => Boolean(await verifiedFilmExport(last));

async function isStillCurrent(project, inputStamp, timeline) {
  const { getWork } = await import('../writersRoom/workManifest.js');
  const work = await getWork(project.source.workId);
  const revision = work.drafts.find(item => item.id === work.activeDraftVersionId);
  return revision && !filmCutIsStale({ ...project.source, canvas: project.canvas }, revision)
    && (await getProject(project.id))?.updatedAt === project.updatedAt && inputStamp === await filmInputStamp(timeline);
}

/**
 * Render a project's saved cut. `refuseUnchanged` answers 409 RENDER_UNCHANGED when its newest render already shows
 * that cut, so a second press never spends a long render by accident.
 */
export async function renderProject(projectId, options = {}) {
  if (deleting.has(projectId)) throw new ServerError('Timeline deletion in progress.', { status: 409, code: 'CONFLICT' });
  const permit = maintenance.admit('timeline', projectId, { continuation: true, parentKinds: ['media'] });
  const jobId = randomUUID();
  const releaseSlot = () => {
    if (projectRenders.get(projectId) === jobId) {
      projectRenders.delete(projectId);
      const workId = jobs.get(jobId)?.filmWorkId;
      if (workId) writersRoomEvents.emit('film-cuts', { workId });
    }
    permit.finish();
  };
  try {
    const existingJobId = projectRenders.get(projectId);
    if (existingJobId) {
      throw new ServerError('Render already in progress for this project', {
        status: 409,
        code: 'RENDER_IN_PROGRESS',
        context: { jobId: existingJobId },
      });
    }
    const job = { id: jobId, projectId, status: 'running', starting: true, clients: [], process: null };
    jobs.set(jobId, job);
    projectRenders.set(projectId, jobId);
    try {
      return await permit.run(() => renderAdmittedProject(job, options, permit, releaseSlot));
    } catch (err) {
      Object.assign(job, { status: job.cancelRequested ? 'canceled' : 'error', starting: false, lastError: err.message });
      broadcastSse(job, { type: job.status, error: err.message });
      closeJobAfterDelay(jobs, jobId);
      throw err;
    }
  } catch (err) {
    releaseSlot();
    throw err;
  }
}

/** `resolveTimeline` for a saved project. A cut that Film made names a missing file by its shot and take. */
const resolveSavedCut = project => resolveTimeline(project).catch(async error => {
  if (error.code !== 'MISSING_CLIPS' || !isFilmMadeCut(project.source)) throw error;
  const { savedCutRefusal } = await import('../writersRoom/film/missingFiles.js');
  throw await savedCutRefusal(error, project);
});

async function renderAdmittedProject(job, { posterSec, refuseUnchanged = false, expectedUpdatedAt }, permit, releaseSlot) {
  const { id: jobId, projectId } = job;
  const project = await getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  if (expectedUpdatedAt && expectedUpdatedAt !== project.updatedAt) {
    throw new ServerError('Timeline changed before rendering. Reload the film.', { status: 409, code: 'CONFLICT' });
  }
  const managed = project.source?.managed;
  const resolved = managed ? await resolveSavedCut(project) : null;
  const inputStamp = managed ? await filmInputStamp(resolved) : null;
  if (managed && !await isStillCurrent(project, inputStamp, resolved)) {
    throw new ServerError('This edit is out of date. Render from Film.', { status: 409, code: 'CONFLICT' });
  }
  const cutHash = timelineCutHash(project);
  if (refuseUnchanged) {
    const last = latestTimelineRenders(await loadHistory()).get(projectId);
    if (repeatsTimelineRender(last, project) && (!managed || (inputStamp === last.inputStamp && await usableFilmExport(last)))) {
      throw new ServerError('This cut has not changed since its last render. Send { again: true } to render it again.', {
        status: 409, code: 'RENDER_UNCHANGED', context: lastRenderOf(last),
      });
    }
  }

  const ffmpeg = requireFfmpeg(await findFfmpeg());

  const timeline = resolved ?? await resolveSavedCut(project);
  await ensureDir(PATHS.videos);
  await ensureDir(PATHS.videoThumbnails);

  if (project.source) {
    job.filmWorkId = project.source.workId;
    announceFilmCuts(project);
  }
  const filename = `timeline-${projectId.slice(0, 8)}-${Date.now()}.mp4`;
  const outputPath = join(PATHS.videos, filename);
  const { args, totalDuration, frameBounds, canonW, canonH, fps, notes: finishNotes } = buildFfmpegArgs(timeline, outputPath, { colorTagFilter: await bt709TagFilter() });
  const notes = timelineRenderNotes(finishNotes, { project, segments: timeline.segments, bounds: frameBounds, fps });
  // Loaded only for a Film cut: the pass pulls in the composition browser and the look runtimes.
  const finishing = timelineFinishing(project, timeline.segments, frameBounds.map((frame) => frame / fps));
  const filmLook = finishing ? await import('../musicVideo/filmLookFinish.js') : null;
  const lookPass = filmLook?.filmLookFinishNeeded(finishing, { shotLooks: true }) ? filmLook : null;
  // With a film look the encode takes the first half of the progress bar and the pass the rest.
  const encodeShare = lookPass ? 0.5 : 1;

  // Even a few timed effects can exceed command-line limits. Keep the path
  // through staging so a partial write is cleaned up too.
  let graphFile = join(tmpdir(), `portos-timeline-${jobId}.filtergraph`);
  const dropGraphFile = () => graphFile && unlink(graphFile).catch(err => {
    if (err.code !== 'ENOENT') console.warn(`⚠️ Timeline render [${jobId.slice(0, 8)}] filter cleanup failed: ${err.code}`);
  });
  let proc;
  try {
    const graph = await filterGraphViaFile(ffmpeg, args, graphFile);
    graphFile = graph.file;
    if (job.cancelRequested) throw new ServerError('Render cancelled', { status: 409, code: 'RENDER_CANCELED' });
    proc = spawn(ffmpeg, graph.args, safeChildProcessOptions({ stdio: ['ignore', 'ignore', 'pipe'] }));
  } catch (err) {
    await dropGraphFile();
    throw err;
  }
  Object.assign(job, { process: proc, totalDuration, starting: false });

  for (const note of notes) console.log(`📝 Timeline render [${jobId.slice(0, 8)}]: ${note}`);
  console.log(`🎞️ Rendering timeline [${jobId.slice(0, 8)}]: project=${projectId.slice(0, 8)} segments=${timeline.segments.length} overlays=${timeline.overlays.length} beds=${timeline.audioTracks.length} duration=${totalDuration.toFixed(2)}s filmLook=${lookPass ? 'on' : 'off'}`);

  // Spawn-state tracking + exactly-once terminal guard + pre-vs-post-spawn
  // dispatch live in the shared helper; only the finalize bodies below are
  // service-specific (timeline does NOT mutate any project status).
  attachFfmpegProgress(proc, {
    durationUs: totalDuration * 1_000_000,
    onProgress: (progress) => broadcastSse(job, { type: 'progress', progress: progress * encodeShare }),
    label: `Timeline render [${jobId.slice(0, 8)}]`,
    onProcessError: (err) => {
      // Post-spawn error (e.g. a failed kill during cancel). The ffmpeg is
      // still live — do NOT release the project mutex or null job.process
      // here, or a replacement render could spawn and overlap it. Record the
      // reason; the pending 'close' runs the sole terminal finalization.
      job.lastError = `ffmpeg process error: ${err.message}`;
      console.log(`⚠️ Timeline render post-spawn error [${jobId.slice(0, 8)}]: ${err.message}`);
    },
    onSpawnError: async (err) => {
      // Pre-spawn failure: the child never started, so 'close' won't follow.
      job.process = null;
      await dropGraphFile();
      job.status = 'error';
      const reason = `Failed to spawn ffmpeg: ${err.message}`;
      job.lastError = reason;
      console.error(`❌ Timeline render spawn error [${jobId.slice(0, 8)}]: ${reason}`);
      broadcastSse(job, { type: 'error', error: reason });
      releaseSlot();
      closeJobAfterDelay(jobs, jobId);
    },
    onClose: async (code, signal) => {
      // Runs outside the request lifecycle — an uncaught throw from
      // generateThumbnail/loadHistory/saveHistory would crash the process, so
      // wrap the body and surface the failure over SSE instead.
      try {
        job.process = null;
        const fail = async (canceled, reason) => {
          // 'canceled' (single l) matches every other SSE emitter in the app —
          // useSseProgress treats it as terminal.
          job.status = canceled ? 'canceled' : 'error';
          job.lastError = reason;
          // A cancel is a user action (stdout); a non-zero exit is a failure (#7945).
          const logClose = canceled ? console.log : console.error;
          logClose(`${canceled ? '🛑' : '❌'} Timeline render ${canceled ? 'cancelled' : 'failed'} [${jobId.slice(0, 8)}]: ${reason}`);
          await unlink(outputPath).catch((err) => { if (err.code !== 'ENOENT') maintenance.markCurrentUnsettled(); });
          broadcastSse(job, { type: canceled ? 'canceled' : 'error', error: reason });
        };
        const canceled = job.cancelRequested || signal === 'SIGTERM' || signal === 'SIGKILL';
        if (canceled || code !== 0) {
          await fail(canceled, canceled ? 'Render cancelled' : signal ? `Killed by signal ${signal}` : `ffmpeg exit ${code}`);
          return;
        }
        if (lookPass) {
          // The pass leaves the encode untouched when it fails or is cancelled, so
          // `fail` removes the whole render and no history entry is written.
          job.lookPass = new AbortController();
          const failure = await lookPass.applyFilmLookFinish({
            project: finishing, shotLooks: true, path: outputPath, jobId, signal: job.lookPass.signal,
            label: 'Video Timeline film look',
            onProgress: (fraction) => broadcastSse(job, { type: 'progress', progress: encodeShare + (1 - encodeShare) * fraction }),
          }).then(() => null, (err) => err);
          job.lookPass = null;
          if (failure || job.cancelRequested) {
            await fail(job.cancelRequested, job.cancelRequested ? 'Render cancelled' : `Film look failed: ${failure.message}`);
            return;
          }
        }
        const thumb = await withBackupAssetPublication(async () => {
          try {
            // The encode args already include -movflags +faststart, so no separate
            // remux pass is needed here.
            if (managed) {
              const { probeVideoStreamInfo } = await import('../../lib/ffmpeg.js');
              const video = await probeVideoStreamInfo(outputPath);
              // A film edit made during the encode cannot reach the resolved timeline, so only the
              // output and its source files are checked here. Currency decides retirement below.
              if (video.width !== canonW || video.height !== canonH || !video.frameCount
                || Math.abs(video.frameCount - frameBounds.at(-1)) > 1 || !video.fps || Math.abs(video.fps - fps) > 0.01
                || !await hasAudioStream(outputPath)
                || inputStamp !== await filmInputStamp(timeline)) {
                const earlier = latestTimelineRenders(await loadHistory()).has(projectId);
                throw new Error(`The new MP4 could not be verified.${earlier ? ' The previous MP4 is still available.' : ''}`);
              }
            }
            const thumb = await generateThumbnail(outputPath, jobId, { atSec: posterSec });

            // Push to existing video history with a timelineProjectId flag so the
            // Media History page picks it up alongside generated clips.
            const meta = {
              id: jobId,
              prompt: `Timeline: ${project.name}`,
              modelId: 'timeline',
              seed: 0,
              width: canonW,
              height: canonH,
              numFrames: frameBounds.at(-1),
              fps,
              filename,
              thumbnail: thumb,
              createdAt: new Date().toISOString(),
              timelineProjectId: projectId,
              ...(managed && { inputStamp }),
              timelineCutHash: cutHash,
              // Where each take plays in this file, for an export review (lib/video/exportReviewMap.js).
              exportEditMap: videoTimelineEditMap(timeline),
              // What this file does not draw, kept so it can be read after the render's toast is gone.
              ...(notes.length && { notes: [...notes] }),
            };
            // Serialized append through the single shared history tail so a concurrent
            // download/render/timeline write can't clobber this entry.
            await mutateVideoHistory((history) => { history.unshift(meta); return history; });
            await fileOwnedMediaBestEffort('timeline', project, [videoItem(jobId)]);
            return thumb;
          } catch (error) {
            await discardUnpublishedVideo({ jobId, outputPath });
            throw error;
          }
        }, {
          timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
          onWait: () => console.log(`⏸️ Timeline render [${jobId.slice(0, 8)}] waiting for the backup to finish before saving`),
        });
        if (managed) await queueProjectWrite(async () => {
          // An MP4 of an earlier edit never moves another export to Trash.
          if (!await isStillCurrent(project, inputStamp, timeline)) {
            notes.push('The film changed while this rendered. This MP4 shows the earlier edit.');
            return;
          }
          const { retireRenders } = await import('./renderStorage.js');
          await retireRenders(await getProject(project.id), { replacementId: jobId });
        }).catch(error => {
          notes.push('Earlier renders could not be cleaned up. Review timeline storage.');
          console.warn(`⚠️ Film render cleanup failed: ${error.message}`);
        });
        job.status = 'complete';
        console.log(`✅ Timeline rendered [${jobId.slice(0, 8)}]: ${filename}`);
        broadcastSse(job, { type: 'complete', result: { id: jobId, filename, thumbnail: thumb, path: `/data/videos/${filename}`, notes, sourceUpdatedAt: project.updatedAt } });
      } catch (err) {
        permit.markUnsettled();
        const reason = `Post-render failed: ${err.message}`;
        job.status = 'error';
        job.lastError = reason;
        console.error(`❌ Timeline render post-processing error [${jobId.slice(0, 8)}]: ${reason}`);
        broadcastSse(job, { type: 'error', error: reason });
      } finally {
        await dropGraphFile();
        releaseSlot();
        closeJobAfterDelay(jobs, jobId);
      }
    },
  });

  return { jobId };
}
