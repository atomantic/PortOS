/**
 * What has been rendered for each shot of a Blender film, read from the
 * workspace: the preview and final shot videos (render.json beside each), the
 * stills, and a saved .blend. Nothing is cached or stored on the project;
 * "stale" compares a render's recorded hashes with the source, settings and
 * film options as they are when this is read.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MUSIC_VIDEO_BLENDER_SHADOW_POOL_WARNING, blenderEffectiveOptions, blenderShotFrameRange, blenderShotHandleRanges, normalizeBlenderHandles,
} from '../../lib/musicVideo/musicVideoBlender.js';
import { blenderMediaPath, blenderShotDir, readBlenderJson, readRegularFileNames } from './workspace.js';
import { BLENDER_NO_OPTIONS_HASH, blenderImportsChanged, blenderOptionsHash, blenderSettingsHash, blenderShotHash, blenderSongHashes, codeModuleClosures, hashBlenderSources } from './hashing.js';
import { getBlenderSong } from './song.js';
import { atomicWrite } from '../../lib/fileCore.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';

export const BLENDER_RENDER_QUALITIES = Object.freeze(['preview', 'final']);
const BLENDER_RENDER_READ_CONCURRENCY = 8;
const FRAME_NAME = /^frame_(m)?(\d{6,})\.(?:jpg|png)$/;
const HANDLE_FRAME_NAME = /^handle_(in|out)_(m)?(\d{6,})\.(?:jpg|png)$/;
const frameExtension = (quality) => (quality === 'preview' || quality === 'sheet' ? 'jpg' : 'png');

/** `frame_%06d` cannot name a negative frame (the sign eats a pad slot and resume misses the file). */
function blenderFrameToken(frame) {
  const index = Math.trunc(frame);
  return index < 0 ? `m${String(-index).padStart(6, '0')}` : String(index).padStart(6, '0');
}

function signedFrame(marker, digits) {
  const index = Number(digits);
  if (!Number.isInteger(index)) return null;
  return marker ? -index : index;
}

function blenderFrameNumber(name) {
  const match = FRAME_NAME.exec(name);
  return match ? signedFrame(match[1], match[2]) : null;
}

export function blenderHandleFrameParts(name) {
  const match = HANDLE_FRAME_NAME.exec(name);
  if (!match) return null;
  const frame = signedFrame(match[2], match[3]);
  return frame == null ? null : { side: match[1], frame };
}

const fileInfo = async (path) => {
  const info = await lstat(path).catch(() => null);
  return info?.isFile() ? info : null;
};
const isFile = async (path) => (await fileInfo(path)) !== null;

