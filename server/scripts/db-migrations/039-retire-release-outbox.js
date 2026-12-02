import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/paths.js';

export async function up(client, cosDir = PATHS.cos) {
  const { rows: [outbox] } = await client.query("SELECT to_regclass('cos_release_synchronizations') IS NOT NULL AS present");
  if (outbox.present) {
    // Keep the count and drop on the same snapshot of the retired writer's rows.
    await client.query('LOCK TABLE cos_release_synchronizations IN ACCESS EXCLUSIVE MODE');
    const { rows: [{ count }] } = await client.query(`SELECT count(*) FROM cos_release_synchronizations
      WHERE record->'synchronization'->>'status' IS DISTINCT FROM 'verified'`);
    console.log(`🗄️ Retiring release outbox with ${count} unverified entries`);
    await client.query('DROP TABLE IF EXISTS cos_release_synchronizations RESTRICT');
  }
  await rm(join(cosDir, 'release-synchronization.json'), { force: true });
}
