/**
 * Saved storyboard recipes — the Make tab's library of named node graphs.
 *
 * db-primary (`storyboard_recipes`); collectionStore keeps it runnable in
 * tests and under the unsupported MEMORY_BACKEND=file escape hatch, the same
 * split as the boards themselves (store.js). Loading a saved recipe copies its
 * graph onto a board, so editing the board never changes the saved copy.
 */

import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createDualCollectionStore, createMemoizedDualStore } from '../../lib/dualCollectionStore.js';
import { POSTGRES_SETUP_HINT } from '../../lib/pgFileFacade.js';
import { sanitizeSavedRecipe } from '../../lib/storyboard/storyboardRecord.js';
import {
  isValidStoryboardRecipeId, newStoryboardEntityId, STORYBOARD_RECIPE_ID_PATTERN,
} from '../../lib/storyboard/storyboardVocabulary.js';

// A library, not an archive: past this the user deletes one first.
const SAVED_RECIPE_LIMIT = 100;

const { get: store } = createMemoizedDualStore(() => join(PATHS.data, 'storyboard-recipes'), (dir) => createDualCollectionStore({
  dir,
  type: 'storyboard-recipes',
  schemaVersion: 1,
  idPattern: STORYBOARD_RECIPE_ID_PATTERN,
  requirement: `Storyboard recipes require PostgreSQL — ${POSTGRES_SETUP_HINT}`,
  loadDb: () => import('./recipeDb.js'),
}));

const notFound = () => new ServerError('Saved recipe not found', { status: 404, code: 'NOT_FOUND' });

export async function listSavedRecipes() {
  return (await store().listRaw())
    .map(sanitizeSavedRecipe)
    .filter((record) => record && !record.deleted)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveRecipe({ name, recipe }) {
  if ((await listSavedRecipes()).length >= SAVED_RECIPE_LIMIT) {
    throw new ServerError(`The library keeps at most ${SAVED_RECIPE_LIMIT} recipes; delete one first.`, { status: 409, code: 'STORYBOARD_LIMIT' });
  }
  const now = new Date().toISOString();
  const record = sanitizeSavedRecipe({ id: newStoryboardEntityId('sbr'), name, recipe, createdAt: now, updatedAt: now });
  await store().saveOne(record.id, record);
  console.log(`🧩 Saved storyboard recipe ${record.id}`);
  return record;
}

export async function deleteSavedRecipe(id) {
  if (!isValidStoryboardRecipeId(id)) throw notFound();
  const facade = store();
  return facade.queueRecordWrite(id, async () => {
    const current = sanitizeSavedRecipe(await facade.loadOneRaw(id));
    if (!current || current.deleted) throw notFound();
    const now = new Date().toISOString();
    await facade.saveOneNow(id, { ...current, updatedAt: now, deleted: true, deletedAt: now });
    return { id };
  });
}