export const blenderRenderFile = (owner, shotId, quality) => join(blenderShotDir(owner, shotId, quality), 'render.json');
export async function writeBlenderRender(owner, shotId, quality, metadata) {
  await atomicWrite(blenderRenderFile(owner, shotId, quality), metadata);
  if (quality === 'final') owner.onFilesChanged?.();
}
export const blenderShotVideo = (owner, shotId, quality) => join(blenderShotDir(owner, shotId, quality), 'shot.mp4');
/** A small JPEG of the shot's middle frame, made when its video is encoded: it outlives the frames. */
export const blenderShotPoster = (owner, shotId, quality) => join(blenderShotDir(owner, shotId, quality), 'poster.jpg');
export const blenderFramesDir = (owner, shotId, quality) => join(blenderShotDir(owner, shotId, quality), 'frames');
/** Code layers of one shot: `layers/<index>/` beside `frames/`, PNG with alpha. */
export const blenderLayersRoot = (owner, shotId, quality) => join(blenderShotDir(owner, shotId, quality), 'layers');
/** Handle frames with code layers already painted on, so a cut reads the same picture as the shot. */
export const blenderCompositedHandlesDir = (owner, shotId, quality) => join(blenderShotDir(owner, shotId, quality), 'handles');
export const blenderCompositedHandleName = (side, frame) => `handle_${side}_${blenderFrameToken(frame)}.png`;
export const blenderCompositedHandlePattern = (side) => `handle_${side}_%06d.png`;
export const blenderLayerFramesDir = (owner, shotId, quality, index) => join(blenderLayersRoot(owner, shotId, quality), String(index));
export const blenderFrameName = (frame, quality) => `frame_${blenderFrameToken(frame)}.${frameExtension(quality)}`;
export const blenderHandleFrameName = (side, frame, quality) => `handle_${side}_${blenderFrameToken(frame)}.${frameExtension(quality)}`;
export const blenderLayerFrameName = (frame) => `frame_${blenderFrameToken(frame)}.png`;
export const blenderLayerHandleFrameName = (side, frame) => `handle_${side}_${blenderFrameToken(frame)}.png`;
export const blenderLayerFramePattern = () => 'frame_%06d.png';
/** The frame sequence as ffmpeg reads it. */
export const blenderFramePattern = (quality) => `frame_%06d.${frameExtension(quality)}`;
export const blenderHandleFramePattern = (side, quality) => `handle_${side}_%06d.${frameExtension(quality)}`;
export const blenderStillsFile = (owner, shotId) => join(blenderShotDir(owner, shotId, 'stills'), 'stills.json');
export const blenderSheetsFile = (owner, shotId) => join(blenderShotDir(owner, shotId, 'sheets'), 'sheets.json');
// A list can come from someone else's film bundle, so a name is used as a path only when it is one PortOS writes.
export const isListedStill = (still) => typeof still?.file === 'string' && /^t(?:m\d{9,}|\d{9,})\.png$/.test(still.file);
export const isListedSheet = (sheet) => typeof sheet?.file === 'string' && /^sheet--?\d+--?\d+-e\d+\.jpg$/.test(sheet.file);
export const blenderSheetName = (firstFrame, lastFrame, every) => `sheet-${firstFrame}-${lastFrame}-e${every}.jpg`;

/**
 * What the `shot.mp4` on disk (`video`, its stat) was made as, given the
 * render.json `record` beside it; null when no finished render left it there.
 * A render replaces the video before its record turns complete, so the carried
 * `lastFinished` holds only while the file still has its size. After that the
 * video is the one `record` itself describes.
 */
function blenderLastFinished(record, video) {
  if (!video || !(record?.complete === true || record?.lastFinished)) return null;
  if (record.lastFinished?.videoBytes === video.size) return record.lastFinished;
  const { width, height, fps, frameCount, startFrame, endFrame } = record;
  const finishedAt = record.finishedAt || video.mtime.toISOString();
  return { width, height, fps, frameCount, startFrame, endFrame, finishedAt, videoBytes: video.size };
}

/** The `blenderLastFinished` of the video now in a shot's `quality` folder. */
export const readBlenderLastFinished = async (owner, shotId, quality, record) => blenderLastFinished(record, await fileInfo(blenderShotVideo(owner, shotId, quality)));

/** How many of the frames `[startFrame, endFrame)` are on disk. */
export async function countBlenderFrames(owner, shotId, quality, { startFrame, endFrame }) {
  const names = await readdir(blenderFramesDir(owner, shotId, quality)).catch(() => []);
  return names.filter((name) => {
    const frame = blenderFrameNumber(name);
    return frame != null && frame >= startFrame && frame < endFrame;
  }).length;
}

/** How many in/out handle frames inside `handleRanges` are on disk. */
export async function countBlenderHandleFrames(owner, shotId, quality, handleRanges) {
  const names = await readdir(blenderFramesDir(owner, shotId, quality)).catch(() => []);
  let inFrames = 0;
  let outFrames = 0;
  for (const name of names) {
    const parsed = blenderHandleFrameParts(name);
    if (!parsed) continue;
    const { side, frame } = parsed;
    if (side === 'in' && frame >= handleRanges.in.startFrame && frame < handleRanges.in.endFrame) inFrames += 1;
    if (side === 'out' && frame >= handleRanges.out.startFrame && frame < handleRanges.out.endFrame) outFrames += 1;
  }
  return { inFrames, outFrames };
}

