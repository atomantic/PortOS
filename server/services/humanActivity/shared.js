// Internals shared by the humanActivity ingest and query modules. Not part of
// the public surface; consumers import from ../humanActivity.js.
import { afterTransactionCommitOnce, ensureSchema } from '../../lib/db.js';
import { emitToOperators } from '../socketIo.js';
import { invalidateUnansweredThreadsCache } from '../tribe/outreachCache.js';

let schemaReady = false;
export async function ensureReady() {
  if (schemaReady) return;
  await ensureSchema();
  schemaReady = true;
}

export function rowToEvent(row) {
  return {
    id: row.id,
    source: row.source,
    accountId: row.account_id,
    kind: row.kind,
    happenedAt: row.happened_at instanceof Date ? row.happened_at.toISOString() : row.happened_at,
    durationS: row.duration_s,
    title: row.title,
    summary: row.summary,
    url: row.url,
    participants: row.participants || [],
    metadata: row.metadata || {},
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

// The unanswered-thread detection is cached, so drop it with every timeline
// change or the Care Queue's re-read would be served the pre-change verdict.
// Inside a caller's transaction, wait for COMMIT so a re-read sees the change.
export function notifyTimelineChanged(client) {
  const notify = () => {
    invalidateUnansweredThreadsCache();
    emitToOperators('timeline:changed', {});
  };
  if (client) afterTransactionCommitOnce(client, 'timeline:changed', notify);
  else notify();
}
