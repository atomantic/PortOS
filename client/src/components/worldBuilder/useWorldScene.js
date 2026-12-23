import { useSocketResource } from '../../hooks/useSocketResource';
import { WORLD_PROJECT_EVENTS } from '../../lib/worldBuilder.js';
import { getWorldScene } from '../../services/apiWorldBuilder.js';

/**
 * The world's scene, read again on every change of the project: a run that assembles, animates or
 * directs it rewrites world.json. `updateData` shows an action's answer over a read still in flight.
 */
export function useWorldScene(project) {
  const filmId = project.scene?.filmId || null;
  return useSocketResource(({ signal }) => getWorldScene(project.id, { silent: true, signal }), {
    resourceKey: `${project.id}/${filmId}`,
    events: WORLD_PROJECT_EVENTS,
    matchesEvent: (payload) => payload?.id === project.id,
    enabled: Boolean(filmId),
  });
}
