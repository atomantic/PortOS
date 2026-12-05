/** Adapt shared Blender film operations to Music Video project owners. */
import { announceBlenderState as announceFilmState } from '../../film/record.js';
import { blenderScratchDir as filmScratchDir } from '../../film/workspace.js';
import { musicVideoFilmOwner } from './owner.js';

export const announceBlenderState = (id) => announceFilmState(musicVideoFilmOwner(id));
export const blenderScratchDir = (id, jobId) => filmScratchDir(musicVideoFilmOwner(id), jobId);

export async function copyBlenderFilm(sourceId, targetId) {
  const film = await import('../../film/fork.js');
  return film.copyBlenderFilm(musicVideoFilmOwner(sourceId), musicVideoFilmOwner(targetId));
}

export async function removeBlenderFilmCopy(id) {
  const film = await import('../../film/fork.js');
  return film.removeBlenderFilmCopy(musicVideoFilmOwner(id));
}

export async function resumePendingBlenderRenders(ids, maxAttempts) {
  const film = await import('../../film/queue.js');
  return film.resumePendingBlenderRenders(ids.map(musicVideoFilmOwner), maxAttempts);
}