/** Whether the render recorded as `meta` lost shadows to a full EEVEE shadow pool. */
export const hasShadowOverflow = (meta) => Array.isArray(meta?.warnings) && meta.warnings.includes(MUSIC_VIDEO_BLENDER_SHADOW_POOL_WARNING);

/** Older records have no song hash and retain their declared contract. */
const songChanged = (recorded, songHashes) => recorded != null && !songHashes.includes(recorded);

/**
 * Why a render recorded as `meta` is out of date, in the order of
 * the render dependency comparison; empty when it is current. `source` is the
 * shot's dependency files; a shot that moved on the song is `timing` (its
 * source may have changed as well: the one hash covers both).
 */
function staleReasons(meta, range, handleRanges, { fps, shotHash, settingsHash, optionsHash, songHashes, files }) {
  const reasons = [];
  if (meta.srcHash !== shotHash) {
    const moved = meta.fps === fps && Number.isInteger(meta.startFrame) && (meta.startFrame !== range.startFrame || meta.endFrame !== range.endFrame);
    reasons.push(moved ? 'timing' : 'source');
  }
  if (blenderImportsChanged(meta.imports, files) && !reasons.includes('source')) reasons.push('source');
  const prevHandles = normalizeBlenderHandles(meta.handles);
  const metaFps = meta.fps || fps;
  if (Math.round(prevHandles.in * metaFps) !== handleRanges.in.frameCount
    || Math.round(prevHandles.out * metaFps) !== handleRanges.out.frameCount) {
    reasons.push('handles');
  }
  if (meta.settingsHash !== settingsHash) reasons.push('settings');
  if ((meta.optionsHash ?? BLENDER_NO_OPTIONS_HASH) !== optionsHash) reasons.push('options');
  if (songChanged(meta.songHash, songHashes)) reasons.push('song');
  // The frames were written, but without every shadow: never current, whatever the inputs say.
  if (hasShadowOverflow(meta)) reasons.push('shadows');
  return reasons;
}

// Only small, finished-video posters belong in lists, never lossless frame PNGs.
async function posterOf(owner, shot, quality, finished) {
  if (!finished) return null;
  const poster = blenderShotPoster(owner, shot.id, quality);
  return await isFile(poster) ? blenderMediaPath(owner, poster) : null;
}

/** The small JPEG beside a still; older stills may not have one. */
export const blenderStillThumbnail = (file) => file.replace(/\.png$/, '.thumb.jpg');

async function readQuality(owner, shot, quality, current) {
  const video = blenderShotVideo(owner, shot.id, quality);
  const [meta, videoInfo] = await Promise.all([
    readBlenderJson(blenderRenderFile(owner, shot.id, quality)),
    fileInfo(video),
  ]);
  if (!meta || typeof meta !== 'object') return null;
  const hasVideo = videoInfo !== null;
  const range = blenderShotFrameRange(shot, current.fps);
  const handleRanges = blenderShotHandleRanges(shot, current.fps);
  const complete = meta.complete === true && hasVideo;
  const reasons = staleReasons(meta, range, handleRanges, current);
  const last = complete ? null : blenderLastFinished(meta, videoInfo);
  const hasAnyHandles = handleRanges.in.frameCount > 0 || handleRanges.out.frameCount > 0;
  const [poster, handleFrames, partialFrames] = await Promise.all([
    posterOf(owner, shot, quality, complete || last),
    complete && hasAnyHandles ? countBlenderHandleFrames(owner, shot.id, quality, handleRanges) : null,
    complete ? null : countBlenderFrames(owner, shot.id, quality, range),
  ]);
  return {
    file: hasVideo ? blenderMediaPath(owner, video) : null,
    frames: Number.isInteger(meta.frameCount) ? meta.frameCount : range.frameCount,
    complete,
    stale: reasons.length > 0,
    staleReasons: reasons,
    ...(hasShadowOverflow(meta) ? { warnings: [MUSIC_VIDEO_BLENDER_SHADOW_POOL_WARNING], shadowPoolMb: Number.isInteger(meta.shadowPoolMb) ? meta.shadowPoolMb : null } : {}),
    finishedAt: meta.finishedAt || null,
    durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
    // What the shot video was encoded at: a cut conforms a video made at another size or rate.
    width: meta.width ?? null,
    height: meta.height ?? null,
    fps: meta.fps ?? null,
    ...(handleFrames ? { handleFrames } : {}),
    ...(complete ? {} : { partialFrames }),
    ...(last ? { lastFinished: {
      width: last.width, height: last.height, fps: last.fps, frames: last.frameCount,
      startFrame: last.startFrame, endFrame: last.endFrame, finishedAt: last.finishedAt,
    } } : {}),
    ...(poster ? { poster } : {}),
  };
}

