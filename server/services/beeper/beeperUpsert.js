/**
 * Beeper DB persistence for accounts, conversations, messages, attachments,
 * and sync cursors.
 *
 * **Transaction boundary:** message rows, attachment references, daily Tribe
 * touchpoints, and `beeper_sync_cursors` commit in ONE transaction so an
 * interrupted sweep leaves the cursor intact and the next sweep refetches the
 * same window. Everything outside that transaction (`upsertConversation`,
 * participant upserts) is idempotent and ordered before it.
 *
 * Storage: `db-primary` — machine-local, never federated.
 */

import { query, withTransaction } from '../../lib/db.js';
import {
  BeeperApiError,
  resolveBeeperConfig,
  getJoinedAccounts,
  getChat,
  createChat,
} from './beeperClient.js';
import { logSenderTouchpoints } from './beeperTribe.js';
import { beeperSocketEvents } from './beeperSocketEvents.js';
import {
  toIsoOrNull,
  normalizeAccountRow,
  normalizeChatRow,
  deduplicateMessageRows,
} from './beeperNormalizers.js';

const MESSAGE_UPSERT_CONFLICT_SQL = `ON CONFLICT (id) DO UPDATE SET
  body = CASE WHEN EXCLUDED.unsent_at IS NOT NULL OR beeper_messages.unsent_at IS NOT NULL
    THEN beeper_messages.body ELSE COALESCE(NULLIF(EXCLUDED.body, ''), beeper_messages.body) END,
  sender_id = COALESCE(NULLIF(EXCLUDED.sender_id, ''), beeper_messages.sender_id),
  sent_at = COALESCE(EXCLUDED.sent_at, beeper_messages.sent_at),
  edited_at = GREATEST(EXCLUDED.edited_at, beeper_messages.edited_at),
  unsent_at = COALESCE(beeper_messages.unsent_at, EXCLUDED.unsent_at),
  sort_key = COALESCE(NULLIF(EXCLUDED.sort_key, ''), beeper_messages.sort_key),
  -- Never downgrades a stored TRUE to FALSE: the field is optional on
  -- the inbound Message, so a later page that omits it must not flip a
  -- message the user actually sent onto the other side of the thread.
  is_sender = beeper_messages.is_sender OR EXCLUDED.is_sender,
  observed_at = GREATEST(beeper_messages.observed_at, EXCLUDED.observed_at), updated_at = NOW()
WHERE beeper_messages.conversation_id = EXCLUDED.conversation_id
  AND ((EXCLUDED.unsent_at IS NOT NULL AND EXCLUDED.observed_at >= beeper_messages.observed_at) OR
    (beeper_messages.unsent_at IS NULL
     AND COALESCE(EXCLUDED.edited_at, 'epoch'::timestamptz) >= COALESCE(beeper_messages.edited_at, 'epoch'::timestamptz)
     AND (EXCLUDED.edited_at > COALESCE(beeper_messages.edited_at, 'epoch'::timestamptz)
          OR EXCLUDED.observed_at >= beeper_messages.observed_at)))
RETURNING id`;

const ATTACHMENT_UPSERT_CONFLICT_SQL = `-- A different mxc_id is a replaced attachment: take upstream metadata and
-- reset fetch state (the old file is left for sweepAttachmentOrphans).
-- Otherwise upstream often omits fileSize, so never let NULL/stale
-- metadata overwrite the measured or HEAD-probed byte_length.
ON CONFLICT (conversation_id, message_id, idx) DO UPDATE SET
  mxc_id = COALESCE(EXCLUDED.mxc_id, beeper_attachments.mxc_id),
  mime_type = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN EXCLUDED.mime_type
    ELSE COALESCE(NULLIF(EXCLUDED.mime_type, ''), beeper_attachments.mime_type) END,
  byte_length = CASE
    WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
      THEN EXCLUDED.byte_length
    WHEN beeper_attachments.local_path IS NOT NULL AND beeper_attachments.byte_length IS NOT NULL
      THEN beeper_attachments.byte_length
    ELSE COALESCE(EXCLUDED.byte_length, beeper_attachments.byte_length) END,
  file_name = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN EXCLUDED.file_name
    ELSE COALESCE(NULLIF(EXCLUDED.file_name, ''), beeper_attachments.file_name) END,
  width = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN EXCLUDED.width ELSE COALESCE(EXCLUDED.width, beeper_attachments.width) END,
  height = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN EXCLUDED.height ELSE COALESCE(EXCLUDED.height, beeper_attachments.height) END,
  local_path = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN NULL ELSE beeper_attachments.local_path END,
  fetched_at = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN NULL ELSE beeper_attachments.fetched_at END,
  unavailable_at = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN NULL ELSE beeper_attachments.unavailable_at END,
  fetch_error = CASE WHEN (EXCLUDED.mxc_id IS NOT NULL AND beeper_attachments.mxc_id IS NOT NULL
           AND beeper_attachments.mxc_id <> EXCLUDED.mxc_id)
    THEN NULL ELSE beeper_attachments.fetch_error END,
  updated_at = NOW()`;

