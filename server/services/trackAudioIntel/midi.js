/**
 * Transcribe a track's take to MIDI with MuScriptor (audioMidiTranscription.js)
 * and keep the result on that take's audio intelligence row as
 * `midiTranscription: { filename, model, beatGrid, bpm, createdAt }`. The
 * `.mid` lands in the shared music library, so it federates with the audio.
 */
import { join, parse } from 'node:path';
import { unlink } from 'node:fs/promises';
import { PATHS } from '../../lib/fileUtils.js';
import { getActiveMidiTranscriptionJobId, startMidiTranscription } from '../audioMidiTranscription.js';
import { getTrackIntel, resolveTrackAudio, setTrackMidiTranscription } from './index.js';

const MAX_BEATS = 8192;
const ownerKey = (trackId) => `track:${trackId}`;

const times = (raw) => {
  if (!Array.isArray(raw)) return [];
  // A grid row may be a bare time or a [time, …] tuple.
  const values = raw.map((item) => (Array.isArray(item) ? item[0] : item))
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return [...new Set(values)].sort((a, b) => a - b).slice(0, MAX_BEATS);
};

/**
 * The sidecar's raw beat grid as `{ beats?, downbeats?, bpm? }` in seconds,
 * or null when it carries none of them. Accepts a list of times (or `[time, …]`
 * rows) or an object with `beats` / `downbeats` lists and a `bpm`.
 */
export function normalizeBeatGrid(raw) {
  const source = Array.isArray(raw) ? { beats: raw } : raw && typeof raw === 'object' ? raw : null;
  if (!source) return null;
  const beats = times(source.beats);
  const downbeats = times(source.downbeats);
  const bpm = typeof source.bpm === 'number' && source.bpm >= 30 && source.bpm <= 300 ? source.bpm : null;
  const grid = { ...(beats.length && { beats }), ...(downbeats.length && { downbeats }), ...(bpm && { bpm }) };
  return Object.keys(grid).length ? grid : null;
}

/** A tempo from a normalized grid: its own bpm, else the median beat interval; null when unknown. */
export function beatGridBpm(grid) {
  if (grid?.bpm) return Math.round(grid.bpm * 10) / 10;
  const gaps = (grid?.beats ?? []).slice(1).map((t, i) => t - grid.beats[i]).filter((gap) => gap > 0).sort((a, b) => a - b);
  if (gaps.length < 3) return null;
  const bpm = 60 / gaps[Math.floor(gaps.length / 2)];
  return bpm >= 30 && bpm <= 300 ? Math.round(bpm * 10) / 10 : null;
}

/**
 * Start transcribing the track's active take (or `renderId`). Resolves
 * `{ jobId, model }`; the job's `complete` frame carries the saved
 * `midiTranscription`. One job per track at a time.
 */
export async function startTrackMidiTranscription(trackId, { model, renderId } = {}) {
  const audio = await resolveTrackAudio(trackId, renderId);
  return startMidiTranscription({
    audioPath: audio.path,
    outputName: `${parse(audio.audioFilename).name}-midi`,
    model,
    ownerKey: ownerKey(trackId),
    destDir: PATHS.music,
    onComplete: async ({ filename, model: usedModel, beatGrid }) => {
      const grid = normalizeBeatGrid(beatGrid);
      const midiTranscription = { filename, model: usedModel, beatGrid: grid, bpm: beatGridBpm(grid), createdAt: new Date().toISOString() };
      // A .mid nothing points at is litter in the shared library.
      await setTrackMidiTranscription(audio, midiTranscription).catch(async (error) => {
        await unlink(join(PATHS.music, filename)).catch(() => {});
        throw error;
      });
      return { midiTranscription };
    },
  });
}

/** The take's saved transcription (or null) and the running job for the track, if any. */
export async function getTrackMidi(trackId, renderId) {
  const intel = await getTrackIntel(trackId, renderId);
  return { midiTranscription: intel?.midiTranscription ?? null, jobId: getActiveMidiTranscriptionJobId(ownerKey(trackId)) };
}
