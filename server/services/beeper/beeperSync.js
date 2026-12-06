/**
 * Beeper ingestion sweep (#32, decided on #3 and #12; store shape from #7/#27,
 * Tribe linking from #10/#34, attachment policy from #13).
 *
 * This is the HTTP refetch that makes ingestion CORRECT: Beeper's WebSocket is
 * at-most-once with no replay on reconnect and drops events during hydration, so
 * this sweep runs unconditionally on its own timer. Watermark-bounded, never a
 * full history rebuild:
 *   1. refresh `beeper_accounts` from the live roster (never `loginID`);
 *   2. page `GET /v1/chats?accountIDs=…` newest-first, sweeping every chat
 *      newer than its stored `beeper_sync_cursors.last_activity` (caught-up
 *      chats do not end the walk so truncated chats stay reachable);
 *   3. upsert conversation + participants, page new messages from the stored
 *      cursor (`direction: 'after'`), then commit messages, attachments,
 *      touchpoints and the cursor in ONE transaction (`beeperUpsert.js`).
 *
 * Pure payload normalizers live in `beeperNormalizers.js`; DB persistence lives
 * in `beeperUpsert.js`; realtime/rotating reconciliation lives in
 * `beeperReconcile.js`. All public functions are re-exported here for callers.
 *
 * No AI provider call happens on this path — ingestion is deterministic.
 */

import {
  BeeperApiError,
  resolveBeeperConfig,
  listChatsPage,
  listMessagesPage,
} from './beeperClient.js';
import { upsertConversationParticipants, loadRosterIndex } from './beeperTribe.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { getSettings } from '../settings.js';
import { updateBeeperSweepProgress } from './beeperSweepProgress.js';
import { beeperSocketEvents } from './beeperSocketEvents.js';
import {
  normalizeChatRow,
  normalizeMessageRow,
  normalizeAttachmentRows,
  mergeChatParticipants,
  chatNeedsSweep,
} from './beeperNormalizers.js';
import {
  readAccountCursors,
  readAccountChatCursor,
  updateAccountChatCursor,
  updateConversationSnoozes,
  refreshAccounts,
  upsertConversation,
  commitMessages,
} from './beeperUpsert.js';
import { reconcileStoredMessages, createBeeperEventReconciler } from './beeperReconcile.js';

export {
  normalizeAccountRow, normalizeChatRow, normalizeMessageRow,
  normalizeAttachmentRows, normalizeParticipants, chatNeedsSweep,
} from './beeperNormalizers.js';
export { createBeeperConversation, upsertMirroredMessage } from './beeperUpsert.js';

export const DEFAULT_INTERVAL_MINUTES = 5;

// Safety caps bounding one sweep's work rather than a single page.
const MAX_CHAT_PAGES_PER_ACCOUNT = 20;
// Forward-walk burst ceiling. A chat behind this cap keeps its advanced cursor
// and old watermark (`truncated: true`) so it finishes catching up next sweep.
const MAX_MESSAGE_PAGES_PER_CHAT = 10;

const LOG_PREFIX = '🫧 Beeper sweep';

// ---------------------------------------------------------------------------
// Config + arming gate
// ---------------------------------------------------------------------------

/**
 * The `createSyncScheduler` config contract: `{ enabled, intervalMinutes }`.
 * `enabled` is the user's "Enable scheduled Beeper sync" toggle, distinct from
 * the instance FEATURE flag governing navigation (#11).
 */
export async function getBeeperSyncConfig() {
  const settings = await getSettings().catch(() => ({}));
  const config = settings?.beeper || {};
  return {
    enabled: config.enabled === true,
    intervalMinutes: Number.isFinite(config.intervalMinutes) && config.intervalMinutes >= 1
      ? Math.floor(config.intervalMinutes)
      : DEFAULT_INTERVAL_MINUTES,
  };
}

/**
 * Whether the sweep may be armed at all: instance feature on AND a token
 * configured (#12 decision 2). Deliberately SILENT when unarmed, and never
 * gates on Beeper's `app.state` (which can report `initializing` while healthy).
 */
async function resolveArmedClientOptions() {
  const featureEnabled = await isInstanceFeatureEnabled('beeper').catch(() => false);
  if (!featureEnabled) return null;
  // A vault that cannot be read (corrupt row, rotated key) must not masquerade
  // as "no token": say so once, then decline to arm.
  const clientOptions = await resolveBeeperConfig().catch((err) => {
    console.error(`❌ Beeper credential unreadable, ingestion not armed: ${err.message}`);
    return { token: null };
  });
  return clientOptions.token ? clientOptions : null;
}

