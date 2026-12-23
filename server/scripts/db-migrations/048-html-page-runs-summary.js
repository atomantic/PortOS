import { toPgJson } from '../../lib/pgJson.js';
import { summarizeRun } from '../../services/htmlPages/summarizeRun.js';

export async function up(client) {
  // Backfill `summary` for existing non-deleted runs in bounded batches so
  // historical runs stop reading/detoasting the full `data` JSONB column.
  let after = null;
  while (true) {
    const { rows } = await client.query(
      `SELECT id, data FROM html_page_runs
       WHERE summary IS NULL AND deleted = FALSE AND ($1::text IS NULL OR id > $1)
       ORDER BY id LIMIT 100 FOR UPDATE`,
      [after],
    );
    if (!rows.length) break;
    for (const { id, data } of rows) {
      if (!data) continue;
      await client.query(
        'UPDATE html_page_runs SET summary = $2::jsonb WHERE id = $1',
        [id, toPgJson(summarizeRun(data))],
      );
    }
    after = rows.at(-1).id;
  }
}
