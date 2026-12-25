/**
 * iMessage ingestion (#2151) — read the local macOS Messages database
 * (`~/Library/Messages/chat.db`) and feed both the Tribe touchpoint log and the
 * machine-local human-activity timeline (#2150).
 *
 * Design constraints:
 *
 * - **Zero new dependencies.** SQLite reads use Node's built-in `node:sqlite`
 *   (Node ≥22). The DB is opened `readOnly: true` — we NEVER write to Apple's DB.
 * - **Machine-local.** The incremental cursor lives in a `data/` JSON file, not a
 *   federated store — chat.db is per-machine. Derived events land in the
 *   already-machine-local `human_activity_events` table.
 * - **LLM-free + idempotent.** Deterministic identity matching via `tribeMatch`;
 *   every event/touchpoint carries a stable dedupe key so re-syncs are no-ops.
 * - **Best-effort text.** When `message.text` is NULL, the body is extracted from
 *   the archived `attributedBody` typedstream; a parse failure is counted and
 *   skipped, never fatal.
 * - **Full Disk Access.** Opening chat.db requires the node/PM2 process to have
 *   macOS Full Disk Access; `checkSetup()` reports an actionable error when blocked.
 *
 * The pure mappers (epoch conversion, typedstream decode, candidate mapping) are
 * exported and unit-tested with fixtures — no real chat.db required.
 */
import { chatActivityCandidate, chatTouchpointsByDay } from './messageBridges/chatActivity.js';
import { stat } from 'node:fs/promises';

import { expandHome, dataPath } from '../lib/fileUtils.js';
import { createPeriodicSyncRunner } from '../lib/periodicSync/periodicSyncRunner.js';
import { getUserTimezone } from './userTimezone.js';
import { identityFromHandle } from '../lib/tribeMatch.js';
import { shortSummary, recordEvents } from './humanActivity.js';
import { getSettings } from './settings.js';
import { fullDiskAccessDetails } from '../lib/fullDiskAccess.js';
import { readBlocklist, withImessagePrivacyLock } from './imessagePrivacy.js';
import { scrubHomePath } from '../lib/homePath.js';
import { runSqliteWorker } from '../lib/sqliteWorker.js';
import { appleDateToDate, decodeAttributedBody, resolveMessageText } from '../lib/messages/imessageText.js';

export { appleDateToDate, decodeAttributedBody, resolveMessageText };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// The default location of the macOS Messages database. Overridable via env for
// tests / non-default home layouts. `expandHome` resolves the leading `~/`.
const DEFAULT_CHAT_DB = '~/Library/Messages/chat.db';

const STATE_FILE = 'imessage-sync-state.json';

// Config defaults — surfaced via getImessageConfig(). Sync is OFF by default;
// the user opts in from the iMessage Settings drawer (Comms → Messages →
// iMessage). Reading chat.db needs Full Disk Access, so we never enable it
// silently.
const DEFAULT_CONFIG = {
  enabled: false,
  intervalMinutes: 30,
};

// How many messages to pull per sync pass. Bounds memory + keeps a first sync on
// a huge history from blocking; the ROWID cursor means the next pass resumes.
const SCAN_LIMIT = 5000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests — no DB, no filesystem, no side effects)
// ---------------------------------------------------------------------------

/**
 * Map one normalized message record to a human-activity candidate, or `null`.
 * `msg`: { guid, rowid, at: Date, text, isFromMe, handle, chatGuid, chatName,
 *          service, participants: string[] }
 * Dedupe key is `imsg:<message.guid>` (one activity event per message).
 */
export function imessageActivityCandidate(msg) {
  if (!msg?.guid || !(msg.at instanceof Date) || Number.isNaN(msg.at.getTime())) return null;
  const counterpart = msg.isFromMe ? '' : (msg.handle || '');
  const participants = (msg.participants || [])
    .map(identityFromHandle)
    .filter((p) => p && (p.email || p.phone));
  return chatActivityCandidate({
    source: 'imessage',
    outgoing: msg.isFromMe,
    happenedAt: msg.at.toISOString(),
    title: msg.chatName || counterpart || 'iMessage',
    summary: shortSummary(msg.text || ''),
    participants,
    dedupeKey: `imsg:${msg.guid}`,
    handle: counterpart,
    metadata: {
      chatGuid: msg.chatGuid || null,
      service: msg.service || null,
      rowid: msg.rowid ?? null,
      // Tag Tapbacks/reactions so downstream consumers (Tribe outreach #2158) can
      // exclude them — a reaction is not a message awaiting a reply. Only set when
      // true to keep ordinary-message metadata unchanged.
      ...(Number(msg.associatedType) ? { isReaction: true } : {}),
    },
  });
}

