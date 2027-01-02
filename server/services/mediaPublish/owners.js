// Resolve the owner of publishing data without giving a timeline render access to music video editing operations.
import { getProject as readMusicVideo, mutateProjectRecord as editMusicVideo } from '../musicVideo/projects/projects.js';
import { assertCurrentFilmRelease } from './filmCanonical.js';
import { requireProject as requireMusicVideo } from '../musicVideo/requireProject.js';

export const isMediaRelease = id => typeof id === 'string' && id.startsWith('mp-');
export const publishPage = id => isMediaRelease(id) ? `/media/publish/${encodeURIComponent(id)}` : `/music-video/${encodeURIComponent(id)}/publish`;

// Only publishing tools opt into this dispatcher. Ordinary project reads, edits, sync and renders stay music-video-only.
export const getProject = (id, ...args) => isMediaRelease(id)
  ? import('./releases.js').then(m => m.readRelease(id))
  : readMusicVideo(id, ...args);

export async function requireProject(id, ...args) {
  if (!isMediaRelease(id)) return requireMusicVideo(id, ...args);
  const project = await getProject(id);
  assertCurrentFilmRelease(project);
  return project;
}

export const mutateProjectRecord = (id, change, ...args) => isMediaRelease(id)
  ? import('./releases.js').then(m => m.editRelease(id, change, ...args))
  : editMusicVideo(id, change, ...args);

export async function saveFestivalPacket(id, packet) {
  if (isMediaRelease(id)) {
    const { project } = await mutateProjectRecord(id, current => ({ project: { ...current, festivalPacket: packet } }));
    return project;
  }
  const { updateProject } = await import('../musicVideo/projects/projects.js');
  return updateProject(id, { festivalPacket: packet });
}