/** Every stored cursor for one account, as a `Map` keyed on the Beeper chat id. */
export async function readAccountCursors(accountId) {
  const result = await query(
    `SELECT sc.chat_id, sc.cursor, sc.last_activity,
            (c.id IS NOT NULL) AS has_conversation, c.snooze_until
       FROM beeper_sync_cursors sc
       LEFT JOIN beeper_conversations c
         ON c.account_id = sc.account_id AND c.source_chat_id = sc.chat_id
      WHERE sc.account_id = $1`,
    [accountId],
  );
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  return new Map(rows.map((row) => [row.chat_id, {
    cursor: row.cursor || null,
    lastActivity: toIsoOrNull(row.last_activity),
    // Distinguish a missing conversation row (NULL from LEFT JOIN) from a loaded non-snoozed row.
    snoozeLoaded: row.has_conversation === true
      || (row.has_conversation === undefined && Object.hasOwn(row, 'snooze_until')),
    snoozeUntil: toIsoOrNull(row.snooze_until),
  }]));
}

export async function readAccountChatCursor(accountId) {
  const checkpoint = await query('SELECT chat_cursor FROM beeper_accounts WHERE account_id = $1', [accountId]);
  return checkpoint.rows[0]?.chat_cursor || undefined;
}

export async function updateAccountChatCursor(accountId, cursor) {
  await query('UPDATE beeper_accounts SET chat_cursor = $2 WHERE account_id = $1', [accountId, cursor]);
}

export async function updateConversationSnoozes(accountId, pendingSnoozes) {
  const sourceChatIds = [...pendingSnoozes.keys()];
  const snoozeUntils = [...pendingSnoozes.values()];
  await query(
    `UPDATE beeper_conversations c
        SET snooze_until = u.snooze_until, updated_at = NOW()
       FROM unnest($2::text[], $3::timestamptz[]) AS u(source_chat_id, snooze_until)
      WHERE c.account_id = $1
        AND c.source_chat_id = u.source_chat_id
        AND c.snooze_until IS DISTINCT FROM u.snooze_until`,
    [accountId, sourceChatIds, snoozeUntils],
  );
}

/**
 * Refresh `beeper_accounts` from the live roster. `getJoinedAccounts` joins
 * `/v1/accounts` to `/v1/bridges` by `accountID` so the status card's
 * `status`/`bridge_id` columns are populated with Beeper Desktop closed.
 * `loginID` never reaches here.
 */
export async function refreshAccounts(clientOptions) {
  const accounts = (await getJoinedAccounts(clientOptions)).map(normalizeAccountRow)
    .filter((account) => account.accountId);
  for (const account of accounts) {
    // one roster, a handful of rows
    await query(
      `INSERT INTO beeper_accounts (account_id, network, display_name, status, bridge_id, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (account_id) DO UPDATE SET network = EXCLUDED.network,
         display_name = EXCLUDED.display_name, status = EXCLUDED.status,
         bridge_id = EXCLUDED.bridge_id, last_seen_at = NOW(), updated_at = NOW()`,
      [account.accountId, account.network, account.displayName, account.status, account.bridgeId],
    );
  }
  return accounts;
}

/**
 * Upsert the conversation row and return its synthetic UUID. Committed BEFORE
 * the message transaction so pool-based participant writers can see the row.
 */
