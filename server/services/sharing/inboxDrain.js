/**
 * Drain a bucket's inbox after it switches inbox -> auto-merge.
 *
 * The importer marks an inbox-mode manifest processed once it is queued, so
 * auto-merge never revisits it; without this drain those rows would be
 * stranded. Rows are promoted in arrival order. A row that refuses (still
 * syncing, owner not imported yet, transient merge failure) stays queued for
 * a manual Import or Dismiss. `promoteInboxItem` emits `inbox-updated` itself
 * for every row it removes.
 */
import { listInbox, promoteInboxItem } from './importerInbox.js';

export async function drainInbox(bucketId) {
  const items = await listInbox(bucketId);
  let applied = 0;
  let retained = 0;
  for (const item of items) {
    try {
      await promoteInboxItem(bucketId, item.manifestId);
      applied += 1;
    } catch (err) {
      retained += 1;
      const expected = typeof err?.code === 'string' && err.code.startsWith('SHARING_');
      const log = expected ? console.log : console.error;
      log(`${expected ? '⏳' : '⚠️'} sharing: bucket=${bucketId} inbox row ${item.manifestId} kept after switch to auto-merge: ${err?.code || err?.message}`);
    }
  }
  if (items.length > 0) console.log(`📥 sharing: bucket=${bucketId} drained inbox on auto-merge switch (${applied} applied, ${retained} kept)`);
  return { applied, retained };
}