export function imessageActivityCandidates(messages = []) {
  return (messages || []).map(imessageActivityCandidate).filter(Boolean);
}

/**
 * Group message records into Tribe touchpoint candidates — one per (chat, local
 * day) so a busy thread logs a single daily touchpoint per matched person. Each
 * candidate's `identities` are the chat's participant handles (classified as
 * email-or-phone), matched deterministically to tracked people downstream.
 * Dedupe key is `imsg:<chatGuid>:<localDay>` (mirrors the `msg:` convention).
 */
export function imessageTouchpointCandidates(messages = [], timezone) {
  return chatTouchpointsByDay(messages, timezone, {
    conversationId: msg => msg.chatGuid,
    title: msg => msg.chatName,
    handles: msg => msg.participants,
    candidate: ({ id, day, at, title, identities }) => ({
      identities,
      source: 'imessage',
      happenedAt: at.toISOString(),
      channel: 'iMessage',
      summary: title || 'iMessage conversation',
      dedupeKey: `imsg:${id}:${day}`,
      metadata: { chatGuid: id, day },
    }),
  });
}

// ---------------------------------------------------------------------------
// Config + machine-local cursor state
// ---------------------------------------------------------------------------

export async function getImessageConfig() {
  const settings = await getSettings().catch(() => ({}));
  const c = settings?.imessage || {};
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : DEFAULT_CONFIG.enabled,
    intervalMinutes: Number.isFinite(c.intervalMinutes) && c.intervalMinutes >= 1
      ? Math.floor(c.intervalMinutes)
      : DEFAULT_CONFIG.intervalMinutes,
  };
}

// ---------------------------------------------------------------------------
// chat.db access (side-effecting — try/catch is sanctioned here: this runs
// outside the Express request lifecycle and a native open error must not crash
// the process). We open readOnly and never mutate Apple's database.
// ---------------------------------------------------------------------------

export function chatDbPath() {
  return expandHome(process.env.IMESSAGE_CHAT_DB || DEFAULT_CHAT_DB);
}

// Classify a chat.db open failure so the UI can surface an actionable message.
// A macOS sandbox / TCC denial surfaces as EPERM/EACCES or SQLite "unable to
// open database file" (SQLITE_CANTOPEN) — but SQLITE_CANTOPEN is ALSO what a
// simply-nonexistent chat.db produces (Linux install, a Mac that never used
// Messages), and telling those users to grant Full Disk Access can't help them.
// Disambiguate via stat: a TCC denial surfaces as EPERM/EACCES on stat, while
// ENOENT means the file genuinely doesn't exist.
async function isFullDiskAccessError(err, dbPath = chatDbPath()) {
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return true;
  const msg = String(err?.message || '').toLowerCase();
  const ambiguous = msg.includes('unable to open')
    || msg.includes('not authorized')
    || msg.includes('operation not permitted');
  if (!ambiguous) return false;
  try {
    await stat(dbPath);
    return true; // file exists but SQLite couldn't open it — permission problem
  } catch (statErr) {
    if (statErr?.code === 'ENOENT') return false; // chat.db genuinely absent
    return true; // EPERM/EACCES on stat — the TCC denial itself
  }
}

/**
 * Attempt to open chat.db read-only and run a trivial probe query. Returns a
 * structured report — never throws — so the setup-check route can render an
 * actionable Full Disk Access error when blocked.
 */
export async function checkSetup() {
  const path = chatDbPath();
  try {
    const { messageCount } = await runSqliteWorker('imessage:checkSetup', { dbPath: path });
    return { ok: true, dbPath: scrubHomePath(path), messageCount };
  } catch (err) {
    const fullDiskAccessRequired = await isFullDiskAccessError(err, path);
    return {
      ok: false,
      dbPath: scrubHomePath(path),
      error: scrubHomePath(err?.message || 'Failed to open chat.db'),
      fullDiskAccessRequired,
      ...(fullDiskAccessRequired
        ? await fullDiskAccessDetails()
        : { remediation: scrubHomePath(`Could not read ${path}: ${err?.message || 'unknown error'}`) }),
    };
  }
}

