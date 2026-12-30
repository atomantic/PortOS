/**
 * Fit music to cut: plan where one audio track of a saved cut can lose its middle, and write the shorter score once the user agrees.
 *
 * Planning writes nothing. Applying plans again from the same request and compares the plan's id, so a changed source file, cut or
 * analysis is refused, and only this server's own ranges are ever rendered. The new WAV holds the recipe it was made from in its
 * comment tag. It never touches the project: the editor puts the file on the track as one edit, which Undo takes back.
 */
import { mkdtemp, readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ANALYSIS_VERSION, MAX_ANALYSIS_SEC, analyzeAudioFileWithPcm } from '../../lib/audioAnalysis.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { createBoundedStateMap } from '../../lib/boundedStateMap.js';
import { ServerError } from '../../lib/errorHandler.js';
import { spliceFilter } from '../../lib/ffmpeg/audioSplice.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { PATHS, ensureDir, renameGuarded, rmGuarded, sha256File } from '../../lib/fileUtils.js';
import { MUSIC_AUDIO_DEMUXERS, fittedScoreFilename } from '../../lib/musicFilename.js';
import { MUSIC_FIT_FADE, MUSIC_FIT_LATE_SEC } from '../../lib/musicFitJoin.js';
import { MUSIC_FIT_SAMPLE_RATE, planMusicFit } from '../../lib/musicFitPlan.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { canonicalSnapshotChecksum as checksum } from '../../lib/snapshotChecksum.js';
import { clamp } from '../../lib/vectorMath.js';
import { AUDIO_ASSET_KINDS } from '../../lib/video/videoTimelineConstraints.js';
import { historySourceDuration, resolveClipSpan } from '../../lib/video/videoTimelineSourceSpans.js';
import { deleteMusicTrack } from '../pipeline/musicLibrary.js';
import { loadHistory } from '../videoGen/history.js';
import { getProject } from './local.js';
import { resolveAsset, segmentDuration } from './segments.js';

// Part of every recipe: raise it when the same ranges must sound different.
const RECIPE_VERSION = 1;
// The written file must be as long as its plan to within this. Decoders round a compressed file's end differently by a few samples.
const RENDER_TOLERANCE_SEC = 0.01;
const RENDER_TIMEOUT_MS = 5 * 60_000;
const STAGE_PREFIX = '.music-fit-';
const LEFTOVER_MS = 24 * 60 * 60_000;

const refuse = (code, message, status = 422) => new ServerError(message, { status, code: `MUSIC_FIT_${code}` });
const stale = () => refuse('STALE', 'The cut or the score changed since this plan was made. Plan it again.', 409);
const cancelled = () => new ServerError('Fitting the score was cancelled.', { status: 409, code: 'REQUEST_ABORTED' });

// Changing a setting plans again from the same sound. One decoded score is some 25 MB, so only the newest is kept.
const analyses = createBoundedStateMap({ maxSize: 1, ttlMs: 10 * 60_000 });
// One render at a time. A second press of Apply shares the first one's file.
const renders = createSingleFlight({ exclusive: true });

/** What a plan depends on in the cut: how long the picture is, and every audio track as saved. */
async function readCut(projectId) {
  const project = await getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const clips = new Map((await loadHistory()).map((entry) => [entry.id, entry]));
  const durationSec = (project.segments ?? []).reduce((sum, segment) => sum + segmentDuration(segment.type === 'clip'
    ? { ...segment, ...resolveClipSpan(segment, historySourceDuration(clips.get(segment.clipId))) }
    : segment), 0);
  const tracks = project.audio?.tracks ?? [];
  return { durationSec, tracks, revision: checksum({ durationSec, tracks }) };
}

function targetOf({ durationSec, tracks }, track, { targetSec: asked }) {
  const leftSec = durationSec - track.startSec;
  if (leftSec <= 0) throw refuse('NO_ROOM', 'This audio track starts after the picture ends. Move it earlier first.');
  const targetSec = asked ?? leftSec;
  if (targetSec > leftSec + MUSIC_FIT_LATE_SEC) throw refuse('NO_ROOM', `Only ${leftSec.toFixed(2)} s of picture is left after this track starts. Choose a shorter length.`);
  // A track that now ends before the next one must not grow into it.
  const nowEndsSec = track.startSec + track.durationSec;
  const next = tracks.find((other) => other !== track && other.startSec >= nowEndsSec - MUSIC_FIT_LATE_SEC && other.startSec < track.startSec + targetSec - MUSIC_FIT_LATE_SEC);
  if (next) {
    throw refuse('CROWDED', `Another audio track starts ${(next.startSec - track.startSec).toFixed(2)} s after this one, inside the asked length. Choose a length up to there, or move that track.`);
  }
  return targetSec;
}

