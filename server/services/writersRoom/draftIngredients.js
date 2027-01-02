/** Find the linked Catalog ingredients that a draft's text names, for a save of that text. */

import { scanProseForIngredientRefs } from '../catalog/catalogExtraction.js';

/**
 * The ids of the ingredients linked to work `workId` that `body` names, or undefined when they could not be read: the save then
 * keeps the ids it had, as a Catalog problem must never block the writer.
 */
export const draftIngredientRefs = (body, workId) => scanProseForIngredientRefs(body, { workId }).catch((err) => {
  console.error(`❌ wr: ingredient-ref scan failed: ${err.message}`);
  return undefined;
});
