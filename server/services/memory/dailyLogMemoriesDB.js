/** Memories that mirror a Daily Log day, and the Activity Digest in their text and their history. */
import { query } from '../../lib/db.js';
import { DIGEST_MARKERS, dailyLogTextWithoutDigest } from '../../lib/brain/activityDigestSection.js';
import { generateSummary } from './memoryConfig.js';

/** The memory copies of Daily Log days with an Activity Digest, now or in their history: `[{ date, id, content, status }]`. */
export async function listDailyLogDigestMemories() {
  const { rows } = await query(
    `SELECT split_part(l.bridge_key, ':', 2) AS date, m.id, m.content, m.status
     FROM brain_memory_links l JOIN memories m ON m.id = l.memory_id
     WHERE l.bridge_key LIKE 'journals:%' AND (strpos(m.content, $1) > 0
       OR EXISTS (SELECT 1 FROM memory_versions v WHERE v.memory_id = m.id AND strpos(v.content, $1) > 0))
     ORDER BY l.bridge_key`,
    [DIGEST_MARKERS.start]
  );
  return rows;
}

// A summary is normally the front of its own text, so it can be made again from what is left. One that a model wrote
// cannot be cut, and may tell what the digest said.
const isFrontOf = (summary, content) =>
  summary === content || (summary?.endsWith('...') && content.startsWith(summary.slice(0, -3)));

/**
 * Take the Activity Digest out of the earlier versions of one Daily Log memory, so that an erased Timeline event does
 * not stay in its history (#26184). The versions stay, with the text that the user wrote. Pass the transaction's
 * client as `db` to do it with the update that saved the last version.
 */
export async function removeDigestFromHistory(memoryId, db = { query }) {
  const { rows } = await db.query(
    'SELECT version, content, summary FROM memory_versions WHERE memory_id = $1 AND strpos(content, $2) > 0',
    [memoryId, DIGEST_MARKERS.start]
  );
  for (const { version, content, summary } of rows) {
    const text = dailyLogTextWithoutDigest(content);
    if (text === content) continue;
    await db.query(
      'UPDATE memory_versions SET content = $3, summary = $4 WHERE memory_id = $1 AND version = $2',
      [memoryId, version, text, isFrontOf(summary, content) ? generateSummary(text, summary.length) : '']
    );
  }
}
