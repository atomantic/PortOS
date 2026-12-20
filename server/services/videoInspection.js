/**
 * Shared local video inspection: bounded contact-sheet + keyframe sampling,
 * scene-cut detection, and offline audio analysis.
 *
 * Extracted from `codeAnimation/referenceVideo.js` so Code Animation reference
 * previews and `POST /api/devtools/video-download/downloads/:id/analysis` share
 * one ffmpeg/DSP inspection core. All derived media live under
 * `PATHS.videoThumbnails` (regenerable local media derivatives served through
 * the authenticated `/data/video-thumbnails/*` mount).
 */
import { createHash } from 'crypto';
import { access, readFile, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { ServerError } from '../lib/errorHandler.js';
import { atomicWrite, ensureDir } from '../lib/fileCore.js';
import {
  FFMPEG_FRAME_TIMEOUT_MS,
  FFMPEG_SCAN_TIMEOUT_MS,
  findFfmpeg,
  probeVideoAudioPresence,
  probeVideoDuration,
  probeVideoStreamInfo,
  runFfmpegProcess,
} from '../lib/ffmpeg.js';
import { PATHS } from '../lib/paths.js';
import { detectVideoSceneCuts, SCENE_CUT_THRESHOLD } from '../lib/video/videoSceneCuts.js';
import { encodeReferenceContactSheet } from './htmlComposition/encode.js';
import { analyzeAudioFile } from './musicVideo/audioAnalysis.js';
import { inspectVideoAudioPreviews } from './videoInspection/audioPreviews.js';

const DOWNLOAD_KEYFRAME_FRACTIONS = Object.freeze([0.15, 0.5, 0.85]);
const DEFAULT_MAX_TILES = 48;
const DEFAULT_MIN_EVERY_SEC = 0.5;
const ANALYSIS_CACHE_VERSION = 1;

const round3 = (n) => Number(n.toFixed(3));
const round2 = (n) => Number(n.toFixed(2));

export const videoThumbnailUrl = (name) => `/data/video-thumbnails/${encodeURIComponent(name)}`;

export const computeVideoFileKey = (videoPath, fileStat) =>
  createHash('sha256').update(`${videoPath}\0${fileStat.size}\0${fileStat.mtimeMs}`).digest('hex').slice(0, 16);

export async function extractVideoKeyframe(ffmpeg, videoPath, atSec, outputPath, { timeoutMs = FFMPEG_FRAME_TIMEOUT_MS, inputOptions = [] } = {}) {
  const result = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, atSec).toFixed(2), ...inputOptions, '-i', videoPath, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3', '-y', outputPath],
    timeoutMs,
  });
  if (!result.ok) throw new Error(`Video keyframe extraction failed: ${result.reason}`);
}

const filesExist = async (paths) => {
  for (const p of paths) {
    const ok = await access(p).then(() => true, () => false);
    if (!ok) return false;
  }
  return true;
};

/**
 * Shared visual inspection for a local video file: contact sheet, bounded
 * keyframes, and hard-cut detection, cached under `PATHS.videoThumbnails`.
 *
 * Callers supply `cachePrefix` and `keyframeFractions` so Code Animation keeps
 * its exact `refvideo-<key>-*` cache filenames and 0.3/0.7 keyframes while
 * downloaded-video analysis writes `download-analysis-<key>-*`.
 */
