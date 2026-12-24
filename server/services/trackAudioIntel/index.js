/**
 * Cache local audio measurements by track, filename and file content hash.
 *
 * Storage: `db-primary` derived artifacts in track_audio_intel, file-backed for dev/test.
 * Records stay local and regenerate from the library audio on each install.
 */
import { lstat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { PATHS, sha256File } from '../../lib/fileUtils.js';
import { safeUnder } from '../../lib/pathContainment.js';
import { isSafeMusicFilename } from '../../lib/musicFilename.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createRecordStoreBackendSelector } from '../../lib/pgFileFacade.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { LIBRARY_SAMPLE_FORMATS } from '../../lib/songSynth/songSynthSample.js';
import { ANALYSIS_VERSION, analyzeAudioFileWithPcm, buildManualAnalysisFromCached, decodeAudioToPcm } from '../../lib/audioAnalysis.js';
import { measureMix } from '../../lib/mixCheck.js';
import { applyEditedSections } from '../../lib/musicVideo/musicVideoSections.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';
import { getTrack } from '../tracks/index.js';
import { pitchClues } from './referenceBrief.js';

const { selectBackend } = createRecordStoreBackendSelector({
  label: 'Track audio intelligence', loadFileBackend: () => import('./file.js'), loadDbBackend: () => import('./db.js'),
});
const refreshes = createSingleFlight();
const queue = createRecordWriteQueue();
const missing = () => new ServerError('Track audio could not be found in the music library.', { status: 404, code: 'TRACK_AUDIO_MISSING' });

async function audioStat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function resolveAudio(trackId, renderId) {
  const track = await getTrack(trackId);
  if (!track) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  const filename = renderId ? track.renders?.find(r => r.id === renderId)?.audioFilename : track.audioFilename;
  if (!isSafeMusicFilename(filename)) throw missing();
  const path = safeUnder(PATHS.music, filename);
  if (!path || !(await audioStat(path))?.isFile()) throw missing();
  return { trackId, audioFilename: filename, path };
}

async function load({ trackId, audioFilename, path }) {
  const backend = await selectBackend();
  const [audioSha256, row] = await Promise.all([sha256File(path), backend.read(trackId, audioFilename)]);
  return { backend, audioSha256, cached: row?.audioSha256 === audioSha256 ? row : null };
}

/** The library audio behind a track's active take (or `renderId`), or a 404. */
export const resolveTrackAudio = resolveAudio;

const MIX_CHECK_RATE = 48000;
// One decode at a time: a long take is tens of megabytes of float PCM.
const mixChecks = createSingleFlight({ exclusive: true });

/**
 * Meter a take like a mastering engineer: loudness, true peak, spectral
 * balance, stereo and low-end mono, and (with the session `bpm`) the loudness
 * of every eight bars. Measured fresh each time; nothing is cached.
 */
export async function checkTrackMix(trackId, renderId, { bpm, beats } = {}) {
  const audio = await resolveAudio(trackId, renderId);
  const inputFormat = LIBRARY_SAMPLE_FORMATS[extname(audio.audioFilename).slice(1).toLowerCase()];
  if (!inputFormat) throw missing();
  return mixChecks(`${audio.path}:${bpm ?? ''}:${beats ?? ''}`, async () => {
    const decoded = await decodeAudioToPcm(audio.path, { channels: 2, sampleRate: MIX_CHECK_RATE, maxDurationSec: 600, inputFormat });
    if (!decoded?.samples?.length) throw new ServerError('Could not decode track audio with FFmpeg.', { status: 422, code: 'TRACK_DECODE_FAILED' });
    const frames = decoded.samples.length >> 1;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) { left[i] = decoded.samples[i * 2]; right[i] = decoded.samples[i * 2 + 1]; }
    return { trackId, renderId: renderId ?? null, audioFilename: audio.audioFilename, ...measureMix(left, right, MIX_CHECK_RATE, { bpm, beats }) };
  });
}

