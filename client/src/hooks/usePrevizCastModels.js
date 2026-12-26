/** Resolve the attached humanoid GLB for each active Catalog character in a previz cast. */
import { useMemo } from 'react';
import { isRigMediaKey } from '../../../server/lib/voice/riggedAvatar.js';
import { activeMusicVideoSubjects } from '../../../server/lib/musicVideo/musicVideoCastSelection.js';
import { listCatalogIngredientsMedia } from '../services/apiCatalog.js';
import { useSocketResource } from './useSocketResource.js';

const EVENTS = ['catalog:assets-changed'];
const EMPTY = Object.freeze({});

function avatarMedia(media = []) {
  return media.reduce((latest, row) => (
    row.kind === 'model' && (row.role === 'humanoid-avatar' || row.library?.humanoidAvatar) && !row.deleted && isRigMediaKey(row.mediaKey)
    && (!latest || (row.createdAt || '') > (latest.createdAt || '')) ? row : latest
  ), null);
}

export default function usePrevizCastModels(concept) {
  const characters = useMemo(() => activeMusicVideoSubjects(concept)
    .filter((subject) => subject.kind === 'character' && subject.ingredientId), [concept]);
  const ids = useMemo(() => [...new Set(characters.map((subject) => subject.ingredientId))].sort(), [characters]);
  const { data } = useSocketResource(async ({ signal }) => {
    const media = await listCatalogIngredientsMedia(ids, { silent: true, signal });
    if (Object.values(media).some((rows) => rows === null)) throw new Error('Cast avatar media could not be read');
    return media;
  }, {
    enabled: ids.length > 0,
    resourceKey: ids.join(','),
    events: EVENTS,
    matchesEvent: (event) => ids.includes(event?.ingredientId),
  });
  return useMemo(() => {
    if (!data) return EMPTY;
    return Object.fromEntries(characters.flatMap(({ id, ingredientId }) => {
      const model = avatarMedia(data[ingredientId]);
      return model ? [[id, model.mediaKey]] : [];
    }));
  }, [characters, data]);
}
