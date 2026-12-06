/**
 * SQL for a retired feature's lingering tables (`retiredFeatures.js`): row counts, and the drop with its audit purge.
 *
 * Table names come only from the shipped registry, never from a request, which is why they are interpolated.
 */

/** `[{ name, rows }]` for each listed table that still exists. */
export async function countRetiredTables(tables, db) {
  if (!tables.length) return [];
  const { rows } = await db.query(
    'SELECT name, to_regclass(name) IS NOT NULL AS present FROM unnest($1::text[]) AS name',
    [tables],
  );
  const counts = [];
  for (const { name } of rows.filter((row) => row.present)) {
    const { rows: [{ count }] } = await db.query(`SELECT count(*)::bigint AS count FROM ${name}`);
    counts.push({ name, rows: Number(count) });
  }
  return counts;
}

/**
 * Drop the tables and the `record_audit` snapshots of their rows, so deleted content does not
 * outlive its table. `RESTRICT` fails on any dependent object outside the list rather than
 * cascading into it. Run inside a transaction.
 */
export async function dropRetiredTables(tables, client) {
  const tablesDropped = (await countRetiredTables(tables, client)).length;
  await client.query(`DROP TABLE IF EXISTS ${tables.join(', ')} RESTRICT`);
  const { rowCount: auditRowsRemoved } = await client.query(
    'DELETE FROM record_audit WHERE table_name = ANY($1::text[])', [tables],
  );
  return { tablesDropped, auditRowsRemoved };
}
