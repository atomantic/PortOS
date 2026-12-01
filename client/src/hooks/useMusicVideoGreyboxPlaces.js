/**
 * Loads catalog-linked set layouts and capture media for music-video greybox selection, with
 * visibility refresh and stale-response disposal.
 *
 * Use when: Music Video board and Cast & Sets.
 */

import useCatalogPlaces from './useCatalogPlaces.js';

/** Load linked sets once per board, and refresh on return from editing a place. */
export default function useMusicVideoGreyboxPlaces(project) {
  const sets = (project?.concept?.subjects || []).filter((s) => s.kind === 'place' && s.ingredientId).map((s) => s.ingredientId);
  const guidePlaces = (project?.scenes || []).flatMap((scene) => (scene.takes || []).map((take) => take.greyboxMotion?.placeId));
  return useCatalogPlaces([...sets, ...guidePlaces]);
}
