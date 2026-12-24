/**
 * What depends on a library track.
 *
 * `getTrackUsage` is read-only and built from the cheap sources only: Music Video
 * picker headers (they carry `trackId`, no JSONB bodies) and each game's music
 * bindings. Deleting the track stays permitted — this only lets the owner see
 * what would lose its song first.
 *
 * `listTrackMergeBlockers` is wider: everything that plays "whatever this track
 * plays now", which a merge would silently change or break. Albums and DAW
 * sessions are absent because a merge repoints them.
 */

import { isFileBackend } from '../../lib/pgFileFacade.js';
import { listProjectPickerPage } from '../musicVideo/projects/projects.js';
import { listGames } from '../games/records.js';

const ALL_ROWS = { limit: Number.MAX_SAFE_INTEGER, offset: 0 };

const toRef = ({ id, name }) => ({ id, name: name || null });

export async function getTrackUsage(trackId) {
  const [{ items: projects }, games] = await Promise.all([listProjectPickerPage(ALL_ROWS), listGames()]);
  return {
    musicVideos: projects.filter((project) => project.trackId === trackId).map(toRef),
    games: games.filter((game) => game.musicBindings.some((binding) => binding.trackId === trackId)).map(toRef),
  };
}

async function musicVideoBlockers(trackId) {
  const { listProjects } = await import('../musicVideo/projects/projects.js');
  return (await listProjects({ stored: true }))
    .filter((project) => project.trackId === trackId || project.soundBed?.trackId === trackId);
}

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
    musicVideoBlockers(trackId), listGames(), videoProjectBlockers(trackId), codeAnimationBlockers(trackId),
  ]);
  const generating = listJobs({ kind: 'audio' }).filter((job) => (job.status === 'queued' || job.status === 'running')
    && job.params?.musicStudio?.trackId === trackId);
  const named = (kind, records) => records.map(({ id, name }) => ({ kind, id, name: name || id }));
  return [
    ...named('Music Video', videos),
    ...named('game', games.filter((game) => game.musicBindings.some((binding) => binding.trackId === trackId))),
    ...named('video project', videoProjects),
    ...named('Code Animation', animations),
    ...named('unfinished music generation', generating),
  ];
}
