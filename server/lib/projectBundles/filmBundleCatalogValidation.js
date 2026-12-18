/** Bounded Catalog subset carried by a Film bundle. */
import { z } from '../schema/index.js';
import { catalogIngredientCreateSchema } from '../catalog/catalogValidation.js';

const media = z.strictObject({ kind: z.string().min(1).max(32), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const item = catalogIngredientCreateSchema.pick({ type: true, name: true, payload: true, tags: true }).extend({
  id: z.string().min(1).max(120).regex(/^cat-[A-Za-z0-9_-]+$/),
  roles: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
  media: z.array(media).max(200),
}).refine(value => value.payload !== undefined && value.tags !== undefined, 'Catalog payload and tags are required');
export const filmBundleCatalogSchema = z.strictObject({
  workId: z.string().min(1).max(120),
  items: z.array(item).max(500),
});
