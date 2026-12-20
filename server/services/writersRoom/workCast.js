/**
 * Writers Room — the one cast a Film work composes prompts from.
 *
 * A work's cast lives in two stores: the per-work Writers Room bible (characters.json / places.json)
 * and the Catalog ingredients linked in the Film Cast tab (`catalog_ingredient_refs`, refKind 'work').
 * Takes & Prompt, the Stills batch and the Clips batch all read it here, so the three compose the
 * same prompt and attach the same reference sheets.
 */

import { isEmptyScalar, isPlainObject } from '../../lib/objects.js';
import { normalizeBibleName } from '../../lib/story/storyBible.js';
import { normalizeSlugline } from '../../lib/scenePrompt.js';
import * as catalogDB from '../catalog/catalogDB.js';
import { listCharacters } from './characters.js';
import { listPlaces } from './places.js';

const isEmpty = (value) => isEmptyScalar(value) || (isPlainObject(value) && Object.keys(value).length === 0);

const characterKey = (entry) => normalizeBibleName(entry?.name);
const placeKey = (entry) => normalizeSlugline(entry?.slugline || entry?.name);

/** A linked Catalog record as the flat bible-shaped entry the prompt composer reads. */
const flatten = (ingredient) => ({ ...ingredient.payload, id: ingredient.id, name: ingredient.name, type: ingredient.type });

/** The bible entry, with the Catalog record filling every field the bible leaves empty. */
const fill = (entry, linked) => {
  const merged = { ...entry };
  for (const [field, value] of Object.entries(linked)) {
    if (field === 'id' || field === 'type') continue;
    if (isEmpty(merged[field]) && !isEmpty(value)) merged[field] = value;
  }
  return merged;
};

/** Bible entries first (they win), then each Catalog record the bible does not already name. */
function mergeKind(bible, linked, keyOf) {
  const out = bible.map((entry) => ({ ...entry }));
  const indexByKey = new Map();
  out.forEach((entry, index) => { const key = keyOf(entry); if (key && !indexByKey.has(key)) indexByKey.set(key, index); });
  for (const item of linked) {
    const key = keyOf(item);
    const index = key ? indexByKey.get(key) : undefined;
    if (index === undefined) {
      if (key) indexByKey.set(key, out.length);
      out.push(item);
    } else out[index] = fill(out[index], item);
  }
  return out;
}

/** Pure merge of the bible and the work's linked Catalog rows (`[{ ingredient }]`) into `{ characters, places }`. */
export function mergeWorkCast({ characters = [], places = [], linked = [] }) {
  const ingredients = linked.map((row) => row?.ingredient).filter(Boolean);
  return {
    characters: mergeKind(characters, ingredients.filter((item) => item.type === 'character').map(flatten), characterKey),
    places: mergeKind(places, ingredients.filter((item) => item.type === 'place').map(flatten), placeKey),
  };
}

/** `{ characters, places }` for a work: its Writers Room bible plus the Catalog cast linked to it. */
export async function loadWorkCast(workId) {
  const [characters, places, linked] = await Promise.all([
    listCharacters(workId), listPlaces(workId), catalogDB.listIngredientsForRef('work', workId),
  ]);
  return mergeWorkCast({ characters, places, linked });
}
