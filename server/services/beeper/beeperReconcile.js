/**
 * Beeper realtime and rotating message reconciliation.
 *
 * `beeper_reconcile_cursors` keeps a per-account rotating reconcile checkpoint
 * (<=20 stored messages refetched per sweep) that survives restart and cascades
 * on account delete. Event-driven reconciliation refetches edits/deletions for
 * already-mirrored messages under bounded queue/concurrency limits; overflow is
 * repaired by the durable rotation.
 */

import { query, withTransaction } from '../../lib/db.js';
import { getMessage } from './beeperClient.js';
import { beeperSocketEvents } from './beeperSocketEvents.js';
import {
  normalizeMessageRow,
  normalizeAttachmentRows,
  hasMessageRowChange,
  hasAttachmentRowsChange,
} from './beeperNormalizers.js';
import { lockConversationForMirrorWrite, upsertMirroredMessage } from './beeperUpsert.js';

// One bounded rotation per account, independent of the forward message cursor.
// A persisted upper bound makes each rotation finite even during new ingestion.
// Advance past failures so one inaccessible message cannot starve the archive;
// a later rotation retries it. No failure is interpreted as a deletion.
const RECONCILE_LIMIT = 20;

async function reconcileStoredRow(row, clientOptions) {
  const observedAt = new Date().toISOString();
  const raw = await getMessage(row.source_chat_id, row.id, clientOptions);
  if (raw?.id !== row.id) throw new Error('Unexpected Beeper message identity');
  const message = normalizeMessageRow(raw, observedAt);
  const attachments = normalizeAttachmentRows(raw);
  const changed = await withTransaction(async (client) => {
    if (!await lockConversationForMirrorWrite(client, row.conversation_id)) return false;
    // Compare only after locking the stored row against overlapping writers.
    const existing = await client.query(
      `SELECT id, sender_id, body, sent_at, edited_at, unsent_at, sort_key, is_sender, observed_at
         FROM beeper_messages
        WHERE id = $1 AND conversation_id = $2
        FOR UPDATE`,
      [row.id, row.conversation_id],
    );
    if (!existing.rows.length) return false;
    const { canApply, changed: messageChanged } = hasMessageRowChange(existing.rows[0], message);
    if (!canApply) return false;
    let attachmentsChanged = false;
    if (!messageChanged && attachments.length > 0 && !message.unsentAt) {
      const existingAttachments = await client.query(
        `SELECT idx, mxc_id, mime_type, byte_length, file_name, width, height, local_path
           FROM beeper_attachments
          WHERE conversation_id = $1 AND message_id = $2`,
        [row.conversation_id, row.id],
      );
      attachmentsChanged = hasAttachmentRowsChange(existingAttachments.rows || [], attachments);
    }
    if (!messageChanged && !attachmentsChanged) return false;
    return upsertMirroredMessage(client, row.conversation_id, message, attachments);
  });
  if (!changed) return;
  beeperSocketEvents.emit('invalidate', {
    kind: 'beeper-reconciled', chatID: row.source_chat_id, ids: [row.id],
    seq: null, ts: observedAt,
  });
}

export async function reconcileStoredMessages(accountId, clientOptions) {
  const checkpoint = await query(
    'SELECT message_id, upper_bound FROM beeper_reconcile_cursors WHERE account_id = $1', [accountId],
  );
  let position = checkpoint.rows[0];
  if (!position?.upper_bound) {
    const boundary = await query(
      `SELECT MAX(lm.id) AS upper_bound
         FROM beeper_conversations c
         CROSS JOIN LATERAL (
           SELECT m.id
             FROM beeper_messages m
            WHERE m.conversation_id = c.id
            ORDER BY m.id DESC
            LIMIT 1
         ) lm
        WHERE c.account_id = $1`,
      [accountId],
    );
    if (!boundary.rows[0]?.upper_bound) return;
    position = { message_id: '', upper_bound: boundary.rows[0].upper_bound };
    await query(
      `INSERT INTO beeper_reconcile_cursors (account_id, message_id, upper_bound) VALUES ($1, '', $2)
       ON CONFLICT (account_id) DO UPDATE SET message_id = '', upper_bound = EXCLUDED.upper_bound`,
      [accountId, position.upper_bound],
    );
  }
  const result = await query(
    `SELECT lm.id, c.id AS conversation_id, c.source_chat_id
       FROM beeper_conversations c
       CROSS JOIN LATERAL (
         SELECT m.id
           FROM beeper_messages m
          WHERE m.conversation_id = c.id
            AND m.id > $2
            AND m.id <= $4
          ORDER BY m.id ASC
          LIMIT $3
       ) lm
      WHERE c.account_id = $1
      ORDER BY lm.id ASC
      LIMIT $3`,
    [accountId, position.message_id, RECONCILE_LIMIT, position.upper_bound],
  );
  for (const row of result.rows) {
    // bounded sequential upstream work
    await reconcileStoredRow(row, clientOptions).catch(() => {
      console.warn('🫧 Beeper reconciliation deferred a message until the next rotation');
    });
    // Progress commits after persistence; a crash before this repeats harmlessly.
    // durable checkpoint follows each attempt
    await query(
      `UPDATE beeper_reconcile_cursors SET message_id = $2 WHERE account_id = $1`,
      [accountId, row.id],
    );
  }
  if (result.rows.length === 0) {
    await query('DELETE FROM beeper_reconcile_cursors WHERE account_id = $1', [accountId]);
  }
}

/**
 * Bounded event-driven reconciliation queue. Overflow is repaired by the
 * durable rotation; event payloads never authorize ingesting unmirrored history.
 */
export function createBeeperEventReconciler({ getSyncConfig, resolveArmedClientOptions }) {
  const pendingReconciliations = new Map();
  let eventReconciliation = null;

  async function drainReconciliationEvents() {
    while (pendingReconciliations.size) {
      const [key, item] = pendingReconciliations.entries().next().value;
      pendingReconciliations.delete(key);
      // recheck ingestion consent and resolve credential once per event
      const config = await getSyncConfig();
      const clientOptions = config.enabled ? await resolveArmedClientOptions() : null;
      if (!clientOptions) {
        pendingReconciliations.clear();
        return;
      }
      // one transport request at a time
      await (async () => {
        const result = await query(
          `SELECT m.id, m.conversation_id, c.source_chat_id
             FROM beeper_messages m JOIN beeper_conversations c ON c.id = m.conversation_id
            WHERE m.id = $1 AND c.source_chat_id = $2`, [item.id, item.chatID],
        );
        if (result.rows[0]) await reconcileStoredRow(result.rows[0], clientOptions);
      })().catch(() => console.warn('🫧 Beeper event reconciliation deferred to the periodic rotation'));
    }
  }

  return function reconcileBeeperEvent(frame) {
    if (!['message.upserted', 'message.deleted'].includes(frame?.kind) || !frame.chatID) return Promise.resolve();
    for (const id of (frame.ids || []).slice(0, RECONCILE_LIMIT)) {
      if (typeof id === 'string' && pendingReconciliations.size < 100) {
        pendingReconciliations.set(JSON.stringify([frame.chatID, id]), { chatID: frame.chatID, id });
      }
    }
    if (eventReconciliation) return eventReconciliation;
    eventReconciliation = drainReconciliationEvents().finally(() => { eventReconciliation = null; });
    return eventReconciliation;
  };
}
