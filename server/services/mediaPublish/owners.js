// Resolve the owner of publishing data without giving a timeline render access to music video editing operations.
import { getProject as readMusicVideo, mutateProjectRecord as editMusicVideo } from '../musicVideo/projects/projects.js';
import { requireProject as requireMusicVideo } from '../musicVideo/requireProject.js';

export const isMediaRelease = id => typeof id === 'string' && id.startsWith('mp-');
export const publishPage = id => isMediaRelease(id) ? `/media/publish/${encodeURIComponent(id)}` : `/music-video/${encodeURIComponent(id)}/publish`;

// Only publishing tools opt into this dispatcher. Ordinary project reads, edits, sync and renders stay music-video-only.
export const getProject = (id, ...args) => isMediaRelease(id)
  ? import('./releases.js').then(m => m.readRelease(id))
  : readMusicVideo(id, ...args);

export const requireProject = (id, ...args) => isMediaRelease(id) ? getProject(id) : requireMusicVideo(id, ...args);

export const mutateProjectRecord = (id, change, ...args) => isMediaRelease(id)
  ? import('./releases.js').then(m => m.editRelease(id, change))
  : editMusicVideo(id, change, ...args);

export async function saveFestivalPacket(id, packet) {
  if (isMediaRelease(id)) {
    const { project } = await mutateProjectRecord(id, current => ({ project: { ...current, festivalPacket: packet } }));
    return project;
  }
  const { updateProject } = await import('../musicVideo/projects/projects.js');
  return updateProject(id, { festivalPacket: packet });
}