export async function inspectVideoVisuals(videoPath, {
  cachePrefix = 'refvideo',
  keyframeFractions = [0.3, 0.7],
  maxTiles = DEFAULT_MAX_TILES,
  minEverySec = DEFAULT_MIN_EVERY_SEC,
  ffmpeg: providedFfmpeg = null,
  unreadableStatus = 400,
  unreadableCode = 'REFERENCE_UNREADABLE',
  unreadableMessage = 'Could not read the video file',
  requireDimensions = false,
  detectCuts = detectVideoSceneCuts,
  encodeSheet = encodeReferenceContactSheet,
  extractFrame = extractVideoKeyframe,
  inputOptions = [],
} = {}) {
  const ffmpeg = providedFfmpeg || await findFfmpeg();
  if (!ffmpeg) throw new ServerError('ffmpeg is required to inspect a video', { status: 503, code: 'FFMPEG_UNAVAILABLE' });

  const info = await stat(videoPath);
  const key = computeVideoFileKey(videoPath, info);
  const sheetName = `${cachePrefix}-${key}-sheet.png`;
  const keyframeNames = keyframeFractions.map((_, index) => `${cachePrefix}-${key}-k${index + 1}.jpg`);
  const metaName = `${cachePrefix}-${key}.json`;
  const at = (name) => join(PATHS.videoThumbnails, name);

  await ensureDir(PATHS.videoThumbnails);
  const cached = await readFile(at(metaName), 'utf8').then(JSON.parse).catch(() => null);
  const cachedReady = cached && await filesExist([at(sheetName), ...keyframeNames.map(at)]);

  if (cachedReady) {
    return {
      key,
      meta: cached,
      sheetName,
      keyframeNames,
      at,
    };
  }

  const [durationSec, streamInfo] = await Promise.all([
    probeVideoDuration(videoPath, { inputOptions }),
    probeVideoStreamInfo(videoPath, { inputOptions }),
  ]);
  if (!durationSec) {
    throw new ServerError(unreadableMessage, { status: unreadableStatus, code: unreadableCode });
  }
  if (requireDimensions && (!(streamInfo?.width > 0) || !(streamInfo?.height > 0))) {
    throw new ServerError(unreadableMessage, { status: unreadableStatus, code: unreadableCode });
  }

  let sheetResult;
  const keyframeTimestampsSec = keyframeFractions.map((fraction) => round2(durationSec * fraction));
  try {
    sheetResult = await encodeSheet(videoPath, at(sheetName), {
      everySec: Math.max(minEverySec, durationSec / maxTiles),
      timeoutMs: FFMPEG_SCAN_TIMEOUT_MS,
      bin: ffmpeg,
      durationSec,
      inputOptions,
    });
    for (let i = 0; i < keyframeFractions.length; i++) {
      await extractFrame(ffmpeg, videoPath, durationSec * keyframeFractions[i], at(keyframeNames[i]), { inputOptions });
    }
  } catch {
    // Every failure here, including the typed encoder errors, maps to the
    // caller's own unreadable message: the reference-video callers own that copy.
    throw new ServerError(unreadableMessage, { status: unreadableStatus, code: unreadableCode });
  }
  const { columns, rows, times } = sheetResult;
  const cuts = await detectCuts(videoPath, { bin: ffmpeg, inputOptions });
  const sheetEverySec = times.length > 1 ? round3(times[1] - times[0]) : round3(durationSec);
  const meta = {
    durationSec: round3(durationSec),
    width: streamInfo?.width ?? null,
    height: streamInfo?.height ?? null,
    frameRate: streamInfo?.fps ? round3(streamInfo.fps) : null,
    cuts,
    sheetEverySec,
    sheetColumns: columns,
    sheetRows: rows,
    sheetTimesSec: times.map(round2),
    keyframeTimestampsSec,
  };
  // An unmeasured rhythm is not cached, so the next request measures again.
  if (cuts !== null) await writeFile(at(metaName), JSON.stringify(meta));
  return {
    key,
    meta,
    sheetName,
    keyframeNames,
    at,
  };
}

/**
 * Distinct cut-detection states:
 * - `detected`: pass completed and found one or more hard cuts
 * - `none`: pass completed with zero cuts
 * - `failed`: ffmpeg pass failed or timed out
 */
export function classifySceneCuts(cuts, { threshold = SCENE_CUT_THRESHOLD } = {}) {
  if (cuts === null || cuts === undefined) {
    return { status: 'failed', threshold, count: null, timestampsSec: null };
  }
  if (!Array.isArray(cuts) || cuts.length === 0) {
    return { status: 'none', threshold, count: 0, timestampsSec: [] };
  }
  return { status: 'detected', threshold, count: cuts.length, timestampsSec: cuts };
}

