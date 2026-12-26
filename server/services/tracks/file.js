/** Track catalog records in the dev/test file backend. */
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { createLwwRecordFileBackend } from '../../lib/lwwRecordStore.js';
import { readMusicFile, writeMusicFile } from '../musicMembershipMutation.js';
import { listCodeSongs, newestCodeTake } from './codeSongs.js';
import {
  applyTrackPatch,
  buildTrackRecord,
  dawTrackSummary,
  mergeTrackRecord,
  sanitizeTrack,
  summarizeTrack,
  trackLibraryNameRow,
  trackSearchRow,
} from './logic.js';
import { listRatedTakes } from './ratedTakes.js';

export const {
  list: listTracks,
  listIds: listTrackIds,
  get: getTrack,
  create: createTrack,
  update: updateTrack,
  remove: deleteTrack,
  mergeFromSync: mergeTracksFromSync,
  pruneTombstoned: pruneTombstonedTracks,
} = createLwwRecordFileBackend({
  kind: 'track',
  clearOnLocalWrite: ['bundledByPeerId'],
  filePath: join(PATHS.data, 'tracks.json'),
  idPrefix: 'track-',
  labelColumn: 'title',
  orderBy: 'createdAt',
  emoji: '🎵',
  build: buildTrackRecord,
  applyPatch: applyTrackPatch,
  merge: mergeTrackRecord,
  sanitize: sanitizeTrack,
  readAll: (load) => readMusicFile('tracks', load),
  writeAll: (records, save) => writeMusicFile('tracks', records, save),
});

export async function listTrackSummaries(options = {}) {
  return (await listTracks(options)).map(summarizeTrack).filter(Boolean);
}

export async function listTrackSearchRows() {
  return (await listTracks()).map(trackSearchRow).filter(Boolean);
}

export async function listDawTrackSummaries() {
  return (await listTracks()).map((track) => dawTrackSummary({
    ...track,
    renderCount: Array.isArray(track.renders) ? track.renders.length : 0,
    codeLanguage: newestCodeTake(track)?.codeProvenance?.language || '',
  })).filter(Boolean);
}

export async function listCodeSongRows(options = {}) {
  return listCodeSongs(await listTracks(), options);
}

export async function listTrackLibraryNames() {
  return (await listTracks()).map(trackLibraryNameRow).filter(Boolean);
}

export async function listRatedTakeRows(options = {}) {
  return listRatedTakes(await listTracks(), options);
}
