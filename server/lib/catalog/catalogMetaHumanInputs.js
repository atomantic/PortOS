/** Select the exact Cast identity references and current surface-map candidates for a MetaHuman build. */

import { isUsableReference } from './catalogMediaLibrary.js';
import { isGeometryMapCandidate, isMapRole, mapTypeOfRole, REFERENCE_SLOTS, SURFACE_MAP_TYPES, surfaceMapRegistrationStatus, viewImages } from './catalogSurfaceMaps.js';

export function catalogMetaHumanInputs(media) {
  const rows = Array.isArray(media) ? media.filter(row => row && !row.deleted) : [];
  const references = rows.filter(row => ['portrait', 'reference'].includes(row.kind) && !isMapRole(row.role)
    && isUsableReference(row) && !row.role?.startsWith('archive:'));
  const views = viewImages(references);
  const builtFrom = Object.fromEntries(REFERENCE_SLOTS.filter(slot => views[slot]).map(slot => [slot, views[slot].mediaKey]));
  const currentViewKeys = new Set(Object.values(builtFrom));
  // A map belongs to the exact attached source image, not merely the slot it
  // once occupied. Unchecked candidates are advisory; failed/stale ones are
  // omitted rather than passed to the modeling agent as geometry evidence.
  const currentMaps = rows.filter(row => row.kind === 'reference' && isMapRole(row.role)
    && currentViewKeys.has(row.library?.derivedFrom?.mediaKey)
    && references.some(ref => ref.mediaKey === row.library.derivedFrom.mediaKey && ref.kind === row.library.derivedFrom.kind)
    && row.library?.map?.type === mapTypeOfRole(row.role));
  const maps = currentMaps.filter(isGeometryMapCandidate);
  const missingViews = ['front', 'side', 'back'].filter(slot => !views[slot]);
  const missingMaps = ['front', 'side', 'back'].flatMap(slot => views[slot]
    ? SURFACE_MAP_TYPES.filter(type => !maps.some(row => row.library.derivedFrom.mediaKey === views[slot].mediaKey
      && row.library.map.type === type && row.library.map.check?.ok === true)).map(type => ({ slot, type }))
    : []);
  return { references, maps, builtFrom, missingViews, missingMaps, uncertainMaps: maps.filter(row => surfaceMapRegistrationStatus(row) !== 'aligned').length,
    excludedMaps: rows.filter(row => isMapRole(row.role)).length - maps.length };
}