async function readStills(owner, shot, { shotHash, optionsHash, songHashes, files }) {
  const dir = blenderShotDir(owner, shot.id, 'stills');
  const [listed, regularFiles] = await Promise.all([
    readBlenderJson(blenderStillsFile(owner, shot.id), []),
    readRegularFileNames(dir),
  ]);
  const stills = [];
  for (const still of Array.isArray(listed) ? listed : []) {
    if (!isListedStill(still) || !regularFiles.has(still.file)) continue;
    const absolute = join(dir, still.file);
    const thumbName = blenderStillThumbnail(still.file);
    const thumbnail = regularFiles.has(thumbName) ? join(dir, thumbName) : null;
    stills.push({
      ...(thumbnail ? { thumbnail: blenderMediaPath(owner, thumbnail) } : {}),
      file: blenderMediaPath(owner, absolute), timeSec: still.timeSec, createdAt: still.createdAt || null,
      stale: songChanged(still.songHash, songHashes) || still.srcHash !== shotHash || blenderImportsChanged(still.imports, files) || (still.optionsHash ?? BLENDER_NO_OPTIONS_HASH) !== optionsHash,
    });
  }
  // Newest first: the first still is the shot's freshest picture.
  return stills.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** The `render.json` metadata when `quality` of `shot` is complete and current, or null. */
export async function isBlenderRenderCurrent(owner, shot, quality, current) {
  const meta = await readBlenderJson(blenderRenderFile(owner, shot.id, quality));
  if (!meta || typeof meta !== 'object' || meta.complete !== true) return null;
  if (!(await isFile(blenderShotVideo(owner, shot.id, quality)))) return null;
  const range = blenderShotFrameRange(shot, current.fps);
  const handleRanges = blenderShotHandleRanges(shot, current.fps);
  return staleReasons(meta, range, handleRanges, current).length === 0 ? meta : null;
}

async function readSheets(owner, shot, { shotHash, optionsHash, songHashes, files }) {
  const dir = blenderShotDir(owner, shot.id, 'sheets');
  const [listed, regularFiles] = await Promise.all([
    readBlenderJson(blenderSheetsFile(owner, shot.id), []),
    readRegularFileNames(dir),
  ]);
  const sheets = [];
  for (const sheet of Array.isArray(listed) ? listed : []) {
    if (!isListedSheet(sheet) || !regularFiles.has(sheet.file)) continue;
    const absolute = join(dir, sheet.file);
    sheets.push({
      file: blenderMediaPath(owner, absolute),
      firstFrame: sheet.firstFrame,
      lastFrame: sheet.lastFrame,
      every: sheet.every,
      columns: sheet.columns,
      tiles: sheet.tiles,
      startSec: sheet.startSec,
      endSec: sheet.endSec,
      fromPreview: Boolean(sheet.fromPreview),
      createdAt: sheet.createdAt || null,
      stale: songChanged(sheet.songHash, songHashes)
        || sheet.srcHash !== shotHash
        || blenderImportsChanged(sheet.imports, files)
        || (sheet.optionsHash ?? BLENDER_NO_OPTIONS_HASH) !== optionsHash,
    });
  }
  // Newest batch first, in frame order within a batch.
  return sheets.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || (a.firstFrame - b.firstFrame));
}

/** The film options a render of `manifest` is built with now (`ctx.options`). */
export const blenderFilmOptions = (manifest, settings) => blenderEffectiveOptions(manifest?.options, settings.options);