async function readSource(track, signal) {
  const path = resolveAsset(track.assetKind, track.assetFile, { allowedKinds: AUDIO_ASSET_KINDS });
  if (!path) throw refuse('SOURCE_MISSING', "This track's audio file is missing. Put it back or choose another score.", 404);
  requireFfmpeg(await findFfmpeg());
  const probedSec = await probeVideoDuration(path);
  if (probedSec == null) throw refuse('UNKNOWN_LENGTH', 'The length of this audio file could not be read, so it cannot be fitted.');
  // The analysis stops there, and a plan must never be made from part of a score.
  if (probedSec >= MAX_ANALYSIS_SEC - 0.1) throw refuse('TOO_LONG', `This score is longer than ${MAX_ANALYSIS_SEC / 60} minutes, the most PortOS can analyze here. Trim the file first.`);
  const sha256 = await sha256File(path, { signal });
  let heard = analyses.get(sha256);
  if (!heard) {
    heard = await analyzeAudioFileWithPcm(path, { signal, inputFormat: MUSIC_AUDIO_DEMUXERS[extname(path).toLowerCase()] });
    if (signal?.aborted) throw cancelled();
    if (!heard) throw refuse('UNREADABLE', 'FFmpeg could not decode this audio file.');
    if (await sha256File(path, { signal }) !== sha256) throw stale();
    analyses.set(sha256, heard);
  }
  const durationSec = heard.samples.length / heard.sampleRate;
  if (Math.abs(durationSec - probedSec) > 0.5) throw refuse('UNKNOWN_LENGTH', 'This audio file does not say its real length, so it cannot be fitted. Convert it to WAV first.');
  return { ...heard, path, sha256, durationSec };
}

async function prepare(projectId, input, signal) {
  const cut = await readCut(projectId);
  const track = cut.tracks[input.trackIndex];
  if (!track || track.assetKind !== input.assetKind || track.assetFile !== input.assetFile) throw stale();
  const targetSec = targetOf(cut, track, input);
  const source = await readSource(track, signal);
  const startSec = track.offsetSec ?? 0;
  const endSec = input.playedPartOnly ? Math.min(source.durationSec, startSec + track.durationSec) : source.durationSec;
  const keptByDefault = clamp((endSec - startSec) * 0.12, 1, 10);
  const roomSec = Math.max(0, targetSec / 3);
  const protect = {
    startSec: input.protectStartSec ?? Math.min(keptByDefault, roomSec),
    endSec: input.protectEndSec ?? Math.min(keptByDefault, roomSec),
  };
  const planned = planMusicFit({
    samples: source.samples, sampleRate: source.sampleRate, analysis: source.analysis,
    range: { startSec, endSec }, targetSec, protect, fadeSec: input.fadeSec ?? MUSIC_FIT_FADE.default,
  });
  if (planned.refusal) throw new ServerError(planned.refusal.message, { status: 422, code: planned.refusal.code });
  const basis = { cut: cut.revision, source: source.sha256, targetSec, protect, ...planned };
  return { cut, track, source, plan: { planId: checksum(basis), targetSec, protect, bpm: source.analysis.bpm, sourceSec: source.durationSec, ...planned } };
}

/** Where the score can be cut: `{ planId, range, targetSec, protect, bpm, sourceSec, seams }`, best seam first. A score that cannot be fitted is a 4xx with the reason. */
export async function planTimelineMusicFit(projectId, input, { signal } = {}) {
  return (await prepare(projectId, input, signal)).plan;
}

