/** Add or remove one tag on many ingredients in a single transaction. */

import { withTransaction } from '../../lib/db.js';
import { canonicalTagKey } from '../../lib/catalog/catalogTypes.js';
import { BIBLE_LIMITS } from '../../lib/bibleLimits.js';
import { getCatalogIdentityAccessForIds } from './identityAccess.js';
import { recordIngredientRevision } from './ingredients.js';
import { rowToIngredient } from './shared.js';
import { normalizeTags } from './tags.js';

/**
 * `action` is `add` or `remove`. Each changed item gets one revision. Read-only
 * shared identities are skipped, and `add` skips an item that already holds the
 * maximum number of tags, because a later edit of that item would be refused.
 */
export async function tagIngredients({ ids, tag, action }) {
  const requested = [...new Set(ids)];
  return withTransaction(async (client) => {
    // One lock order, so two overlapping calls cannot deadlock.
    const { rows } = await client.query(`SELECT * FROM catalog_ingredients
      WHERE id IN (SELECT catalog_resolve_ingredient_id(r) FROM unnest($1::text[]) r) AND deleted = false
      ORDER BY id FOR UPDATE`, [requested]);
    const access = await getCatalogIdentityAccessForIds(rows.map((row) => row.id), { client });
    const writable = rows.filter((row) => access.get(row.id)?.writable !== false);
    const key = canonicalTagKey(tag);
    const [label] = action === 'add' && writable.length ? await normalizeTags([tag], { client }) : [tag];
    const updated = [];
    let unchanged = 0;
    let full = 0;
    for (const row of writable) {
      const tags = row.tags || [];
      const has = tags.some((item) => canonicalTagKey(item) === key);
      if (has === (action === 'add')) { unchanged += 1; continue; }
      if (action === 'add' && tags.length >= BIBLE_LIMITS.TAGS_PER_ENTRY_MAX) { full += 1; continue; }
      const next = action === 'add' ? [...tags, label] : tags.filter((item) => canonicalTagKey(item) !== key);
      const { rows: [saved] } = await client.query('UPDATE catalog_ingredients SET tags = $2 WHERE id = $1 RETURNING *', [row.id, next]);
      const ingredient = rowToIngredient(saved);
      await recordIngredientRevision(ingredient, { source: 'user', client });
      updated.push({ id: ingredient.id, tags: ingredient.tags });
    }
    return {
      updated,
      unchanged,
      skipped: { readOnly: rows.length - writable.length, full, missing: Math.max(0, requested.length - rows.length) },
    };
  });
}