/** What the renders, stills and sheets of `shots` are compared against, as the film is now. */
async function currentInputs(owner, manifest, { settings, sources, shots, skipCodeClosures, song = getBlenderSong(owner, settings) }) {
  const [{ files }, closures, current] = await Promise.all([
    sources || hashBlenderSources(owner),
    skipCodeClosures ? new Map() : codeModuleClosures(owner, shots),
    song,
  ]);
  return {
    files, closures,
    optionsHash: blenderOptionsHash(blenderFilmOptions(manifest, settings)),
    songHashes: current ? blenderSongHashes(current) : [],
  };
}

/** The newest still of each shot that has one, in shot order (`[{ shot, still }]`), judged as `readBlenderRenders` judges it. */
export async function readNewestBlenderStills(owner, manifest, { settings, skipCodeClosures = false }) {
  // A soundtrack whose file is gone must not take the pictures off a page: a still made with it is out of date.
  const song = getBlenderSong(owner, settings).catch((error) => {
    if (error?.code === 'AUDIO_MISSING') return null;
    throw error;
  });
  const { files, closures, optionsHash, songHashes } = await currentInputs(owner, manifest, { settings, shots: manifest.shots, skipCodeClosures, song });
  const newest = await mapWithConcurrency(manifest.shots, BLENDER_RENDER_READ_CONCURRENCY, async (shot) => {
    const [still] = await readStills(owner, shot, { shotHash: blenderShotHash(shot, files, { closures }), optionsHash, songHashes, files });
    return still ? { shot, still } : null;
  });
  return newest.filter(Boolean);
}

/**
 * The renders of a film's shots: `{ [shotId]: { preview?, final?, stills, sheets, blend? } }`.
 * `manifest` is the synced manifest (its stored shots carry the `deps` that
 * decide staleness); `shots` narrows to some of them. `sources` is
 * `hashBlenderSources()`'s result when the caller already has it. `finalsOnly`
 * reads just each shot's final render (the Shots step on a project read).
 */
export async function readBlenderRenders(owner, manifest, {
  settings, sources = null, shots = manifest.shots, finalsOnly = false, skipCodeClosures = false, concurrency = BLENDER_RENDER_READ_CONCURRENCY,
}) {
  const { files, closures, optionsHash, songHashes } = await currentInputs(owner, manifest, { settings, sources, shots, skipCodeClosures });
  const qualities = finalsOnly ? ['final'] : BLENDER_RENDER_QUALITIES;
  const settingsHashes = Object.fromEntries(qualities.map((quality) => [quality, blenderSettingsHash(settings, quality)]));
  const entries = await mapWithConcurrency(shots, concurrency, async (shot) => {
    const shotHash = blenderShotHash(shot, files, { closures });
    const blend = join(blenderShotDir(owner, shot.id), 'shot.blend');
    const [stills, sheets, qualityRenders, hasBlend] = await Promise.all([
      finalsOnly ? [] : readStills(owner, shot, { shotHash, optionsHash, songHashes, files }),
      finalsOnly ? [] : readSheets(owner, shot, { shotHash, optionsHash, songHashes, files }),
      Promise.all(qualities.map((quality) => readQuality(owner, shot, quality, {
        fps: settings.fps, shotHash, settingsHash: settingsHashes[quality], optionsHash, songHashes, files,
      }))),
      finalsOnly ? false : isFile(blend),
    ]);
    const entry = { stills, sheets };
    for (let i = 0; i < qualities.length; i += 1) {
      if (qualityRenders[i]) entry[qualities[i]] = qualityRenders[i];
    }
    if (hasBlend) entry.blend = blenderMediaPath(owner, blend);
    return [shot.id, entry];
  });
  return Object.fromEntries(entries);
}

/**
 * Which final shot renders a film's final video is joined from: one hash over
 * each shot's id and the time its final render finished. Any shot rendered
 * again, added or removed changes it.
 */
export function blenderFinalsSignature(shots, renders) {
  return createHash('sha256')
    .update(JSON.stringify(shots.map((shot) => [shot.id, renders[shot.id]?.final?.complete ? renders[shot.id].final.finishedAt : null])))
    .digest('hex');
}
