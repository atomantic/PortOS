// SQL fragments for filtering and mapping catalog ingredient identities.

const ACTIVE_IDENTITY_STATES = "('committed', 'recovery_prepared')";

// The write protocols prevent overlapping active shared identities and local
// merges, so a source cannot resolve back to itself. Inactive receipts do not
// redirect reads. Keep this in step with catalog_canonical_ingredient_id.
export function survivingIngredientPredicate(alias) {
  return `NOT EXISTS (SELECT 1 FROM catalog_identity_operations o
    WHERE o.source_id = ${alias}.id AND o.state IN ${ACTIVE_IDENTITY_STATES})
  AND NOT EXISTS (SELECT 1 FROM catalog_ingredient_merges m
    WHERE m.source_id = ${alias}.id AND m.restored_at IS NULL)`;
}

// Resolve shared identity first, then the local merge of that result, in the
// same order as catalog_canonical_ingredient_id. The write protocols allow at
// most one active receipt of each kind per source.
export function canonicalIngredientMapping(ingredientIdSql) {
  return {
    joins: `LEFT JOIN catalog_identity_operations identity_op
      ON identity_op.source_id = ${ingredientIdSql} AND identity_op.state IN ${ACTIVE_IDENTITY_STATES}
    LEFT JOIN catalog_ingredient_merges identity_merge
      ON identity_merge.source_id = COALESCE(identity_op.survivor_id, ${ingredientIdSql})
      AND identity_merge.restored_at IS NULL`,
    id: `COALESCE(identity_merge.survivor_id, identity_op.survivor_id, ${ingredientIdSql})`,
  };
}