export async function isBeeperIngestionArmed() {
  return Boolean(await resolveArmedClientOptions());
}

export const reconcileBeeperEvent = createBeeperEventReconciler({
  getSyncConfig: getBeeperSyncConfig,
  resolveArmedClientOptions,
});

// ---------------------------------------------------------------------------
// Message pagination + chat sweep
// ---------------------------------------------------------------------------

function assertPagedShape(page, what) {
  if (!Array.isArray(page?.items)) {
    throw new BeeperApiError(`Beeper API returned an unexpected ${what} response shape (expected { items: [] })`, {
      status: 502, code: 'MALFORMED_RESPONSE', retryable: false,
    });
  }
}

/**
 * Fetch new messages for one chat, plus the opaque cursor to store and whether
 * a forward walk (`direction: 'after'`) stopped short of the end (`truncated`).
 * With no stored cursor this takes only the newest page (`direction: 'before'`)
 * to anchor the cursor without silently backfilling deep history.
 */
async function fetchNewMessages(chatId, storedCursor, clientOptions) {
  const direction = storedCursor ? 'after' : 'before';
  const maxPages = storedCursor ? MAX_MESSAGE_PAGES_PER_CHAT : 1;
  const messages = [];
  let cursor = storedCursor || undefined;
  let anchorCursor = null;
  let truncated = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    // cursor pagination is inherently sequential
    const page = await listMessagesPage(chatId, { cursor, direction, ...clientOptions });
    assertPagedShape(page, `/v1/chats/{chatID}/messages`);
    messages.push(...page.items);
    if (page.newestCursor) anchorCursor = page.newestCursor;
    if (!page.hasMore) break;
    const nextCursor = direction === 'after' ? page.newestCursor : page.oldestCursor;
    if (!nextCursor || nextCursor === cursor) {
      // Server says hasMore without a usable cursor: on a forward walk treat
      // as truncated so the watermark does not commit over unfetched messages.
      truncated = direction === 'after';
      break;
    }
    cursor = nextCursor;
    if (direction === 'after' && pageIndex === maxPages - 1) truncated = true;
  }

  return { messages, cursor: anchorCursor, truncated };
}

async function sweepChat({
  chat, stored, clientOptions, getPersonIndex,
}) {
  const normalized = normalizeChatRow(chat);
  if (!normalized.accountId || !normalized.sourceChatId) return { messages: 0 };

  const conversationId = await upsertConversation(normalized);
  if (!conversationId) return { messages: 0 };

  // Stamped per chat immediately before fetch so mid-sweep socket/outbox writes
  // do not cause newer HTTP observations to be rejected as stale.
  const observedAt = new Date().toISOString();
  const { messages, cursor, truncated } = await fetchNewMessages(
    normalized.sourceChatId, stored?.cursor, clientOptions,
  );

  // #81: retry an empty first-page anchor fetch once when `chat.lastActivity` is
  // truthy by withholding cursor and watermark on the first empty attempt.
  // A null/null stored cursor row represents either that prior withhold or a
  // previously activity-less chat gaining its first activity — both take one
  // retry and then commit-and-warn if still empty. Activity-less chats with
  // null `lastActivity` sort last via `beeperConversations.js` ORDER BY.
  const isFirstPageAttempt = !stored?.cursor;
  const emptyFirstPage = isFirstPageAttempt && messages.length === 0;
  const hadEmptyFirstPageAttempt = Boolean(stored) && !stored.cursor && !stored.lastActivity;

  let commitCursor = cursor || stored?.cursor || null;
  let commitLastActivity = truncated ? null : normalized.lastActivity;

  if (emptyFirstPage) {
    if (hadEmptyFirstPageAttempt) {
      // Still empty after one retry: commit the real watermark and log once
      // (chat id only — never message content).
      console.warn(`${LOG_PREFIX}: chat ${normalized.sourceChatId} still has no mirrored messages after a retry`);
    } else {
      commitCursor = null;
      commitLastActivity = null;
    }
  }

  const rows = messages
    .map((message) => ({ message: normalizeMessageRow(message, observedAt), raw: message }))
    .filter(({ message }) => message.id)
    .map(({ message, raw }) => ({ message, raw, attachments: normalizeAttachmentRows(raw) }));

  const mergedParticipants = mergeChatParticipants(chat, rows);
  const touchpointCandidates = rows
    .filter(({ raw }) => raw?.isSender !== true)
    .map(({ message }) => ({
      conversationId,
      senderId: message.senderId,
      sentAt: message.sentAt,
      network: normalized.network,
    }));
  const personIndex = (mergedParticipants.length > 0 || touchpointCandidates.length > 0)
    ? await getPersonIndex()
    : null;

  if (mergedParticipants.length > 0) {
    await upsertConversationParticipants(conversationId, mergedParticipants, { personIndex });
  }

  const committedMessages = await commitMessages({
    conversationId,
    accountId: normalized.accountId,
    sourceChatId: normalized.sourceChatId,
    rows,
    touchpointCandidates,
    personIndex,
    // Null `lastActivity` on truncation hits COALESCE in commitMessages to keep
    // the old watermark so `chatNeedsSweep` resumes this chat on the next pass.
    cursor: commitCursor,
    lastActivity: commitLastActivity,
  });

  return { messages: committedMessages };
}

