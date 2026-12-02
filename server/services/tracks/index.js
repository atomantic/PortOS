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

import { randomUUID } from 'crypto';
import { createRecordStoreBackendSelector, POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { withMusicMutation, musicMutationClient, afterMusicCommit } from '../musicMembershipMutation.js';
import { emitRecordUpdated, emitRecordDeleted, autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { makeRender as makeRenderLogic } from './logic.js';
import { invalidateProjectCards } from '../musicVideo/projectCardCache.js';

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

// Per-track tail of in-flight take appends (see appendActiveTake).
const takeTails = new Map();

/**
 * Record a freshly rendered audio file as the track's ACTIVE take: re-read the
 * track (so the append lands on the freshest history), append the render, and
 * point the top-level audio fields at it. `patch` carries any extra fields the
 * engine updates alongside (e.g. a title). Resolves to the updated track, or
 * null when the track is gone. Shared by the offline LLM-music renderers.
 */
export function appendActiveTake(trackId, { audioFilename, engine, prompt, durationSec, codeProvenance }, patch = {}) {
  // Serialized per track: two renders finishing together would otherwise both
  // read the same history and the later write would drop the other's take.
  const run = (takeTails.get(trackId) || Promise.resolve()).catch(() => null).then(async () => {
    const current = await getTrack(trackId);
    if (!current) return null;
    const { renders } = buildRenderAppend(current, { audioFilename, prompt, engine, durationSec, codeProvenance });
    return updateTrack(trackId, { ...patch, audioFilename, engine, modelId: '', durationSec, renders });
  });
  takeTails.set(trackId, run);
  run.finally(() => { if (takeTails.get(trackId) === run) takeTails.delete(trackId); }).catch(() => {});
  return run;
}

// The shared mutation boundary prepares both stores before reserving a client.
export { selectBackend as prepareTracksBackend };

export async function listTracks(options = {}) {
  return (await selectBackend()).listTracks({ ...options, client: musicMutationClient() });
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

export async function createTrack(input) {
  return withMusicMutation(async () => {
    const track = await (await selectBackend()).createTrack(input, { client: musicMutationClient() });
    afterMusicCommit(() => {
      invalidateProjectCards();
      announceNewTrack(track.id);
    });
    return track;
  });
}

export async function updateTrack(id, patch) {
  return withMusicMutation(async () => {
    const next = await (await selectBackend()).updateTrack(id, patch, { client: musicMutationClient() });
    afterMusicCommit(() => {
      if (patch.audioFilename !== undefined) invalidateProjectCards();
      emitRecordUpdated('track', next.id);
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