export async function upsertConversation(chat) {
  const result = await query(
    `INSERT INTO beeper_conversations (account_id, network, source_chat_id, title, type, is_group,
       is_pinned, is_archived, is_low_priority, is_muted, last_activity, unread_count, snooze_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (account_id, source_chat_id) DO UPDATE SET network = EXCLUDED.network,
       title = EXCLUDED.title, type = EXCLUDED.type, is_group = EXCLUDED.is_group,
       is_pinned = EXCLUDED.is_pinned, is_archived = EXCLUDED.is_archived,
       is_low_priority = EXCLUDED.is_low_priority, is_muted = EXCLUDED.is_muted,
       last_activity = COALESCE(EXCLUDED.last_activity, beeper_conversations.last_activity),
       unread_count = EXCLUDED.unread_count, snooze_until = EXCLUDED.snooze_until, updated_at = NOW()
     RETURNING id`,
    [
      chat.accountId, chat.network, chat.sourceChatId, chat.title, chat.type, chat.isGroup,
      chat.isPinned, chat.isArchived, chat.isLowPriority, chat.isMuted, chat.lastActivity, chat.unreadCount, chat.snoozeUntil,
    ],
  );
  return result.rows[0]?.id ?? null;
}

/** User-triggered direct-chat creation. Reuse the sweep's mirror writer. */
export async function createBeeperConversation({ accountId, participantId }) {
  // Require a mirrored account before a remote write: the conversation FK
  // would otherwise fail after Beeper had already created the chat.
  const account = await query('SELECT account_id FROM beeper_accounts WHERE account_id = $1', [accountId]);
  if (!account.rows.length) throw new BeeperApiError('Unknown Beeper account', { status: 404, code: 'CONVERSATION_NOT_FOUND' });
  const options = await resolveBeeperConfig();
  const created = await createChat(accountId, participantId, options);
  // Older Desktop versions return only chatID; newer ones return the Chat.
  const sourceId = created?.id || created?.chatID;
  if (typeof sourceId !== 'string' || !sourceId) {
    throw new BeeperApiError('Beeper returned no chat ID', { code: 'MALFORMED_RESPONSE' });
  }
  const chat = await getChat(sourceId, options);
  if (chat?.id !== sourceId || chat?.accountID !== accountId) {
    throw new BeeperApiError('Beeper returned a mismatched chat', { code: 'MALFORMED_RESPONSE' });
  }
  const id = await upsertConversation(normalizeChatRow(chat));
  if (!id) throw new BeeperApiError('Could not mirror the created chat', { code: 'MALFORMED_RESPONSE' });
  beeperSocketEvents.emit('invalidate', { kind: 'chats', chatID: sourceId });
  return { id };
}

/**
 * Shared transaction writer: source edit versions outrank fetch-start time.
 * Tombstones are terminal and preserve the archived body and attachments.
 */
export async function upsertMirroredMessage(client, conversationId, message, attachments = []) {
  const result = await client.query(
    `INSERT INTO beeper_messages (id, conversation_id, sender_id, body, sent_at, edited_at, unsent_at, sort_key, is_sender, observed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ${MESSAGE_UPSERT_CONFLICT_SQL}`,
    [
      message.id, conversationId, message.senderId, message.body,
      message.sentAt, message.editedAt, message.unsentAt, message.sortKey,
      message.isSender, message.observedAt,
    ],
  );
  const applied = (result.rowCount ?? result.rows?.length ?? 0) > 0;
  // A stale observation or tombstone must not rewrite attachment references.
  if (!applied || message.unsentAt) return applied;
  for (const attachment of attachments) {
    // same transaction, ordered after its message
    await client.query(
      `INSERT INTO beeper_attachments (conversation_id, message_id, idx, mxc_id, mime_type,
         byte_length, file_name, width, height)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ${ATTACHMENT_UPSERT_CONFLICT_SQL}`,
      [
        conversationId, message.id, attachment.idx, attachment.mxcId, attachment.mimeType,
        attachment.byteLength, attachment.fileName, attachment.width, attachment.height,
      ],
    );
  }
  return applied;
}

