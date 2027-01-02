/**
 * Music Video — publishing kit (#9281).
 *
 * Everything a release needs that the project already knows: platform encodes
 * of the final render (an X-sized up-to-1080p, a 720p preview, a hook teaser),
 * thumbnail candidates, an SRT of the timed lyrics, YouTube chapters, and
 * per-platform copy the director edits. `project.publishKit` is an additive
 * field on the whole-record LWW body (same posture as `excerpts`), so an older
 * peer carries it through untouched.
 *
 * The build runs ffmpeg, plus one browser render of the 9:16 cut when the
 * composition lays itself out at that frame; the copy is ONE user-triggered
 * LLM call (AI Provider Usage Policy) and every field stays editable afterwards.
 */
import { assertRenderCleanupIdle } from './render/renderCleanupActivity.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { FINISHED_OUTPUT_ADMISSION_MS } from '../../lib/backupPublicationWait.js';
import { holdsBackupAssetPublication, withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { safeUnder, edgeFadeFilter, findFfmpeg, runFfmpegProcess, probeVideoDuration, probeVideoStreamInfo, probeVideoAudioSampleCount, planLoudnessMaster, reportMasteredLoudness, installEncodedVideo, MASTER_LOUDNESS, AAC_ENCODE_ARGS, STRIP_METADATA_ARGS } from '../../lib/ffmpeg.js';
import { listProjects, withProjectMediaMutation } from './projects/projects.js';
import { createProjectJobRunner } from './projects/projectJobRunner.js';
import { requireProject, mutateProjectRecord, isMediaRelease, publishPage } from '../mediaPublish/owners.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { kitCutWindows, SOCIAL_VIDEO_ARGS } from './socialCuts.js';
import { matchesMusicVideoAspect, musicVideoAspect } from '../../lib/musicVideo/musicVideoAspect.js';
import { publishCropRect } from '../../lib/musicVideo/musicVideoPublishCrop.js';
import { clipMirrored } from '../../lib/musicVideo/musicVideoLayers.js';
import { defaultVerticalFrameOptions, projectTimedLyricLines, verticalSongSeconds, VERTICAL_SONG_LIMIT_SEC } from '../../lib/musicVideo/musicVideoVerticalFrame.js';
import { musicVideoDependencyChanges } from '../../lib/musicVideo/musicVideoDependencies.js';
import { PUBLISH_COPY_NOTES_MAX } from '../../lib/musicVideo/publishCopyLimits.js';
import { buildChapters, buildSrt, buildPublishCopyPrompt, parsePublishCopy, normalizeCopyOptions, PUBLISH_PLATFORMS } from './publishKitText.js';
import { canonicalizeSunoUrl, isSunoShareLink } from '../sunoShareLink.js';
import { admittedRenderMap } from '../renderActivity.js';
import { pickThumbnailFrames, scoreThumbnailFrame, thumbnailCandidates } from './thumbnailFrames.js';

import { resolveRenderVideoFile } from './render/finalRenderFile.js';
import { getHistoryItem } from '../videoGen/history.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

const projectBuilds = admittedRenderMap('music-video-publish-kit', { noun: 'publishing kit build', link: publishPage });
// 9:16 canvas: the full frame fitted to width over a blurred, cover-scaled copy of itself, so edge text is never cropped.
export const VERTICAL_FIT_FILTER = 'split[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:4[b];[fg]scale=1080:1920:force_original_aspect_ratio=decrease[f];[b][f]overlay=(W-w)/2:(H-h)/2,setsar=1';
// A master already 9:16 fills the canvas; cover rather than fit, so a near-exact size (768x1344) gets no blurred slivers.
const VERTICAL_NATIVE_FILTER = 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1';
const AUDIO_ARGS = [...AAC_ENCODE_ARGS, ...STRIP_METADATA_ARGS, '-movflags', '+faststart'];

export const projectPublishKit = (project) => (project?.publishKit && typeof project.publishKit === 'object' ? project.publishKit : {});

const kitError = (status, code, message, context) => new ServerError(message, { status, code, ...(context ? { context } : {}) });

const runner = createProjectJobRunner({
  label: 'Music-video publishing kit',
  active: projectBuilds,
  errorCode: false,
  canceledFrame: { error: 'Publishing kit build cancelled' },
  busyError: ({ jobId }) => kitError(409, 'PUBLISH_KIT_BUILD_IN_PROGRESS', 'A publishing kit build is already running for this project', jobId ? { jobId, status: 'running' } : undefined),
  onError: (err, job) => console.error(`❌ Music-video publishing kit failed [${job.id.slice(5, 13)}]: ${err.message}`),
});
export const attachPublishKitSseClient = runner.attachClient;
export const cancelPublishKitBuild = runner.cancel;

/**
 * The build running for a project (`{ jobId, status }`), so a reloaded page can
 * reattach. Only once its SSE job exists: during the prerequisite lookup the
 * reservation holds the slot but there is nothing to attach to yet.
 */
export const isPublishKitBuildActive = (projectId) => projectBuilds.has(projectId);

export const getActivePublishKitBuild = (projectId) => {
  const jobId = runner.activeJobId(projectId);
  return jobId ? { jobId, status: 'running' } : null;
};

/** The final render's file (the YouTube master), or a 409 naming what's missing. */
export async function finalRenderFile(project) {
  if (!project.renderHistoryId) throw kitError(409, 'NO_FINAL_RENDER', 'Render the final video before building the publishing kit');
  const resolved = await resolveRenderVideoFile(project.renderHistoryId);
  if (!resolved) throw kitError(409, 'NO_FINAL_RENDER', 'The final render file is missing — render the final video again');
  return resolved;
}

const staleCropPreview = () => kitError(409, 'PUBLISH_CROP_PREVIEW_STALE', 'The master or hook window changed. Refresh the crop preview before building.');
const readPublishPlatforms = async () => (await import('./publish/platforms.js')).getPublishPlatforms().catch(() => null);
// The final's cold open (`songStartSec`) and song length, as its history entry recorded them.
export const finalLeadSec = (entry) => (Number.isFinite(entry?.songStartSec) && entry.songStartSec > 0 ? entry.songStartSec : 0);
const finalSongSec = (entry) => (Number.isFinite(entry?.songDurationSec) && entry.songDurationSec > 0 ? entry.songDurationSec : null);
// The choices this build used, so the next Rebuild starts from them. Frame text is kept only where
// it differs from the project's defaults, so a header nobody edited keeps following the title.
const builtOptions = (project, { loudnessPreset, vertical: { mode: _mode, span = 'hook', ...frame } = {}, mode, cropPosition }) => {
  const defaults = defaultVerticalFrameOptions(project);
  const edited = mode === 'framed' ? Object.fromEntries(Object.entries(frame).filter(([key, value]) => value !== defaults[key])) : {};
  return { loudnessPreset, vertical: { mode, span, ...edited }, ...(mode === 'crop' ? { cropPosition } : {}) };
};
// Hook windows are chosen on the song's clock; the master plays `leadSec` of cold open first.
const shiftWindow = (window, leadSec) => (window && leadSec ? { ...window, startSec: round3(window.startSec + leadSec), endSec: round3(window.endSec + leadSec) } : window);
const publishWindows = (project, platforms, leadSec = 0) => {
  const { teaser, vertical } = kitCutWindows(project, { sunoHook: platforms?.sunoHook?.enabled === true && !project.publishKit?.skippedTargets?.includes('sunoHook') });
  return { teaser: shiftWindow(teaser, leadSec), vertical: shiftWindow(vertical, leadSec) };
};

async function resolveCropPreview(project, { entry, path }, expected) {
  const [{ width, height }, durationSec] = await Promise.all([probeVideoStreamInfo(path), probeVideoDuration(path)]);
  // Resolve the current master and hook inputs after probing, just before kickoff.
  const [current, platforms] = await Promise.all([requireProject(project.id), readPublishPlatforms()]);
  if (current.renderHistoryId !== project.renderHistoryId) throw staleCropPreview();
  const windows = publishWindows(current, platforms, finalLeadSec(entry));
  const { vertical } = windows;
  const endSec = Math.min(vertical?.endSec ?? 0, durationSec ?? 0);
  if (musicVideoAspect(current) !== '16:9' || !vertical || endSec <= vertical.startSec || width <= height || !publishCropRect(width, height, 0.5)) {
    if (expected) throw staleCropPreview();
    throw kitError(409, 'PUBLISH_CROP_UNAVAILABLE', 'Crop preview needs a readable landscape final render and a hook window inside it.');
  }
  const preview = { renderHistoryId: current.renderHistoryId, filename: entry.filename, width, height, startSec: vertical.startSec, endSec };
  if (expected && Object.entries(preview).some(([key, value]) => expected[key] !== value)) throw staleCropPreview();
  return { preview, windows: { ...windows, vertical: { ...vertical, endSec } } };
}

export async function getPublishKitCropPreview(projectId) {
  const project = await requireProject(projectId);
  const { preview } = await resolveCropPreview(project, await finalRenderFile(project));
  return preview;
}

/** A file an older build left behind, deleted only once no project's kit still names it (a clone shares the record). */
export async function releaseKitFiles(filenames, keep = [], projectId = null) {
  const candidates = filenames.filter(Boolean);
  if (!candidates.length) return;
  const run = () => withProjectMediaMutation(async () => {
    const others = isMediaRelease(projectId) ? [await requireProject(projectId)] : await listProjects({ stored: true, includeDeleted: true });
    const referenced = new Set(keep);
    for (const p of others) {
      const kit = projectPublishKit(p);
      // A made YouTube thumbnail (and each A/B variant) also holds the kit frame it was made from,
      // so a rebuild leaves it there to re-set in new lettering.
      const made = [kit.coverArt, kit.youtubeThumbnail, ...(Array.isArray(kit.youtubeThumbnailTests) ? kit.youtubeThumbnailTests : [])].filter(Boolean);
      const madeFrom = made.map((t) => (t.source?.kind === 'thumbnail' ? t.source.filename : null));
      for (const f of [...(kit.exports || []).map((e) => e.filename), ...(kit.thumbnails || []), ...(kit.frames || []), kit.captionsFilename, kit.coverArt?.filename, ...made.map((t) => t.filename), ...madeFrom]) if (f) referenced.add(f);
    }
    for (const name of candidates) {
      if (referenced.has(name)) continue;
      const root = /\.(jpg|png)$/.test(name) ? PATHS.videoThumbnails : PATHS.videos;
      const path = safeUnder(root, name);
      if (path) await unlink(path).catch(() => {});
    }
  });
  await (holdsBackupAssetPublication() ? run() : withBackupAssetPublication(run));
}

async function masterPublishCopy(bin, path, signal) {
  const samples = await probeVideoAudioSampleCount(path);
  signal.throwIfAborted();
  if (samples == null) throw new Error('The copy has no measurable audio track duration');
  // The MP4 carries the intended audio length even when its last AAC frame
  // decodes more samples. Keep that length and the original stream timestamps.
  const trim = `atrim=end_sample=${samples}`;
  const { filter, before } = await planLoudnessMaster({ bin, inputArgs: ['-i', path], prefilter: trim, signal, preserveDynamics: true });
  const outputPath = `${path}.mastering.mp4`;
  let attenuation = '';
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runFfmpegProcess({ bin, signal, args: [
        '-hide_banner', '-loglevel', 'error', '-copyts', '-i', path,
        '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', `${trim},${filter}${attenuation}`, ...AUDIO_ARGS,
        '-avoid_negative_ts', 'disabled', '-y', outputPath,
      ] });
      if (!result.ok) throw new Error(`Audio remux failed: ${result.reason || 'ffmpeg error'}`);
      const loudness = await reportMasteredLoudness({ bin, outputPath, before, signal });
      signal.throwIfAborted();
      // A rounded reading equal to the ceiling can still be over it. If AAC
      // used up the headroom, back off and encode again from the same source.
      if (loudness.truePeakDb < MASTER_LOUDNESS.truePeakDb) {
        const installed = await installEncodedVideo(outputPath, path, 'publish-kit loudness');
        if (!installed.ok) throw new Error(installed.reason);
        return loudness;
      }
      const correction = MASTER_LOUDNESS.truePeakDb - loudness.truePeakDb - 0.5;
      attenuation = `,volume=${correction.toFixed(2)}dB`;
    }
    throw new Error(`The delivered audio exceeds the ${MASTER_LOUDNESS.truePeakDb} dB true-peak ceiling`);
  } finally {
    await unlink(outputPath).catch(() => {});
  }
}

