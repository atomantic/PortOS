/** Memories that mirror a Daily Log day and hold an Activity Digest. */
import { query } from '../../lib/db.js';
import { DIGEST_MARKERS } from '../../lib/brain/activityDigestSection.js';

/** The memory copies of Daily Log days whose text holds an Activity Digest: `[{ date, id, content, status }]`. */
export async function listDailyLogDigestMemories() {
  const { rows } = await query(
    `SELECT split_part(l.bridge_key, ':', 2) AS date, m.id, m.content, m.status
     FROM brain_memory_links l JOIN memories m ON m.id = l.memory_id
     WHERE l.bridge_key LIKE 'journals:%' AND strpos(m.content, $1) > 0
     ORDER BY l.bridge_key`,
    [DIGEST_MARKERS.start]
  );
  return rows;
}
