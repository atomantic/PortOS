/**
 * What depends on a library track.
 *
 * `getTrackUsage` is read-only and answers `{ users: [{ kind, id, name }] }`.
 * By default it reads the cheap sources only, for the track page's "Used in" line:
 * Music Video picker headers (they carry `trackId`, no JSONB bodies), the songs
 * their saved cuts use, and each game's music bindings. `all` is the delete
 * question's list: the merge blockers plus saved releases. Deleting stays
 * permitted — this only lets the owner see what would lose its audio first.
 *
 * `listTrackMergeBlockers` is everything that plays "whatever this track plays
 * now", which a merge would silently change or break. Albums, DAW sessions and
 * releases are absent because a merge repoints them.
 */

import { isFileBackend } from '../../lib/pgFileFacade.js';
import { listProjectPickerPage } from '../musicVideo/projects/projects.js';
import { listCutEdits } from '../musicVideo/cuts/cutStore.js';
import { listGames } from '../games/records.js';

const ALL_ROWS = { limit: Number.MAX_SAFE_INTEGER, offset: 0 };

const named = (kind, records) => records.map(({ id, name }) => ({ kind, id, name: name || id }));

const gamesBinding = (games, trackId) => named('game', games.filter((game) => game.musicBindings.some((binding) => binding.trackId === trackId)));

export async function getTrackUsage(trackId, { all = false } = {}) {
  if (all) {
    const { listReleasesWithSong } = await import('../mediaPublish/releases.js');
    const [users, releases] = await Promise.all([listTrackMergeBlockers(trackId), listReleasesWithSong(trackId)]);
    return { users: [...users, ...named('release', releases)] };
  }
  const [{ items: projects }, cuts, games] = await Promise.all([listProjectPickerPage(ALL_ROWS), listCutEdits(), listGames()]);
  const inCut = new Set(cuts.filter(({ data }) => data.trackId === trackId).map(({ projectId }) => projectId));
  return {
    users: [
      ...named('Music Video', projects.filter((project) => project.trackId === trackId || inCut.has(project.id))),
      ...gamesBinding(games, trackId),
    ],
  };
}

// The Music Videos whose edit, or a saved cut of it, `plays`.
async function musicVideosWhere(plays) {
  const { listProjects } = await import('../musicVideo/projects/projects.js');
  const [projects, cuts] = await Promise.all([listProjects({ stored: true }), listCutEdits()]);
  // Restoring a cut plays its track again, so a cut holds the track as its project does.
  const inCut = new Set(cuts.filter(({ data }) => plays(data)).map(({ projectId }) => projectId));
  return [
    ...named('Music Video', projects.filter(plays)),
    ...named('saved cut of Music Video', projects.filter((project) => inCut.has(project.id) && !plays(project))),
  ];
}

/** The Music Videos and saved cuts made on take `renderId` itself, which deleting it would leave without a song. */
export const listTakeUsers = (trackId, renderId) => musicVideosWhere((edit) => edit.trackId === trackId && edit.trackRenderId === renderId);

async function videoProjectBlockers(trackId) {
  const { listProjects } = await import('../creativeDirector/local.js');
  const imports = (audio) => audio?.mode === 'imported' && audio.trackId === trackId;
  return (await listProjects()).filter((project) => imports(project.videoDraft?.audio)
    || imports(project.videoExecution?.choices?.audio)
    || project.videoDraft?.sources?.some((source) => source.kind === 'music' && source.id === trackId));
}

// The job records exist only in PostgreSQL.
async function codeAnimationBlockers(trackId) {
  if (isFileBackend()) return [];
  const { listCodeAnimationJobsByTrack } = await import('../codeAnimation/jobStore.js');
  return listCodeAnimationJobsByTrack(trackId);
}

/** `[{ kind, id, name }]` of the records that stop this track being merged away. */
export async function listTrackMergeBlockers(trackId) {
  const { listJobs } = await import('../mediaJobQueue/index.js');
  const [videos, games, videoProjects, animations] = await Promise.all([
    musicVideosWhere((edit) => edit.trackId === trackId || edit.soundBed?.trackId === trackId), listGames(), videoProjectBlockers(trackId), codeAnimationBlockers(trackId),
  ]);
  const generating = listJobs({ kind: 'audio' }).filter((job) => (job.status === 'queued' || job.status === 'running')
    && job.params?.musicStudio?.trackId === trackId);
  return [
    ...videos,
    ...gamesBinding(games, trackId),
    ...named('video project', videoProjects),
    ...named('Code Animation', animations),
    ...named('unfinished music generation', generating),
  ];
}