/**
 * Start a kit build: encodes, thumbnails, captions and chapters from the
 * current final render. Returns `{ jobId }`; progress streams over SSE and the
 * record carries the result.
 */
export async function startPublishKitBuild(projectId, { crop, loudnessPreset = 'as-mixed', vertical } = {}) {
  assertRenderCleanupIdle(projectId);
  // Reserve synchronously: final-render lookup and ffmpeg probing can overlap
  // another request before there is a background job to put in the registry.
  const { jobId } = runner.reserve(projectId, `mvpk-${randomUUID()}`);
  try {
    return await projectBuilds.run(projectId, () => beginPublishKitBuild(projectId, jobId, { crop, loudnessPreset, vertical }));
  } catch (error) {
    runner.unreserve(projectId, jobId);
    throw error;
  }
}

async function beginPublishKitBuild(projectId, jobId, { crop, loudnessPreset, vertical: verticalOptions }) {
  const project = await requireProject(projectId);
  if (crop && crop.renderHistoryId !== project.renderHistoryId) throw staleCropPreview();
  const master = await finalRenderFile(project);
  const { entry, path: masterPath } = master;
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const cropPlan = crop ? await resolveCropPreview(project, master, crop) : null;
  const rect = cropPlan ? publishCropRect(crop.width, crop.height, crop.position) : null;
  const pendingFiles = new Set();
  const tag = jobId.slice(5, 13);
  console.log(`📦 Building music-video publishing kit [${tag}]: project=${projectId.slice(0, 8)}`);

  const run = async ({ signal, job, broadcast }) => {
    await ensureDir(PATHS.videos);
    await ensureDir(PATHS.videoThumbnails);
    const lead = finalLeadSec(entry);
    const songSec = finalSongSec(entry);
    const probedDurationSec = await probeVideoDuration(masterPath);
    const durationSec = Number(entry.durationSec) > 0 ? Number(entry.durationSec) : probedDurationSec;
    const stem = `music-video-${projectId.slice(3, 11)}-${Date.now()}-${tag}`;
    // The vertical cut follows the teaser's hook unless the director posts Suno Hooks and that hook opens too late for one.
    const { teaser, vertical: hookVertical } = cropPlan?.windows ?? publishWindows(project, await readPublishPlatforms(), lead);
    const songOnly = verticalOptions?.span === 'song';
    const fullVertical = verticalOptions?.span === 'full' && durationSec > 0;
    const fromStart = songOnly || fullVertical;
    const landscape = musicVideoAspect(project) === '16:9';
    const framedVertical = verticalOptions?.mode === 'framed' && landscape;
    // Song only runs from the song's first note (after the cold open) for the song's length, at most 3:00.
    const songSeconds = songOnly ? verticalSongSeconds(project, durationSec, { songSec, leadSec: lead }) : 0;
    if (songOnly && !(songSeconds > 0)) throw new Error('Cannot determine the song length for the vertical export.');
    const vertical = songOnly ? { startSec: lead, endSec: lead + songSeconds } : fullVertical ? { startSec: 0, endSec: durationSec } : hookVertical;
    // Judged from the file: a release calls every portrait render 9:16, and a brief can change after the final.
    const masterSize = await probeVideoStreamInfo(masterPath);
    const portraitMaster = matchesMusicVideoAspect(masterSize?.width, masterSize?.height, '9:16');
    const verticalFade = !fromStart || (songOnly && songSeconds === VERTICAL_SONG_LIMIT_SEC && durationSec > vertical.endSec);
    const verticalLabel = vertical
      ? (fullVertical ? `Vertical 9:16 full (${Math.round(vertical.endSec - vertical.startSec)}s)` : `Vertical 9:16 ${songOnly ? 'song ' : ''}${Math.round(vertical.endSec - vertical.startSec)}s`)
      : '';
    const encodes = [
      { kind: 'x-1080p', label: 'X / social up to 1080p (12 Mbps)', filename: `${stem}-x-1080p.mp4`,
        args: ['-i', masterPath, '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", ...SOCIAL_VIDEO_ARGS, ...AUDIO_ARGS] },
      { kind: 'preview-720p', label: '720p preview', filename: `${stem}-preview-720p.mp4`,
        args: ['-i', masterPath, '-vf', "scale=-2:'trunc(min(720,ih)/2)*2'", '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p', ...AUDIO_ARGS] },
      ...(teaser ? [{ kind: 'teaser', label: `Teaser ${Math.round(teaser.endSec - teaser.startSec)}s`, filename: `${stem}-teaser.mp4`, window: teaser,
        args: ['-ss', String(teaser.startSec), '-t', String(teaser.endSec - teaser.startSec), '-i', masterPath, ...SOCIAL_VIDEO_ARGS,
          '-af', `asetpts=PTS-STARTPTS${edgeFadeFilter(teaser.endSec - teaser.startSec)}`, ...AUDIO_ARGS] }] : []),
      // #10150: TikTok/Reels and optional Shorts cuts use 9:16. A 16:9 master supports framed (header +
      // footer inside TikTok safe zone), custom horizontal crop, or native 9:16 composition reflow; a 9:16 master is
      // used as it is, and every other case is fitted over a blurred fill (#10377).
      ...(vertical ? [{
        kind: 'vertical-9x16', label: verticalLabel, filename: `${stem}-vertical.mp4`, window: vertical,
        layout: framedVertical ? 'framed' : rect ? 'crop' : portraitMaster ? 'native' : 'fit',
        framed: framedVertical ? async (outputPath, onProgress) => {
          const { renderVerticalFramedVideo } = await import('./verticalFrameRender.js');
          const defaults = defaultVerticalFrameOptions(project);
          await renderVerticalFramedVideo({
            ffmpeg, masterPath, outputPath,
            startSec: vertical.startSec, endSec: vertical.endSec, leadSec: lead,
            frameOptions: { ...defaults, ...verticalOptions },
            lyrics: projectTimedLyricLines(project),
            beats: project?.audioAnalysis?.beats || [],
            videoArgs: SOCIAL_VIDEO_ARGS, audioArgs: AUDIO_ARGS,
            fade: verticalFade, signal, onProgress,
          });
        } : null,
        native: (framedVertical || rect || fromStart || !landscape) ? null : async (outputPath, onProgress) => (await import('./render/excerptRender.js')).renderSeekedWindow(project, {
          startSec: vertical.startSec, endSec: vertical.endSec, aspect: '9:16', fade: true, videoArgs: SOCIAL_VIDEO_ARGS, outputPath, jobId: `${jobId}-vertical`, signal, onProgress,
        }),
        args: [
          ...(vertical.startSec > 0 ? ['-ss', String(vertical.startSec)] : []),
          '-t', String(vertical.endSec - vertical.startSec), '-i', masterPath,
          ...(songOnly ? ['-t', String(songSeconds)] : []),
          '-vf', rect ? `crop=${rect.width}:${rect.height}:${rect.x}:${rect.y}:exact=1,scale=1080:1920,setsar=1` : portraitMaster ? VERTICAL_NATIVE_FILTER : VERTICAL_FIT_FILTER, ...SOCIAL_VIDEO_ARGS,
          '-af', `asetpts=PTS-STARTPTS${verticalFade ? edgeFadeFilter(vertical.endSec - vertical.startSec) : ''}`, ...AUDIO_ARGS,
        ],
      }] : []),
    ];
    const candidates = thumbnailCandidates(project, durationSec, { leadSec: lead });
    const total = encodes.length + candidates.length;
    let done = 0;
    const step = () => broadcast({ type: 'progress', progress: Math.min(0.99, ++done / total) });
    // The native cut renders the composition as it is now; the rest of the kit is the master.
    // Only when the master was rendered from exactly this composition do they match.
    const matchesMaster = Boolean(project.renderDependencies) && !musicVideoDependencyChanges(project, project.renderDependencies).length;
    // A native cut that isn't available (footage, a document without the 9:16 frame, a composition
    // changed since the master, a failed render) falls back to the fitted master; a cancel still
    // cancels and leaves no partial file behind.
    const renderNative = async (encode, out) => {
      if (!matchesMaster) {
        // A release has no composition to change, so its fitted cut carries no reason.
        if (!project.source?.timelineId) {
          encode.fitReason = 'changed';
          console.log(`📐 ${encode.label} [${tag}]: the composition changed since the final render (or was never recorded), fitting the master`);
        }
        return false;
      }
      try {
        const slot = done;
        const progress = (fraction) => broadcast({ type: 'progress', progress: Math.min(0.99, (slot + Math.max(0, Math.min(1, fraction))) / total) });
        if (await encode.native(out, progress)) { encode.layout = 'native'; return true; }
        encode.fitReason = 'footage';
      } catch (error) {
        if (signal.aborted) throw error;
        encode.fitReason = 'unavailable';
        console.warn(`⚠️ Native ${encode.label} unavailable [${tag}], fitting the master instead: ${error.message}`);
      }
      await unlink(out).catch(() => {});
      return false;
    };
    for (const encode of encodes) {
      signal.throwIfAborted();
      const out = join(PATHS.videos, encode.filename);
      pendingFiles.add(out);
      if (encode.framed) {
        const slot = done;
        const progress = (fraction) => broadcast({ type: 'progress', progress: Math.min(0.99, (slot + Math.max(0, Math.min(1, fraction))) / total) });
        await encode.framed(out, progress);
      } else if (!(encode.native && await renderNative(encode, out))) {
        const result = await runFfmpegProcess({ bin: ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', ...encode.args, '-y', out] });
        if (!result.ok) throw new Error(`${encode.label} encode failed: ${result.reason || 'ffmpeg error'}`);
      }
      if (loudnessPreset === 'web') {
        encode.loudness = await masterPublishCopy(ffmpeg, out, signal).catch(error => {
          throw new Error(`${encode.label} Web mastering failed: ${error.message}`, { cause: error });
        });
      }
      const { width, height } = await probeVideoStreamInfo(out);
      Object.assign(encode, { width, height });
      step();
    }
    // Cut every candidate, keep the best frame of each shot, and drop the rest.
    // Keep the master dimensions; the cover and YouTube composers apply their own crops.
    const scored = [];
    for (const [i, c] of candidates.entries()) {
      signal.throwIfAborted();
      const name = `${stem}-thumb-${i + 1}.jpg`;
      const path = join(PATHS.videoThumbnails, name);
      pendingFiles.add(path);
      const result = await runFfmpegProcess({ bin: ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', '-ss', String(c.t), '-i', masterPath, '-frames:v', '1', '-q:v', '2', '-y', path] });
      if (result.ok) scored.push({ ...c, name, score: await scoreThumbnailFrame(path).catch(() => NaN) });
      else await unlink(path).catch(() => {});
      step();
    }
    const thumbnails = pickThumbnailFrames(scored).map((c) => c.name);
    await Promise.all(scored.filter((c) => !thumbnails.includes(c.name)).map((c) => unlink(join(PATHS.videoThumbnails, c.name)).catch(() => {})));
    const srt = buildSrt(project, { leadSec: entry.songStartSec });
    const captionsFilename = srt ? `${stem}-captions.srt` : null;
    if (srt) {
      const path = join(PATHS.videos, captionsFilename);
      pendingFiles.add(path);
      await writeFile(path, srt);
    }
    const previous = projectPublishKit(project);
    const staleFiles = [...(previous.exports || []).map((e) => e.filename), ...(previous.thumbnails || []), previous.captionsFilename].filter(Boolean);
    // ffmpeg wrote the kit's files in place; the row that first names them
    // commits under a backup lease (#9982). Stale files go only after it.
    signal.throwIfAborted();
    let cleanupError = null;
    await withBackupAssetPublication(async () => {
      if (signal.aborted) return;
      await mutateProjectRecord(projectId, (current) => {
        // Cancellation while waiting for the record lock is a settled no-op.
        if (signal.aborted) return { project: current, skipPersist: true };
        job.committing = true;
        const kit = projectPublishKit(current);
        return { project: { ...current, publishKit: {
          ...kit,
          builtAt: new Date().toISOString(),
          master: { filename: entry.filename, renderHistoryId: project.renderHistoryId,
            width: masterSize?.width, height: masterSize?.height,
            durationSec: probedDurationSec > 0 ? probedDurationSec : durationSec },
          exports: encodes.map(({ kind, label, filename, width, height, window, layout, fitReason, loudness }) => ({ kind, label, filename, width, height, ...(window ? { startSec: window.startSec, endSec: window.endSec } : {}), ...(layout ? { layout } : {}), ...(layout === 'fit' && fitReason ? { fitReason } : {}), ...(loudness ? { loudness } : {}) })),
          thumbnails,
          thumbnail: thumbnails.includes(kit.thumbnail) ? kit.thumbnail : (thumbnails[0] || null),
          captionsFilename,
          chapters: buildChapters(current, { leadSec: entry.songStartSec, songSec: finalSongSec(entry) }),
          buildOptions: builtOptions(project, { loudnessPreset, vertical: verticalOptions, cropPosition: crop?.position,
            mode: framedVertical ? 'framed' : rect ? 'crop' : 'auto' }),
        } } };
      });
      if (signal.aborted) return;
      job.published = true;
      // Stale-file GC shares the same backup lease; a failure after commit leaves
      // the published kit settled and surfaces outside the settlement wrapper.
      await releaseKitFiles(staleFiles, [...encodes.map(e => e.filename), ...thumbnails, captionsFilename], projectId).catch(err => {
        cleanupError = err;
      });
    }, waitForBackup('kit build', signal)).catch(err => {
      if (!signal.aborted) projectBuilds.markUnsettled(projectId);
      throw err;
    });
    signal.throwIfAborted();
    if (cleanupError) throw cleanupError;
  };

  return runner.start(projectId, async (context) => {
    try {
      await run(context);
    } catch (err) {
      if (!context.job.committing) {
        await Promise.all([...pendingFiles].map(path => unlink(path).catch(() => {})));
      } else if (!context.job.published && !err.backupPublicationUncertain) {
        // A failed mutation can have committed before record presentation failed.
        // Reconcile against saved references, including any clones of the kit.
        await releaseKitFiles([...pendingFiles].map(path => basename(path)), [], projectId).catch(() => {
          console.error(`❌ Could not reconcile publishing kit files [${tag}] after the record write failed`);
        });
      }
      throw err;
    }
    console.log(`✅ Music-video publishing kit built [${tag}]`);
    return { result: { projectId } };
  }, { jobId, reserved: true });
}

const probeFps = async (path, wanted) => (wanted ? (await probeVideoStreamInfo(path)).fps : null);

const shotFrameError = (project, scene, message) => {
  const at = (project.scenes || []).indexOf(scene);
  const name = [`Shot ${at + 1}`, scene.label || scene.sectionLabel].filter(Boolean).join(' · ');
  return kitError(422, 'NO_SHOT_MEDIA', `${name} ${message}`);
};

/**
 * Where a cover or thumbnail frame can come from: the final render (no `sceneId`),
 * or a shot's selected clip, else its still. A shot with neither is refused by name.
 * Returns `{ kind: 'final'|'clip'|'still', path, filename, durationSec, fps, source }`
 * where `source` is the provenance saved next to the frame.
 */
async function resolvePublishFrameSource(project, sceneId, { withFps = false } = {}) {
  if (!sceneId) {
    const { entry, path } = await finalRenderFile(project);
    const [durationSec, fps] = await Promise.all([Number(entry.durationSec) > 0 ? Number(entry.durationSec) : probeVideoDuration(path), probeFps(path, withFps)]);
    return { kind: 'final', path, filename: entry.filename, durationSec, fps, mirrored: false, source: { kind: 'final', renderHistoryId: project.renderHistoryId } };
  }
  const scene = (project.scenes || []).find(s => s?.sceneId === sceneId);
  if (!scene) throw kitError(404, 'NOT_FOUND', 'That shot is not in this project');
  const clip = await resolveRenderVideoFile(scene.videoHistoryId);
  if (clip) {
    const [durationSec, fps] = await Promise.all([probeVideoDuration(clip.path), probeFps(clip.path, withFps)]);
    return { kind: 'clip', path: clip.path, filename: clip.entry.filename, durationSec, fps, mirrored: clipMirrored(scene), source: { kind: 'shot', sceneId, medium: 'clip', takeId: scene.videoHistoryId } };
  }
  const stillPath = scene.referenceImageId ? safeUnder(PATHS.images, scene.referenceImageId) : null;
  if (stillPath && existsSync(stillPath)) {
    return { kind: 'still', path: stillPath, filename: scene.referenceImageId, durationSec: null, fps: null, mirrored: clipMirrored(scene), source: { kind: 'shot', sceneId, medium: 'still', imageId: scene.referenceImageId } };
  }
  throw shotFrameError(project, scene, 'has no selected clip or still to take a frame from');
}

/** What the frame picker previews for a source: the media URL, its frame rate and length (a still has neither). */
export async function describePublishFrameSource(projectId, sceneId) {
  const project = await requireProject(projectId);
  const frame = await resolvePublishFrameSource(project, sceneId, { withFps: true });
  const src = frame.kind === 'final' ? `/api/music-video/${encodeURIComponent(projectId)}/publish-kit/video?render=${encodeURIComponent(project.renderHistoryId)}`
    : `/data/${frame.kind === 'clip' ? 'videos' : 'images'}/${encodeURIComponent(frame.filename)}`;
  return { kind: frame.kind, src, durationSec: frame.durationSec, fps: frame.fps, mirrored: frame.mirrored };
}

/**
 * Capture a director-selected moment without changing the master or calling a
 * provider. `atSec` is final-video time, or clip time when `sceneId` names a shot
 * (a still ignores it). The provenance lands in `publishKit.frameSources`.
 */
export async function capturePublishKitFrame(projectId, atSec, { sceneId } = {}) {
  assertRenderCleanupIdle(projectId);
  const project = await requireProject(projectId);
  const frame = await resolvePublishFrameSource(project, sceneId);
  if (frame.kind !== 'still' && (!Number.isFinite(atSec) || atSec < 0 || atSec >= frame.durationSec)) {
    throw kitError(422, 'VALIDATION_ERROR', frame.kind === 'final' ? 'Choose a time inside the final video' : 'Choose a time inside the shot clip');
  }
  const filename = `music-video-${projectId.slice(3, 11)}-frame-${randomUUID()}.png`;
  await ensureDir(PATHS.videoThumbnails);
  const output = join(PATHS.videoThumbnails, filename);
  const rendered = frame.kind === 'final' && project.composition?.mode === 'blender'
    ? await (await import('./publishKitBlenderFrame.js')).publishKitBlenderFrame(project, atSec) : null;
  const write = async () => {
    if (rendered) return copyFile(rendered, output);
    const bin = requireFfmpeg(await findFfmpeg());
    const seek = frame.kind === 'still' ? [] : ['-ss', String(atSec)];
    const flip = frame.mirrored ? ['-vf', 'hflip'] : [];
    const result = await runFfmpegProcess({ bin, args: ['-hide_banner', '-loglevel', 'error', ...seek, '-i', frame.path, ...flip, '-frames:v', '1', '-y', output] });
    if (!result.ok || !existsSync(output)) throw kitError(500, 'FRAME_CAPTURE_FAILED', 'The video frame could not be captured');
  };
  await write().catch(async error => {
    await unlink(output).catch(() => {});
    throw error;
  });
  const source = frame.kind === 'clip' ? { ...frame.source, atSec } : frame.source;
  let committing = false;
  let published = false;
  try {
    return await withBackupAssetPublication(async () => {
      let dropped = [];
      const result = await mutateProjectRecord(projectId, current => {
        committing = true;
        const kit = projectPublishKit(current);
        const frames = [filename, ...(kit.frames || [])];
        dropped = frames.slice(12);
        const kept = frames.slice(0, 12);
        // Provenance follows the capped list so a dropped frame leaves no entry behind.
        const frameSources = Object.fromEntries(Object.entries({ ...(kit.frameSources || {}), [filename]: source }).filter(([name]) => kept.includes(name)));
        return { project: { ...current, publishKit: { ...kit, frames: kept, frameSources } } };
      }).catch(async error => {
        if (!error?.backupPublicationUncertain) {
          // A failed mutation can have committed before post-commit presentation failed;
          // reconcile against saved references instead of unconditionally unlinking `output`.
          await (committing ? releaseKitFiles([filename], [], projectId) : unlink(output)).catch(() => {});
        }
        throw error;
      });
      published = true;
      await releaseKitFiles(dropped, [], projectId);
      return result;
    }, waitForBackup('frame capture'));
  } catch (error) {
    if (!committing && !published) await unlink(output).catch(() => {});
    throw error;
  }
}

/** The files already exist, so a backup cut holding admission is a pause, never a reason to fail the build. */
const waitForBackup = (what, signal) => ({
  timeoutMs: FINISHED_OUTPUT_ADMISSION_MS,
  onWait: () => {
    signal?.throwIfAborted();
    console.log(`⏸️ Music-video publishing kit ${what} waiting for the backup to finish before saving`);
  },
});

/** Merge edited copy fields per platform (only known platforms and string/array fields). */
export async function updatePublishKitCopy(projectId, patch, deps = {}) {
  await requireProject(projectId);
  // Keep the song page, not a Suno share link: the Suno posts find the song by the id in its URL.
  // A link that can't be followed now is kept as typed; publishing follows it again.
  if (isSunoShareLink(patch?.links?.song)) {
    patch = { ...patch, links: { ...patch.links, song: await canonicalizeSunoUrl(patch.links.song, deps).catch(() => patch.links.song) } };
  }
  return mutateProjectRecord(projectId, (current) => {
    const kit = projectPublishKit(current);
    const copy = { ...(kit.copy || {}) };
    let postEdited = false;
    for (const platform of PUBLISH_PLATFORMS) {
      if (patch?.[platform] && typeof patch[platform] === 'object') {
        copy[platform] = { ...(copy[platform] || {}), ...patch[platform] };
        postEdited = true;
      }
    }
    // Only a post's own text counts as hand-edited copy a redraft must not silently replace.
    const next = { ...kit, copy };
    if (postEdited) {
      // The timestamps also detect overlapping edits, including writes in the same millisecond.
      const lastCopyChange = Math.max(Date.parse(kit.copyEditedAt) || 0, Date.parse(kit.copyDraftedAt) || 0);
      next.copyEditedAt = new Date(Math.max(Date.now(), lastCopyChange + 1)).toISOString();
    }
    if (typeof patch?.notes === 'string') next.notes = patch.notes;
    if (patch?.links && typeof patch.links === 'object') {
      const links = { ...(kit.links || {}) };
      for (const [key, url] of Object.entries(patch.links)) {
        if (url) links[key] = url; else delete links[key];
      }
      next.links = links;
    }
    if (patch?.flyer && typeof patch.flyer === 'object') next.flyer = { ...(kit.flyer || {}), ...patch.flyer };
    if (patch?.postOptions && typeof patch.postOptions === 'object') {
      const postOptions = { ...(kit.postOptions || {}) };
      for (const [target, answers] of Object.entries(patch.postOptions)) {
        const kept = Object.fromEntries(Object.entries(answers || {}).filter(([, v]) => v !== '' && v != null));
        if (Object.keys(kept).length) postOptions[target] = kept; else delete postOptions[target];
      }
      next.postOptions = postOptions;
    }
    if (patch?.draftOptions && typeof patch.draftOptions === 'object') {
      const prior = kit.draftOptions || {};
      next.draftOptions = {
        ...prior,
        ...(patch.draftOptions.include ? { include: { ...(prior.include || {}), ...patch.draftOptions.include } } : {}),
        ...(patch.draftOptions.length ? { length: patch.draftOptions.length } : {}),
      };
    }
    if (Array.isArray(patch?.skippedTargets)) {
      const unique = [...new Set(patch.skippedTargets)];
      if (unique.length) next.skippedTargets = unique; else delete next.skippedTargets;
    }
    return { project: { ...current, publishKit: next } };
  });
}

const sameTags = (a, b) => Array.isArray(b) && b.length > 0 && a.length === b.length && a.every((t, i) => t === b[i]);

/** True when a post was written or edited by hand after the last draft (or with no draft yet). */
function copyEditedSinceDraft(kit) {
  const edited = Date.parse(kit?.copyEditedAt || '');
  if (!Number.isFinite(edited)) return false;
  const drafted = Date.parse(kit?.copyDraftedAt || '');
  return !Number.isFinite(drafted) || edited > drafted;
}

/** Generation spend across the project's production runs (what the copy may claim). */
function spentUsd(project) {
  const total = (project.productionRuns || []).reduce((sum, run) => sum + (Number.isFinite(Number(run?.usage?.spentUsd)) ? Number(run.usage.spentUsd) : 0), 0);
  return total > 0 ? total : null;
}

/**
 * The one builder behind the copy draft and its preview: the platforms the
 * director posts to, their ratings of earlier posts, the final's cold open and
 * the exact prompt with its labeled additions. A notes field over its cap is
 * refused (422), never cut.
 */
async function composePublishCopyRequest(project, basis, { notes = '', links = {}, include, length }, deps = {}) {
  if (notes.length > PUBLISH_COPY_NOTES_MAX) throw kitError(422, 'VALIDATION_ERROR', `The making-of notes are ${notes.length} characters; the limit is ${PUBLISH_COPY_NOTES_MAX}. Shorten them to draft.`, { field: 'notes' });
  const { getPublishPlatforms, publishHistory } = await import('./publish/platforms.js');
  const enabled = deps.platforms || await getPublishPlatforms();
  // Only where the director posts (#9287), minus any skipped for this release; Suno's caption reuses the YouTube description.
  const skipped = new Set(basis.skippedTargets || []);
  const platforms = PUBLISH_PLATFORMS.filter((p) => !skipped.has(p) && (enabled[p]?.enabled || (p === 'youtube' && enabled.suno?.enabled && !skipped.has('suno'))));
  if (!platforms.length) throw kitError(409, 'PUBLISH_NO_PLATFORMS', 'Turn on at least one platform under "Release destinations" before drafting copy');
  const history = deps.history || await publishHistory().catch(() => ({}));
  const lessons = Object.entries(history).flatMap(([platform, h]) => (h?.notes || []).map((n) => ({ platform, ...n })));
  const options = normalizeCopyOptions({ include, length });
  // Chapters in the prompt are timed to the final the posts will sit beside.
  const finalEntry = options.include.chapters && project.renderHistoryId ? await getHistoryItem(project.renderHistoryId).catch(() => null) : null;
  const built = buildPublishCopyPrompt(project, { notes, spentUsd: spentUsd(project), links, platforms, lessons, leadSec: finalEntry?.songStartSec ?? 0, songSec: finalSongSec(finalEntry), ...options });
  return { ...built, platforms, options };
}

/** What "Draft copy" would send, read-only: the same builder as the draft, no provider call. */
export async function previewPublishKitCopy(projectId, input = {}, deps = {}) {
  const project = await requireProject(projectId);
  const { prompt, promptAdditions } = await composePublishCopyRequest(project, projectPublishKit(project), input, deps);
  return { prompt, promptAdditions };
}

/**
 * Draft the copy for every platform the director posts to, in ONE provider call they asked for.
 * `notes` (their making-of story) and what they chose to include (`include`,
 * `length`) are saved with the kit so a redraft reuses them. A draft replaces
 * the posts' text, so once a post was written or edited by hand since the last
 * draft it is refused (409 PUBLISH_COPY_EDITED) unless `replaceEdited` says the
 * director agreed to replace it. Fields the draft does not return (YouTube tags
 * with hashtags off) keep what was there.
 */
export async function draftPublishKitCopy(projectId, { providerId = null, model = null, effort, notes = '', links = {}, include, length, replaceEdited = false } = {}, deps = {}) {
  const project = await requireProject(projectId);
  const basis = projectPublishKit(project);
  const editedCopy = () => kitError(409, 'PUBLISH_COPY_EDITED', 'The posts were edited by hand since the last draft; confirm replacing them to draft again');
  if (!replaceEdited && copyEditedSinceDraft(basis)) throw editedCopy();
  const { prompt, platforms, options } = await composePublishCopyRequest(project, basis, { notes, links, include, length }, deps);
  const { resolveProviderAndModel, runPromptThroughProvider } = deps.runner || await import('../promptRunner.js');
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId, model });
  if (!provider) throw kitError(503, 'NO_PROVIDER', 'No AI provider is available to draft the copy');
  const { text } = await runPromptThroughProvider({ provider, model: selectedModel, effort, prompt, source: 'music-video-publish-copy' });
  const copy = parsePublishCopy(text, platforms, { hashtags: options.include.hashtags });
  if (!copy) throw kitError(502, 'PUBLISH_COPY_UNPARSEABLE', 'The copy draft came back without usable JSON — try again or another model');
  return mutateProjectRecord(projectId, (current) => {
    const kit = projectPublishKit(current);
    if (!replaceEdited && kit.copyEditedAt !== basis.copyEditedAt) throw editedCopy();
    const merged = { ...(kit.copy || {}) };
    for (const [platform, fields] of Object.entries(copy)) merged[platform] = { ...(merged[platform] || {}), ...fields };
    // With hashtags off the draft returns no tags: typed tags stay, but tags an
    // earlier draft wrote (still unedited) go, so none remain unasked.
    const youtube = merged.youtube;
    if (copy.youtube && !('tags' in copy.youtube) && Array.isArray(youtube?.tags) && sameTags(youtube.tags, kit.draftedTags)) {
      merged.youtube = { ...youtube, tags: [] };
    }
    // A draft without YouTube keeps the record of what the last YouTube draft wrote.
    const draftedTags = copy.youtube ? (Array.isArray(copy.youtube.tags) ? copy.youtube.tags : []) : (kit.draftedTags || []);
    const mergedLinks = { ...kit.links };
    for (const [key, value] of Object.entries(links)) {
      if (kit.links?.[key] === basis.links?.[key]) mergedLinks[key] = value;
    }
    const publishKit = {
      ...kit, copy: merged, draftedTags, draftOptions: options, links: mergedLinks,
      ...(kit.notes === basis.notes ? { notes } : {}),
      copyDraftedAt: new Date(Math.max(Date.now(), Date.parse(kit.copyEditedAt) || 0)).toISOString(),
    };
    return { project: { ...current, publishKit } };
  });
}