// Lock the parent before any message or attachment rows so a purge can
// snapshot its attachment paths without reversing the writers' lock order.
export async function lockConversationForMirrorWrite(client, conversationId) {
  const result = await client.query(
    'SELECT id FROM beeper_conversations WHERE id = $1 FOR KEY SHARE',
    [conversationId],
  );
  return result.rows.length > 0;
}

export async function commitMessages({
  conversationId, accountId, sourceChatId, rows, cursor, lastActivity,
  touchpointCandidates, personIndex,
}) {
  const dedupedRows = deduplicateMessageRows(rows);
  return withTransaction(async (client) => {
    // The lock also protects an empty batch's cursor, which has no conversation FK.
    if (!await lockConversationForMirrorWrite(client, conversationId)) return 0;

    if (dedupedRows.length > 0) {
      const msgResult = await client.query(
        `INSERT INTO beeper_messages (
           id, conversation_id, sender_id, body, sent_at, edited_at, unsent_at, sort_key, is_sender, observed_at
         )
         SELECT t.id, $1::uuid, t.sender_id, t.body, t.sent_at, t.edited_at, t.unsent_at, t.sort_key, t.is_sender, t.observed_at
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::timestamptz[], $6::timestamptz[],
             $7::timestamptz[], $8::text[], $9::boolean[], $10::timestamptz[]
           ) AS t(id, sender_id, body, sent_at, edited_at, unsent_at, sort_key, is_sender, observed_at)
         ${MESSAGE_UPSERT_CONFLICT_SQL}`,
        [
          conversationId,
          dedupedRows.map(({ message }) => message.id),
          dedupedRows.map(({ message }) => message.senderId),
          dedupedRows.map(({ message }) => message.body),
          dedupedRows.map(({ message }) => message.sentAt),
          dedupedRows.map(({ message }) => message.editedAt),
          dedupedRows.map(({ message }) => message.unsentAt),
          dedupedRows.map(({ message }) => message.sortKey),
          dedupedRows.map(({ message }) => message.isSender),
          dedupedRows.map(({ message }) => message.observedAt),
        ],
      );
      const returnedIds = new Set((msgResult.rows || []).map((row) => row.id));
      const eligibleAttachments = [];
      for (const { message, attachments } of dedupedRows) {
        if (!returnedIds.has(message.id) || message.unsentAt) continue;
        for (const attachment of attachments) {
          eligibleAttachments.push({ messageId: message.id, attachment });
        }
      }
      if (eligibleAttachments.length > 0) {
        await client.query(
          `INSERT INTO beeper_attachments (
             conversation_id, message_id, idx, mxc_id, mime_type, byte_length, file_name, width, height
           )
           SELECT $1::uuid, t.*
             FROM unnest(
               $2::text[], $3::integer[], $4::text[], $5::text[], $6::bigint[],
               $7::text[], $8::integer[], $9::integer[]
             ) AS t(message_id, idx, mxc_id, mime_type, byte_length, file_name, width, height)
           ${ATTACHMENT_UPSERT_CONFLICT_SQL}`,
          [
            conversationId,
            eligibleAttachments.map((item) => item.messageId),
            eligibleAttachments.map((item) => item.attachment.idx),
            eligibleAttachments.map((item) => item.attachment.mxcId),
            eligibleAttachments.map((item) => item.attachment.mimeType),
            eligibleAttachments.map((item) => item.attachment.byteLength),
            eligibleAttachments.map((item) => item.attachment.fileName),
            eligibleAttachments.map((item) => item.attachment.width),
            eligibleAttachments.map((item) => item.attachment.height),
          ],
        );
      }
    }

    await logSenderTouchpoints(touchpointCandidates, { client, personIndex });

    // The cursor moves last so the next sweep retries the whole window if
    // message, attachment or touchpoint persistence fails.
    await client.query(
      `INSERT INTO beeper_sync_cursors (account_id, chat_id, cursor, last_activity, last_swept_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (account_id, chat_id) DO UPDATE SET
         cursor = COALESCE(EXCLUDED.cursor, beeper_sync_cursors.cursor),
         last_activity = COALESCE(EXCLUDED.last_activity, beeper_sync_cursors.last_activity),
         last_swept_at = NOW()`,
      [accountId, sourceChatId, cursor, lastActivity],
    );
    return rows.length;
  });
}
