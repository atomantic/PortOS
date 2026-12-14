/** Shot-card helpers shared by the Shots and Editor stages, kept apart from ShotCardHost so the stages do not pull its card subtree. */
import { useEffect, useState } from 'react';
import { shotNumbers } from './ShotStepper.jsx';
import { blenderShotThumbPath } from '../../../lib/musicVideoBlender.js';
import { musicVideoBlenderMediaUrl } from '../../../services/apiMusicVideo.js';
import { coldOpenScenes } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { sceneShotName } from '../../../lib/musicVideoStages.js';
import { getStoryboard } from '../../../services/apiStoryboards.js';

/** The video's linked storyboard, read when its shots open (null when none is linked or it is gone). */
export function useLinkedStoryboard(storyboardId) {
  const [board, setBoard] = useState(null);
  useEffect(() => {
    setBoard(null);
    if (!storyboardId) return undefined;
    let active = true;
    getStoryboard(storyboardId, { silent: true }).then((next) => { if (active) setBoard(next); }).catch(() => {});
    return () => { active = false; };
  }, [storyboardId]);
  return [board, setBoard];
}

/** A Blender film's shot thumbnails by scene id (empty for any other render style): they are workspace files, not takes. */
export function blenderShotPosters(project, blender) {
  const posters = new Map();
  if (project.composition?.mode !== 'blender') return posters;
  const state = blender?.state;
  for (const shot of state?.manifest?.shots || []) {
    const sceneId = project.blender?.sceneMap?.[shot.id] || shot.sceneId;
    const path = blenderShotThumbPath(state, shot);
    if (sceneId && path) posters.set(sceneId, musicVideoBlenderMediaUrl(project.id, path));
  }
  return posters;
}

/** Each shot's name as the board and the player count it: its number in song order, or its place in the cold open. */
export function shotNamer(project) {
  const numbers = shotNumbers(project.scenes || []);
  const coldNumbers = new Map(coldOpenScenes(project).map((scene, i) => [scene.sceneId, i + 1]));
  const shotName = (scene) => sceneShotName(scene, { number: numbers.get(scene.sceneId), coldOpen: coldNumbers.get(scene.sceneId) });
  // Play order: the cold open first, then the song.
  const playOrder = (scene) => (coldNumbers.has(scene.sceneId) ? coldNumbers.get(scene.sceneId) - coldNumbers.size
    : numbers.get(scene.sceneId) ?? Infinity);
  return { numbers, shotName, playOrder };
}