export async function getTrackIntel(trackId, renderId) {
  return (await load(await resolveAudio(trackId, renderId))).cached;
}

/** Reuse only measurements for the exact master already resolved by Music Video. */
export async function cachedMasterAnalysis(trackId, path) {
  const filename = basename(path);
  if (!isSafeMusicFilename(filename) || safeUnder(PATHS.music, filename) !== path) return null;
  const stats = await audioStat(path);
  if (!stats) return null;
  if (!stats.isFile()) throw missing();
  const { cached } = await load({ trackId, audioFilename: filename, path });
  return cached ? { ...cached.audioAnalysis, waveformPeaks: cached.waveformPeaks } : null;
}

async function measure(audio, state) {
  const { trackId, audioFilename, path } = audio;
  const { audioSha256, cached } = state;
  const inputFormat = LIBRARY_SAMPLE_FORMATS[extname(audioFilename).slice(1).toLowerCase()];
  if (!inputFormat) throw missing();
  const result = await analyzeAudioFileWithPcm(path, { inputFormat, maxDurationSec: 600 });
  if (!result) throw new ServerError('Could not decode track audio with FFmpeg.', { status: 422, code: 'TRACK_DECODE_FAILED' });
  if (await sha256File(path) !== audioSha256) {
    throw new ServerError('Track audio changed during analysis. Analyze the new file.', { status: 409, code: 'TRACK_AUDIO_CHANGED' });
  }
  const { waveformPeaks, ...audioAnalysis } = result.analysis;
  return {
    stems: null, midiTranscription: null, lyricCues: null, ...cached,
    trackId, audioFilename, audioSha256, audioAnalysis, waveformPeaks,
    pitchClues: pitchClues(result.samples, result.sampleRate),
    audible: result.samples.some(value => Math.abs(value) > 0.001),
  };
}

async function changeTrackIntel(trackId, { renderId, edit, refresh, fields, data, audio: resolved } = {}) {
  const audio = resolved ?? await resolveAudio(trackId, renderId);
  const key = JSON.stringify([trackId, audio.audioFilename]);
  const change = () => queue(key, async () => {
    const state = await load(audio);
    const current = state.cached;
    const fresh = current?.audioAnalysis?.version === ANALYSIS_VERSION && !refresh;
    if (fresh && !edit && !fields && !data) return current;
    const record = fresh ? current : await measure(audio, state);
    const edited = edit ? { ...record, audioAnalysis: edit(record.audioAnalysis) } : record;
    const saved = await state.backend.save({ ...edited, ...fields, ...(data ? data(record) : {}) });
    emitRecordInvalidated('track', trackId);
    return saved;
  });
  return refresh ? refreshes.run(key, change) : change();
}

export const analyzeTrack = (trackId, { renderId, refresh } = {}) => changeTrackIntel(trackId, { renderId, refresh });
export const setManualTempo = (trackId, renderId, tempo) => changeTrackIntel(trackId, {
  renderId, edit: analysis => buildManualAnalysisFromCached(analysis, tempo),
});
export const setSections = (trackId, renderId, sections) => changeTrackIntel(trackId, {
  renderId, edit: analysis => ({ ...analysis, sections: applyEditedSections(sections, analysis.sections, analysis.durationSec) }),
});

/** Merge fields into the intel row of a take: `data(record)` returns them. Shares the analysis write queue so no field is lost to a concurrent write. */
export const saveTrackIntelData = (trackId, renderId, data) => changeTrackIntel(trackId, { renderId, data });

/**
 * Record the MIDI transcription of an already-resolved take. Measures the
 * take first when it has no analysis yet, so every cached row keeps one.
 */
export const setTrackMidiTranscription = (audio, midiTranscription) => changeTrackIntel(audio.trackId, {
  audio, fields: { midiTranscription },
});

/** Give another track the cached analysis, cues and transcription of these files. */
export const copyTrackIntel = async (fromTrackId, toTrackId, audioFilenames) => (await selectBackend()).copy(fromTrackId, toTrackId, audioFilenames);