// ---------------------------------------------------------------------------
// Account walk + full sweep orchestration
// ---------------------------------------------------------------------------

/**
 * One account's newest-first walk. Individual chat failures are logged and
 * counted without aborting the account; caught-up chats/pages do not terminate
 * the walk so truncated, failed, or purged chats on older pages remain
 * reachable. Progress checkpoints at the page cap and resets at end-of-list.
 */
async function sweepAccount(account, clientOptions, getPersonIndex) {
  await reconcileStoredMessages(account.accountId, clientOptions);
  const cursors = await readAccountCursors(account.accountId);
  let cursor = await readAccountChatCursor(account.accountId);
  let refreshHead = Boolean(cursor);
  let continuationPending = true;
  let cursorRestarts = 0;
  let chatsSwept = 0;
  let messagesWritten = 0;
  let failedChats = 0;

  for (let pageIndex = 0; pageIndex < MAX_CHAT_PAGES_PER_ACCOUNT; pageIndex++) {
    const requestCursor = refreshHead ? undefined : cursor;
    // cursor pagination is inherently sequential
    const page = await listChatsPage({
      cursor: requestCursor, direction: 'before', accountIDs: [account.accountId], ...clientOptions,
    }).catch(async (err) => {
      // A rejected pagination cursor restarts from head; auth/transport/5xx retain the checkpoint.
      if (!requestCursor || !(err instanceof BeeperApiError) || ![400, 410, 422].includes(err.status)) throw err;
      await updateAccountChatCursor(account.accountId, null);
      cursor = undefined;
      cursorRestarts++;
      console.warn(`⚠️ ${LOG_PREFIX}: restarting rejected account pagination`);
      return null;
    });
    if (!page) continue;
    assertPagedShape(page, '/v1/chats');

    const pendingSnoozes = new Map();
    for (const chat of page.items) {
      const stored = cursors.get(String(chat?.id ?? ''));
      if (!chatNeedsSweep(chat, stored)) {
        // Snooze state can change without message activity; batch changed caught-up chats.
        const normalized = normalizeChatRow(chat);
        if (normalized.accountId && normalized.sourceChatId) {
          const snoozeUnchanged = stored?.snoozeLoaded && stored.snoozeUntil === normalized.snoozeUntil;
          if (!snoozeUnchanged) pendingSnoozes.set(normalized.sourceChatId, normalized.snoozeUntil);
        }
        continue;
      }
      // one chat at a time; each is its own transaction
      const result = await sweepChat({
        chat, stored, clientOptions, getPersonIndex,
      }).catch((err) => {
        failedChats++;
        console.error(`❌ ${LOG_PREFIX}: chat ${String(chat?.id ?? 'unknown')} failed: ${err.message}`);
        return null;
      });
      if (!result) continue;
      chatsSwept++;
      messagesWritten += result.messages;
    }

    if (pendingSnoozes.size > 0) {
      await updateConversationSnoozes(account.accountId, pendingSnoozes).then(() => {
        for (const [sourceChatId, snoozeUntil] of pendingSnoozes) {
          const existing = cursors.get(sourceChatId);
          if (existing) {
            existing.snoozeUntil = snoozeUntil;
            existing.snoozeLoaded = true;
          }
        }
      }).catch((err) => {
        failedChats += pendingSnoozes.size;
        console.error(`❌ ${LOG_PREFIX}: chat state refresh failed: ${err.message}`);
      });
    }

    // Head refresh spends one page of the budget without overwriting the historical checkpoint.
    if (refreshHead) {
      refreshHead = false;
      continue;
    }
    if (page.hasMore && (!page.oldestCursor || page.oldestCursor === cursor)) {
      throw new BeeperApiError('Beeper account pagination stalled without a usable next cursor', {
        code: 'MALFORMED_RESPONSE', status: 502,
      });
    }
    cursor = page.hasMore ? page.oldestCursor : null;
    // Advance only after page work was attempted so failures replay idempotently.
    await updateAccountChatCursor(account.accountId, cursor);
    continuationPending = Boolean(page.hasMore);
    if (!continuationPending) break;
  }

  return { chatsSwept, messagesWritten, failedChats, continuationPending, cursorRestarts };
}

