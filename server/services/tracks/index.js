/**
 * Music tracks — storage backend dispatcher.
 *
 * Tracks are `db-primary` (PostgreSQL `tracks` table). This thin dispatcher
 * mirrors `services/albums/index.js`: select the backend lazily on first call.
 *   - PostgreSQL (db.js) for normal installs.
 *   - File (file.js) only via MEMORY_BACKEND=file or NODE_ENV=test.
 *
 * The recordEvents emits feed the per-record peer-sync pipeline, so tracks
 * federate when peers enable the Tracks sync category.
 */

import { randomUUID } from 'node:crypto';
import { createRecordStoreBackendSelector, POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { withMusicMutation, musicMutationClient, afterMusicCommit } from '../musicMembershipMutation.js';
import { emitRecordUpdated, emitRecordInvalidated, emitRecordDeleted, autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { makeRender as makeRenderLogic } from './logic.js';
import { invalidateProjectCards } from '../musicVideo/projects/projectCardCache.js';

export {
  TITLE_MAX,
  ALBUM_ID_MAX,
  ARTIST_ID_MAX,
  ARTIST_NAME_MAX,
  CONCEPT_MAX,
  LYRICS_MAX,
  PROMPT_MAX,
  ENGINE_MAX,
  MODEL_ID_MAX,
  AUDIO_FILENAME_MAX,
  DURATION_MIN_SEC,
  DURATION_MAX_SEC,
  RENDER_ID_MAX,
  RENDERS_MAX,
  RENDER_SOURCES,
  TRACK_ID_RE,
  trackAudioFilename,
  makeRender,
  selectRenderPatch,
  deleteRenderPatch,
  annotateRenderPatch,
} from './logic.js';

// Shared dispatcher (#2909). ensureSchema() runs inside the selector so the
// backend is self-sufficient regardless of boot ordering.
const { selectBackend } = createRecordStoreBackendSelector({
  label: 'Tracks',
  loadFileBackend: () => import('./file.js'),
  loadDbBackend: () => import('./db.js'),
  requireDbMessage: `Tracks require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
});

/**
 * Mint a new render (unique id + timestamp) and return the appended history +
 * the render itself. Centralizes the id/now generation + append so every
 * render-creation path (generate, upload, attach) stays identical — callers
 * layer their own active-pointer fields onto the returned `renders` patch.
 */
export function buildRenderAppend(track, renderInput) {
  const render = makeRenderLogic(renderInput, { id: `render-${randomUUID()}`, now: new Date().toISOString() });
  return { render, renders: [...(track?.renders || []), render] };
}

/**
 * Read and change take history, the active take or the lyrics under the music
 * mutation lock. A null change skips the write and returns the current track.
 */
export function mutateTrackRenders(trackId, change) {
  return withMusicMutation(async () => {
    const current = await getTrack(trackId);
    if (!current) return null;
    const mutation = change(current);
    if (!mutation) return current;
    const { renders, patch } = mutation;
    return updateTrack(trackId, renders === undefined ? patch : { ...patch, renders });
  });
}

/** Record a freshly rendered file as the active take, with any engine-specific fields. */
export function appendActiveTake(trackId, { audioFilename, engine, prompt, durationSec, codeProvenance }, patch = {}) {
  return mutateTrackRenders(trackId, (current) => {
    const { renders } = buildRenderAppend(current, { audioFilename, prompt, engine, durationSec, codeProvenance });
    return { renders, patch: { ...patch, audioFilename, engine, modelId: '', durationSec } };
  });
}

// The shared mutation boundary prepares both stores before reserving a client.
export { selectBackend as prepareTracksBackend };

export async function listTracks(options = {}) {
  return (await selectBackend()).listTracks({ ...options, client: musicMutationClient() });
}

/** Picker-sized rows (identity, duration, selected audio and compact timestamp/take details) for `?view=summary`. */
export async function listTrackSummaries() {
  return (await selectBackend()).listTrackSummaries();
}

/** Search-only rows (summary fields plus bounded lyrics); lyrics stay out of the picker summary. */
export async function listTrackSearchRows() {
  return (await selectBackend()).listTrackSearchRows();
}

/** DAW project-browser rows (summary fields, renderCount, and newest code language; no renders or source). */
export async function listDawTrackSummaries() {
  return (await selectBackend()).listDawTrackSummaries();
}

/** Code-song picker rows (7 scalar fields for each live track's newest code take; no source). */
export async function listCodeSongRows(options = {}) {
  return (await selectBackend()).listCodeSongRows(options);
}

/** Shared music-library naming rows (track + render audioFilename, title, durationSec only). */
export async function listTrackLibraryNames() {
  return (await selectBackend()).listTrackLibraryNames();
}

/** Rated-take rows (14 fields per rated render on live tracks, newest first). */
export async function listRatedTakeRows(options = {}) {
  return (await selectBackend()).listRatedTakeRows(options);
}

export async function listTrackIds(options = {}) {
  return (await selectBackend()).listTrackIds(options);
}

export async function getTrack(id, options = {}) {
  return (await selectBackend()).getTrack(id, { ...options, client: musicMutationClient() });
}

function announceNewTrack(id) {
  emitRecordUpdated('track', id);
  autoSubscribeRecordToAllPeers('track', id).catch(() => {});
}

export async function createTrack(input, { localOnly = false } = {}) {
  return withMusicMutation(async () => {
    const track = await (await selectBackend()).createTrack(input, { client: musicMutationClient() });
    afterMusicCommit(() => {
      invalidateProjectCards();
      if (localOnly) emitRecordInvalidated('track', track.id);
      else announceNewTrack(track.id);
    });
    return track;
  });
}

export async function updateTrack(id, patch, { localOnly = false } = {}) {
  return withMusicMutation(async () => {
    const next = await (await selectBackend()).updateTrack(id, patch, { client: musicMutationClient() });
    afterMusicCommit(() => {
      if (patch.audioFilename !== undefined) invalidateProjectCards();
      if (localOnly) emitRecordInvalidated('track', next.id);
      else emitRecordUpdated('track', next.id);
    });
    return next;
  });
}

export async function deleteTrack(id) {
  return withMusicMutation(async () => {
    const result = await (await selectBackend()).deleteTrack(id, { client: musicMutationClient() });
    afterMusicCommit(() => {
      invalidateProjectCards();
      emitRecordDeleted('track', result.id);
    });
    return result;
  });
}

/** Merge an incoming batch of track records from a peer (LWW, tombstone-aware). */
export async function mergeTracksFromSync(remoteTracks, options = {}) {
  return withMusicMutation(async () => {
    const result = await (await selectBackend()).mergeTracksFromSync(remoteTracks, { ...options, client: musicMutationClient() });
    if (result.applied) afterMusicCommit(() => invalidateProjectCards());
    return result;
  });
}

/** Hard-remove track tombstones older than the cutoff (called by tombstone GC). */
export async function pruneTombstonedTracks(olderThanMs) {
  return (await selectBackend()).pruneTombstonedTracks(olderThanMs);
}
