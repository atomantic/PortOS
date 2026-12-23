import { useSocketResource } from '../../hooks/useSocketResource';
import { WORLD_PROJECT_EVENTS } from '../../lib/worldBuilder.js';
import { getWorldScene } from '../../services/apiWorldBuilder.js';

/**
 * The world's scene, read again on every change of the project: a run that assembles, animates or
 * directs it rewrites world.json. `updateData` shows an action's answer over a read still in flight.
 * `filmId` is null while the world has no scene film: none was made, or it was deleted (`filmDeleted`).
 */
export function useWorldScene(project) {
  const filmId = project.scene?.filmId || null;
  const resource = useSocketResource(({ signal }) => getWorldScene(project.id, { silent: true, signal }), {
    resourceKey: `${project.id}/${filmId}`,
    events: WORLD_PROJECT_EVENTS,
    matchesEvent: (payload) => payload?.id === project.id,
    enabled: Boolean(filmId),
  });
  const filmDeleted = resource.error?.code === 'WORLD_SCENE_FILM_MISSING';
  return { ...resource, filmDeleted, filmId: filmDeleted ? null : filmId };
}