const meanOf = (values) => {
  if (!Array.isArray(values) || values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return round3(sum / values.length);
};

const peakOf = (values) => {
  if (!Array.isArray(values) || values.length === 0) return null;
  let peak = 0;
  for (const v of values) if (v > peak) peak = v;
  return round3(peak);
};

/**
 * Distinct audio-inspection states:
 * - `silent`: no audio stream, or decoded audio carries no measurable energy
 * - `reliable_grid`: audio analyzed with a trustworthy tempo/beat grid
 * - `unreliable_grid`: audio present with duration/energy, but no reliable tempo grid
 * - `failed`: audio stream could not be probed or decoded
 */
export function summarizeAudioEvidence(analysis, { hasAudioStream }) {
  const empty = {
    hasAudioStream,
    durationSec: null,
    truncatedAtSec: null,
    bpm: null,
    tempoSource: null,
    tempoConfidence: null,
    gridDecision: null,
    gridReason: null,
    beatContrast: null,
    beatSpread: null,
    phaseCancellation: false,
    beats: [],
    downbeats: [],
    sections: [],
    energy: null,
  };

  if (hasAudioStream === false) {
    return { status: 'silent', ...empty };
  }

  if (!analysis) {
    return {
      status: 'failed',
      ...empty,
      gridReason: hasAudioStream === null
        ? 'Could not probe or decode audio stream'
        : 'Audio decode failed or timed out',
    };
  }

  const waveform = Array.isArray(analysis.waveform) ? analysis.waveform : [];
  const envelopes = analysis.features?.envelopes ?? null;
  const rms = Array.isArray(envelopes?.rms) ? envelopes.rms : [];
  const hasSignal = waveform.some((v) => v > 0) || rms.some((v) => v > 0);
  const beats = Array.isArray(analysis.beats) ? analysis.beats : [];
  const downbeats = Array.isArray(analysis.downbeats) ? analysis.downbeats : [];
  const sections = Array.isArray(analysis.sections) ? analysis.sections : [];

  if (!hasSignal && beats.length === 0 && analysis.bpm == null) {
    return {
      status: 'silent',
      ...empty,
      hasAudioStream: true,
      durationSec: analysis.durationSec ?? null,
      truncatedAtSec: analysis.features?.truncatedAtSec ?? null,
      sections,
      energy: { mean: 0, peak: 0, waveformBins: waveform.length },
    };
  }

  const reliableGrid = analysis.gridDecision === 'use' && analysis.bpm != null;
  const energySource = rms.length > 0 ? rms : waveform;
  const energy = {
    mean: meanOf(energySource),
    peak: peakOf(energySource),
    waveformBins: waveform.length,
    ...(envelopes ? {
      bands: {
        low: meanOf(envelopes.low),
        mid: meanOf(envelopes.mid),
        high: meanOf(envelopes.high),
      },
    } : {}),
  };

  return {
    status: reliableGrid ? 'reliable_grid' : 'unreliable_grid',
    hasAudioStream: true,
    durationSec: analysis.durationSec ?? null,
    truncatedAtSec: analysis.features?.truncatedAtSec ?? null,
    bpm: analysis.bpm ?? null,
    tempoSource: analysis.tempoSource ?? null,
    tempoConfidence: analysis.tempoConfidence ?? null,
    gridDecision: analysis.gridDecision ?? null,
    gridReason: analysis.gridReason ?? null,
    beatContrast: analysis.beatContrast ?? null,
    beatSpread: analysis.beatSpread ?? null,
    phaseCancellation: Boolean(analysis.phaseCancellation),
    beats,
    downbeats,
    sections,
    energy,
  };
}

/**
 * Inspect a downloaded video locally without invoking any model, altering the
 * source file, or exposing absolute filesystem paths.
 */
export async function inspectDownloadedVideo(videoPath, {
  ffmpeg: providedFfmpeg = null,
  detectCuts = detectVideoSceneCuts,
  encodeSheet = encodeReferenceContactSheet,
  extractFrame = extractVideoKeyframe,
  probeAudioPresence = probeVideoAudioPresence,
  analyzeAudio = analyzeAudioFile,
  extractAudioPreview,
  inputFormat,
} = {}) {
  const ffmpeg = providedFfmpeg || await findFfmpeg();
  if (!ffmpeg) {
    throw new ServerError('ffmpeg is required to analyze this video', { status: 503, code: 'FFMPEG_UNAVAILABLE' });
  }

  const info = await stat(videoPath);
  const key = computeVideoFileKey(videoPath, info);
  const cachePrefix = inputFormat ? 'reference-analysis-v2' : 'download-analysis';
  const inputOptions = inputFormat ? ['-protocol_whitelist', 'file', '-f', inputFormat, ...(inputFormat === 'mov' ? ['-enable_drefs', '0'] : [])] : undefined;
  const audioCachePath = join(PATHS.videoThumbnails, `${cachePrefix}-${key}-audio.json`);

  const visuals = await inspectVideoVisuals(videoPath, {
    cachePrefix,
    inputOptions,
    keyframeFractions: DOWNLOAD_KEYFRAME_FRACTIONS,
    ffmpeg,
    unreadableStatus: 422,
    unreadableCode: 'VIDEO_UNREADABLE',
    unreadableMessage: 'The video is unreadable or has no readable video stream',
    requireDimensions: true,
    detectCuts,
    encodeSheet,
    extractFrame,
  });

  const { meta, sheetName, keyframeNames, at } = visuals;
  if (!(meta.durationSec > 0) || !(meta.width > 0) || !(meta.height > 0)) {
    throw new ServerError('The video is unreadable or missing video stream dimensions', {
      status: 422,
      code: 'VIDEO_UNREADABLE',
    });
  }

  let audio = await readFile(audioCachePath, 'utf8').then(JSON.parse).catch(() => null);
  const needsAudioAnalysis = audio?.version !== ANALYSIS_CACHE_VERSION || !audio.evidence;
  if (needsAudioAnalysis) {
    const hasAudioStream = await probeAudioPresence(videoPath, { inputOptions });
    const rawAudio = hasAudioStream === false ? null : await analyzeAudio(videoPath, inputFormat ? { inputFormat, alignToInputTimeline: true } : undefined);
    const evidence = summarizeAudioEvidence(rawAudio, { hasAudioStream });
    audio = { version: ANALYSIS_CACHE_VERSION, evidence };
  }
  const audioPreviews = await inspectVideoAudioPreviews(videoPath, {
    ffmpeg, key, at, url: videoThumbnailUrl, durationSec: meta.durationSec,
    audioStatus: audio.evidence.status, cachedRanges: audio.previewRanges, extract: extractAudioPreview, inputOptions, cachePrefix,
  });
  // Retry a failed preview independently of the existing tempo/energy evidence.
  const previewRanges = audioPreviews.status === 'ready' || audioPreviews.status === 'unavailable'
    ? audioPreviews.clips.map(({ startSec, endSec }) => ({ startSec, endSec }))
    : undefined;
  const previewsChanged = previewRanges && JSON.stringify(previewRanges) !== JSON.stringify(audio.previewRanges);
  if (audio.evidence.status !== 'failed' && (needsAudioAnalysis || previewsChanged)) {
    await atomicWrite(audioCachePath, { ...audio, previewRanges }).catch(() => {});
  }

  const sheetUrl = videoThumbnailUrl(sheetName);
  const sheetTimesSec = Array.isArray(meta.sheetTimesSec) ? meta.sheetTimesSec : [];
  const keyframeTimestampsSec = Array.isArray(meta.keyframeTimestampsSec)
    ? meta.keyframeTimestampsSec
    : DOWNLOAD_KEYFRAME_FRACTIONS.map((f) => round2(meta.durationSec * f));

  const contactSheet = {
    url: sheetUrl,
    contentType: 'image/png',
    columns: meta.sheetColumns ?? null,
    rows: meta.sheetRows ?? null,
    intervalSec: meta.sheetEverySec,
    timestampsSec: sheetTimesSec,
  };

  const stills = [
    {
      kind: 'contact-sheet',
      url: sheetUrl,
      contentType: 'image/png',
      timestampsSec: sheetTimesSec,
    },
    ...keyframeNames.map((name, index) => ({
      kind: 'keyframe',
      index: index + 1,
      timestampSec: keyframeTimestampsSec[index],
      url: videoThumbnailUrl(name),
      contentType: 'image/jpeg',
    })),
  ];

  return {
    media: {
      width: meta.width,
      height: meta.height,
      frameRate: meta.frameRate,
      durationSec: meta.durationSec,
    },
    contactSheet,
    stills,
    cuts: classifySceneCuts(meta.cuts),
    audio: audio.evidence,
    audioPreviews,
  };
}