/** Read the recent iMessage inbox for the bridge without advancing the timeline cursor. */
export async function readRecentImessageInbox(limit) {
  const { messages } = await runSqliteWorker('imessage:readMessages', {
    dbPath: chatDbPath(),
    cursorRowid: 0,
    limit: Math.min(limit, SCAN_LIMIT),
    recentInbox: true,
  });
  return messages;
}

// Share the privacy lock with blocklist changes and purges, including the cursor write.
export const { getStatus, readSyncState, runSync } = createPeriodicSyncRunner({
  statePath: () => dataPath(STATE_FILE),
  cursorKey: 'cursorRowid',
  sync: doRunSync,
  withLock: withImessagePrivacyLock,
  loadStatus: async () => ({ config: await getImessageConfig() }),
});

async function doRunSync({ state, saveResult }) {
  const path = chatDbPath();
  let batch;
  try {
    batch = await runSqliteWorker('imessage:readMessages', {
      dbPath: path,
      cursorRowid: state.cursorRowid,
      limit: SCAN_LIMIT,
    });
  } catch (err) {
    const fullDiskAccessRequired = await isFullDiskAccessError(err, path);
    const error = scrubHomePath(err?.message || err);
    console.error(`❌ iMessage sync failed to open chat.db: ${error}`);
    return {
      ok: false,
      error,
      fullDiskAccessRequired,
      ...(fullDiskAccessRequired ? await fullDiskAccessDetails() : {}),
    };
  }

  const timezone = await getUserTimezone();
  const tribe = await import('./tribe.js');
  // Dynamic import avoids a circular static edge with imessageManage (which
  // pulls getStatus from this module for the manager stats endpoint) (#2413).
  const manage = await import('./imessageManage.js');

  const activityCandidates = imessageActivityCandidates(batch.messages);
  const touchpointCandidates = imessageTouchpointCandidates(batch.messages, timezone);

  // PortOS-side blocklist: skip spam handles before they land in the activity
  // store or Tribe touchpoint log. Apple's chat.db is never mutated. An
  // unreadable blocklist throws UNREADABLE_STORE (fail closed): ingesting with an
  // empty list would persist blocked handles and advance the cursor past them.
  const blocklist = await readBlocklist();
  const blockedKeys = new Set(blocklist.handles);
  const activityFiltered = manage.filterBlockedActivityCandidates(activityCandidates, blockedKeys);
  const touchpointFiltered = manage.filterBlockedTouchpointCandidates(touchpointCandidates, blockedKeys);

  // Persistence failures must NOT advance the cursor: the dedupe keys make
  // re-processing the batch on the next pass a harmless no-op, but skipping
  // past unpersisted messages loses them permanently (the cursor never revisits
  // a ROWID). Track failure and hold the cursor so the batch gets retried.
  let persistFailed = false;
  const activityResult = await recordEvents(activityFiltered.kept, { fromSync: true }).catch((err) => {
    console.error(`❌ iMessage activity record failed: ${scrubHomePath(err?.message || err)}`);
    persistFailed = true;
    return { recorded: 0, skipped: activityFiltered.kept.length };
  });
  const touchpointResult = await tribe.autoLogTouchpoints(touchpointFiltered.kept).catch((err) => {
    console.error(`❌ iMessage touchpoint log failed: ${scrubHomePath(err?.message || err)}`);
    persistFailed = true;
    return { created: 0, matched: 0 };
  });

  const nextCursor = persistFailed ? state.cursorRowid : batch.maxRowid;
  const result = {
    ok: !persistFailed,
    ...(persistFailed ? { error: 'Persistence failed — cursor held so the batch retries next sync' } : {}),
    scanned: batch.scanned,
    recorded: activityResult.recorded,
    blockedSkipped: activityFiltered.skipped,
    touchpointsCreated: touchpointResult.created,
    touchpointsMatched: touchpointResult.matched,
    decodeFailures: batch.decodeFailures,
    cursorRowid: nextCursor,
    // A full batch means older history remains beyond this pass — the caller
    // (UI toast / next scheduler tick) should run again to keep draining.
    hasMore: batch.scanned === SCAN_LIMIT,
  };
  await saveResult(result);
  console.log(`💬 iMessage sync: scanned ${result.scanned}, recorded ${result.recorded} event(s), blocked ${result.blockedSkipped}, ${result.touchpointsCreated} touchpoint(s), ${result.decodeFailures} decode-skip(s), cursor→${result.cursorRowid}${result.hasMore ? ' (more remaining)' : ''}${persistFailed ? ' — PERSIST FAILED, cursor held' : ''}`);
  return result;
}