// Per-run re-entrancy guard: one sweep at a time, process-wide.
let inFlightSweep = null;

/**
 * Emit a sweep invalidation frame matching `beeperSocket.js`'s shape (#33/#80)
 * so the UI refreshes progress and conversations without a client poller.
 */
function emitSweepInvalidation() {
  beeperSocketEvents.emit('invalidate', {
    kind: 'beeper-sweep', chatID: null, ids: [], seq: null, ts: new Date().toISOString(),
  });
}

async function executeSweep(reason) {
  updateBeeperSweepProgress({
    running: true, startedAt: new Date().toISOString(), finishedAt: null, reason,
    accountsDone: 0, accountsTotal: null, chats: 0, messages: 0,
  });
  try {
    const clientOptions = await resolveBeeperConfig();
    if (!clientOptions.token) {
      throw new BeeperApiError('Beeper access token is not configured', {
        status: 401, code: 'NOT_CONFIGURED', retryable: false,
      });
    }

    const startedAt = Date.now();
    const accounts = await refreshAccounts(clientOptions);
    updateBeeperSweepProgress({ accountsTotal: accounts.length });
    emitSweepInvalidation();

    // Loaded lazily at most once per sweep so idle passes skip `tribe.listPeople()`.
    let personIndexPromise = null;
    const getPersonIndex = () => (personIndexPromise ??= loadRosterIndex());

    let chats = 0;
    let messages = 0;
    let accountsDone = 0;
    let failedAccounts = 0;
    let failedChats = 0;
    let unfinishedAccounts = 0;
    let cursorRestarts = 0;
    for (const account of accounts) {
      // accounts are swept in order; each owns its own cursors
      const result = await sweepAccount(account, clientOptions, getPersonIndex).catch((err) => {
        failedAccounts++;
        console.error(`❌ ${LOG_PREFIX}: account ${account.accountId} failed: ${err.message}`);
        return null;
      });
      if (result) {
        chats += result.chatsSwept;
        messages += result.messagesWritten;
        failedChats += result.failedChats;
        unfinishedAccounts += Number(result.continuationPending);
        cursorRestarts += result.cursorRestarts;
      }
      // #80: count accounts attempted whether succeeded or failed.
      accountsDone++;
      updateBeeperSweepProgress({ accountsDone, chats, messages });
      emitSweepInvalidation();
    }

    // Every account failing is a FAILED sweep; partial failure still resolves.
    if (accounts.length > 0 && failedAccounts === accounts.length) {
      throw new BeeperApiError(`Beeper sweep failed for all ${accounts.length} accounts`, {
        status: 502, code: 'SWEEP_FAILED', retryable: true,
      });
    }

    const durationMs = Date.now() - startedAt;
    console.log(`${LOG_PREFIX} (${reason}): ${accounts.length} accounts, ${chats} chats, ${messages} messages in ${durationMs}ms`);
    return {
      skipped: false,
      reason,
      accounts: accounts.length,
      chats,
      messages,
      failedAccounts,
      failedChats,
      unfinishedAccounts,
      enumerationComplete: unfinishedAccounts === 0 && failedAccounts === 0,
      cursorRestarts,
      durationMs,
    };
  } finally {
    // Always flip `running` back to false even on NOT_CONFIGURED or SWEEP_FAILED.
    updateBeeperSweepProgress({ running: false, finishedAt: new Date().toISOString() });
    emitSweepInvalidation();
  }
}

/**
 * Run one watermark-bounded sweep. Exported for the scheduler, the manual
 * run-now route, and #33's three socket triggers.
 */
export async function runBeeperSweep({ reason = 'scheduler' } = {}) {
  if (inFlightSweep) {
    console.log(`${LOG_PREFIX} (${reason}): a sweep is already running — skipping`);
    return {
      skipped: true, reason, accounts: 0, chats: 0, messages: 0, failedAccounts: 0, failedChats: 0, durationMs: 0,
    };
  }
  const run = executeSweep(reason);
  inFlightSweep = run;
  try {
    return await run;
  } finally {
    inFlightSweep = null;
  }
}
