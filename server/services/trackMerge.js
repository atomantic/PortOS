/**
 * Merge one library track into another: two records of one idea become one track
 * with every take on it.
 *
 * The order keeps both tracks usable if a step fails, and every step can run
 * again: takes and albums first, then DAW sessions, the links from ideas, the
 * Ideas feed and song sheets, and release songs, and only then is the emptied track deleted. Deleting a track never deletes its audio files.
 */

import { repointSessionTrack } from '../lib/daw/dawRepoint.js';
import { ServerError } from '../lib/errorHandler.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { isFileBackend } from '../lib/pgFileFacade.js';
import { RENDERS_MAX } from '../lib/trackLimits.js';
import * as albums from './albums/index.js';
import { getSongListRows, updateWith } from './brain/brainStorage.js';
import { repointThreads } from './brain/threadLinks.js';
import * as tracks from './tracks/index.js';
import { mergeTakes, takesOf } from './tracks/mergeTakes.js';
import { listTrackMergeBlockers } from './tracks/usage.js';
import { deleteTrackWithAlbum } from './trackAlbumMembership.js';
import { copyTrackIntel } from './trackAudioIntel/index.js';
import { patchDawSession, prepareDawSessionsBackend } from './dawSessions/index.js';
import { withMusicMutation } from './musicMembershipMutation.js';

const refuse = (message, code, context) => new ServerError(message, { status: 409, code, context });

async function requireBoth(fromId, intoId) {
  const [from, into] = await Promise.all([tracks.getTrack(fromId), tracks.getTrack(intoId)]);
  if (!from || !into) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  return { from, into };
}

// Albums listing the source, and the one album the merged track will be in.
async function albumMoves(from, into) {
  const all = await albums.listAlbums();
  const holds = (track) => all.filter((album) => album.trackIds.includes(track.id) || album.id === track.albumId);
  const source = holds(from);
  const kept = holds(into);
  const other = kept.find((album) => !source.some(({ id }) => id === album.id));
  if (source.length && other) {
    throw refuse(`"${from.title}" is in the album "${source[0].title}" and "${into.title}" is in "${other.title}". A track has one album: remove one of them from its album first.`, 'TRACK_MERGE_ALBUMS');
  }
  return source;
}

// What the kept track gains. Throws before anything is written when it cannot take it.
function planTakes(from, into) {
  const kept = takesOf(into);
  const sameIdea = from.title.trim().toLowerCase() === into.title.trim().toLowerCase();
  const plan = mergeTakes(kept, takesOf(from), { movingTitle: sameIdea ? '' : from.title });
  // Past the cap the oldest takes would be dropped on save.
  if (plan.renders.length > RENDERS_MAX) {
    throw refuse(`Merging would give "${into.title}" ${plan.renders.length} takes; a track holds ${RENDERS_MAX}. Delete some first.`, 'TRACK_TAKES_FULL');
  }
  return plan;
}

// Written only where the kept track has nothing of its own.
const AUTHORED = ['artistId', 'artist', 'concept', 'lyrics', 'prompt', 'chiptuneScore', 'chiptunePrompt', 'waveSketch', 'waveSketchPrompt'];

function keptPatch(from, into, renders) {
  const patch = Object.fromEntries(AUTHORED.filter((key) => !into[key] && from[key]).map((key) => [key, from[key]]));
  // A kept track with nothing to play takes over the source's playing take.
  if (!into.audioFilename && from.audioFilename) {
    const { audioFilename, engine, modelId, durationSec } = from;
    Object.assign(patch, { audioFilename, engine, modelId, durationSec });
  }
  return { ...patch, renders };
}

// Takes and albums, atomically on PostgreSQL.
const moveTakes = (fromId, intoId) => withMusicMutation(async () => {
  const { from, into } = await requireBoth(fromId, intoId);
  const source = await albumMoves(from, into);
  const { renders, renderIds } = planTakes(from, into);
  for (const album of source) {
    const listed = album.trackIds.includes(fromId) ? album.trackIds : [...album.trackIds, intoId];
    await albums.updateAlbum(album.id, { trackIds: [...new Set(listed.map((id) => (id === fromId ? intoId : id)))] });
  }
  if (from.albumId) await tracks.updateTrack(fromId, { albumId: '' });
  const track = await tracks.updateTrack(intoId, {
    ...keptPatch(from, into, renders),
    ...(!into.albumId && source[0] ? { albumId: source[0].id } : {}),
  });
  return { track, renderIds };
});

async function repointDawSessions(fromId, intoId, renderIds) {
  const store = await prepareDawSessionsBackend();
  for (const session of await store.list()) {
    if (!repointSessionTrack(session, fromId, intoId, renderIds)) continue;
    await patchDawSession(session.id, (current) => repointSessionTrack(current, fromId, intoId, renderIds) ?? {});
  }
}

// An idea developed into the track, a tune in the Ideas feed, and a song sheet linked to it, follow it to the kept one.
async function repointLinks(fromId, into) {
  // The Ideas feed has no file backend.
  if (!isFileBackend()) {
    const { repointSketchTrack } = await import('./creativeSketches/store.js');
    await repointSketchTrack(fromId, into.id);
  }
  await repointThreads({ kind: 'track', id: fromId }, { kind: 'track', id: into.id, label: into.title });
  const names = (link, id) => link?.type === 'track' && link.id === id;
  for (const song of await getSongListRows()) {
    if (!song.links?.some?.((link) => names(link, fromId))) continue;
    await updateWith('songs', song.id, ({ links }) => ({
      links: links.some((link) => names(link, into.id)) ? links.filter((link) => !names(link, fromId))
        : links.map((link) => (names(link, fromId) ? { ...link, id: into.id, label: into.title } : link)),
    }));
  }
}

async function merge(fromId, intoId) {
  const { from, into } = await requireBoth(fromId, intoId);
  const blockers = await listTrackMergeBlockers(fromId);
  if (blockers.length) {
    const names = blockers.map(({ kind, name }) => `${kind} "${name}"`).join(', ');
    throw refuse(`"${from.title}" is used by ${names}. Merging would change the audio there, so remove the track from it first, or merge "${into.title}" into "${from.title}" instead.`, 'TRACK_IN_USE', { blockers });
  }
  await albumMoves(from, into);
  planTakes(from, into);

  // Analysis, lyric cues and transcriptions are stored per track and file.
  await copyTrackIntel(fromId, intoId, takesOf(from).map((take) => take.audioFilename));
  const { renderIds } = await moveTakes(fromId, intoId);
  await repointDawSessions(fromId, intoId, renderIds);
  await repointLinks(fromId, into);
  const { repointReleaseSong } = await import('./mediaPublish/releases.js');
  await repointReleaseSong(fromId, into);
  // Moving again picks up a take added since, in the same transaction as the delete.
  const moved = await withMusicMutation(async () => {
    const result = await moveTakes(fromId, intoId);
    await deleteTrackWithAlbum(fromId);
    return result;
  });
  console.log(`🎵 Merged track ${fromId} into ${intoId} (${moved.track.renders.length} takes)`);
  return { track: moved.track, renderIds: { ...renderIds, ...moved.renderIds }, mergedTrackId: fromId };
}

// One merge at a time: A into B racing B into A would delete both.
const queueMerge = createFileWriteQueue();

export function mergeTracks(fromId, intoId) {
  if (fromId === intoId) {
    throw new ServerError('A track cannot be merged into itself', { status: 400, code: 'TRACK_MERGE_SELF' });
  }
  return queueMerge(() => merge(fromId, intoId));
}