/** Render `recipe` from `sourcePath` to `outPath`. The same source and recipe always give the same sound. */
export async function renderFitRecipe(sourcePath, recipe, outPath, { signal, title } = {}) {
  const { range, join: seam } = recipe;
  // Samples are counted from the first decoded one, as the analysis does; a compressed file's timestamps start later.
  // The channels stay as they are: ffmpeg would turn a mono score down by 3 dB on its way to stereo, and the cut's mix does that once already.
  const filter = spliceFilter({ source: `[0:a:0]aresample=${MUSIC_FIT_SAMPLE_RATE},aformat=sample_fmts=fltp,asetpts=N/SR/TB`, ...range, ...seam });
  const result = await runFfmpegProcess({ bin: requireFfmpeg(await findFfmpeg()), signal, timeoutMs: RENDER_TIMEOUT_MS, args: [
    '-v', 'error', '-i', sourcePath, '-filter_complex', filter, '-map', '[out]', '-map_metadata', '-1',
    ...(title ? ['-metadata', `title=${title}`] : []), '-metadata', `comment=${JSON.stringify(recipe)}`,
    '-c:a', 'pcm_s16le', '-fflags', '+bitexact', '-y', outPath,
  ] });
  if (signal?.aborted) throw cancelled();
  if (!result.ok) {
    console.warn(`⚠️ Timeline: fitted score did not render: ${result.reason}`);
    throw refuse('RENDER_FAILED', 'FFmpeg could not write the fitted score. The original is unchanged.', 500);
  }
  const writtenSec = await probeVideoDuration(outPath);
  if (writtenSec == null || Math.abs(writtenSec - recipe.durationSec) > RENDER_TOLERANCE_SEC) {
    throw refuse('RENDER_LENGTH', 'The fitted score came out at the wrong length, so it was not kept. The original is unchanged.', 500);
  }
}

// A crash mid-render leaves its folder behind; nothing else ever does.
async function removeLeftovers() {
  for (const name of await readdir(PATHS.music)) {
    if (!name.startsWith(STAGE_PREFIX)) continue;
    const path = join(PATHS.music, name);
    if ((await stat(path).catch(() => null))?.mtimeMs < Date.now() - LEFTOVER_MS) await rmGuarded(path, { recursive: true, force: true });
  }
}

async function writeFitted({ projectId, cut, source, recipe, title, filename, signal }) {
  await ensureDir(PATHS.music);
  const path = join(PATHS.music, filename);
  // The name holds the recipe's hash and the file only ever appears whole, so an earlier one is this same score.
  if ((await stat(path).catch(() => null))?.isFile()) return;
  await removeLeftovers();
  const stage = await mkdtemp(join(PATHS.music, STAGE_PREFIX));
  try {
    const staged = join(stage, filename);
    await renderFitRecipe(source.path, recipe, staged, { signal, title });
    const [sha256, now] = await Promise.all([sha256File(source.path).catch(() => null), readCut(projectId)]);
    if (sha256 !== source.sha256 || now.revision !== cut.revision) throw stale();
    if (signal?.aborted) throw cancelled();
    await withBackupAssetPublication(() => renameGuarded(staged, path));
  } finally {
    await rmGuarded(stage, { recursive: true, force: true });
  }
  if (signal?.aborted) {
    await deleteMusicTrack(filename);
    throw cancelled();
  }
  console.log(`🎼 Timeline: fitted score written (${recipe.durationSec.toFixed(2)}s)`);
}

/** Write the score with the chosen seam into the music library: `{ filename, durationSec, recipe }`. */
export async function applyTimelineMusicFit(projectId, { planId, seamId, ...input }, { signal } = {}) {
  const { cut, track, source, plan } = await prepare(projectId, input, signal);
  const seam = plan.planId === planId ? plan.seams.find((entry) => entry.id === seamId) : null;
  if (!seam) throw stale();
  const { outSec, inSec, fadeSec, curve, durationSec } = seam;
  const recipe = {
    kind: 'music-fit', version: RECIPE_VERSION,
    source: { assetKind: track.assetKind, assetFile: track.assetFile, sha256: source.sha256, durationSec: source.durationSec },
    range: plan.range, join: { outSec, inSec, fadeSec, curve }, durationSec, sampleRate: MUSIC_FIT_SAMPLE_RATE,
    asked: { targetSec: plan.targetSec, protect: plan.protect },
    analysis: { version: ANALYSIS_VERSION, bpm: plan.bpm, confidence: seam.confidence, removedBeats: seam.removedBeats },
  };
  const filename = fittedScoreFilename(track.label, durationSec, checksum(recipe));
  const write = () => renders.run(filename, () => writeFitted({ projectId, cut, source, recipe, title: track.label, filename, signal }));
  await write().catch((error) => {
    // This press may have joined another one that was cancelled.
    if (error.code !== 'REQUEST_ABORTED' || signal?.aborted) throw error;
    return write();
  });
  return { filename, durationSec, recipe };
}
