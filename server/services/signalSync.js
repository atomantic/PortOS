/**
 * Signal Desktop ingestion (#2154) — read the local Signal Desktop chat database
 * and feed both the Tribe touchpoint log and the machine-local human-activity
 * timeline (#2150), reusing the iMessage phone-matching path (#2151).
 *
 * Signal is the **highest-fragility source** in the activity-tracking design: its
 * chat DB is SQLCipher-encrypted and the key handling changes across Signal
 * versions. Everything here is built for **graceful degradation** — an unknown
 * schema, a missing key, or a failed decryption surfaces an actionable sync-status
 * error and NEVER crashes or retry-loops.
 *
 * Design constraints (#11149):
 *
 * - **Consistent snapshot.** Signal runs in WAL mode, so committed messages can
 *   live only in the WAL until the next checkpoint. The on-demand SQLCipher
 *   driver queries the live database in one read-only transaction and keeps
 *   decrypted data in memory. Key unwrap stays in server/lib/signalCrypto.js.
 *   The macOS keychain read shells to the system `security` CLI.
 * - **Fail closed.** If the driver cannot load or a query fails, sync reports
 *   the failure and holds the cursor.
 * - **Disappearing messages are never kept** (#25712): rows with an expire timer,
 *   view-once or erased flag are skipped, and copies stored by earlier versions
 *   are deleted once.
 * - **Machine-local.** The incremental cursor lives in a `data/` JSON file — the DB
 *   and its rowids are per-machine. Derived events land in the already-machine-local
 *   `human_activity_events` table (excluded from peer sync).
 * - **LLM-free + idempotent.** Deterministic identity matching via `tribeMatch`;
 *   every event/touchpoint carries a stable dedupe key (`signal:<messageId>`) so
 *   re-syncs are no-ops.
 * - **Off by default.** Enabled only from Settings → Signal — reading the chat DB
 *   and the keychain entry needs user intent.
 *
 * The pure mappers (instant conversion, candidate mapping) are exported and
 * unit-tested with fixtures — no real Signal DB required.
 */
import { chatActivityCandidate, chatTouchpointsByDay } from './messageBridges/chatActivity.js';
import { readBlocklist, filterBlockedMessages, handleKey, signalAci, signalChatKey, withSignalPrivacyLock, writeBlocklist } from './signalPrivacy.js';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { join } from 'node:path';

import { expandHome, dataPath, tryReadFile, safeJSONParse } from '../lib/fileUtils.js';
import { createPeriodicSyncRunner } from '../lib/periodicSync/periodicSyncRunner.js';
import { getUserTimezone } from './userTimezone.js';
import { identityFromHandle } from '../lib/tribeMatch.js';
import { decryptSafeStorageValue, isRawHexKey } from '../lib/signalCrypto.js';
import { shortSummary, recordEvents, deleteEventsByDedupeKey } from './humanActivity.js';
import { withConsistentSnapshot } from './signalSnapshot.js';
import { listAccounts } from './messageAccounts.js';
import { getSettings } from './settings.js';
import { ServerError } from '../lib/errorHandler.js';
import { scrubHomePath } from '../lib/homePath.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Default Signal Desktop locations on macOS. Overridable via env for tests /
// non-default layouts. `expandHome` resolves the leading `~/`.
const DEFAULT_SIGNAL_DIR = '~/Library/Application Support/Signal';
const CONFIG_REL = 'config.json';
const DB_REL = 'sql/db.sqlite';

// macOS keychain generic-password entry Electron safeStorage writes for Signal:
// service "<appName> Safe Storage", account "<appName>".
const KEYCHAIN_SERVICE = 'Signal Safe Storage';
const KEYCHAIN_ACCOUNT = 'Signal';

const STATE_FILE = 'signal-sync-state.json';

// Config defaults — surfaced via getSignalConfig(). Sync is OFF by default; the
// user opts in from Settings → Signal.
const DEFAULT_CONFIG = {
  enabled: false,
  intervalMinutes: 60,
};

// How many messages to pull per sync pass. Bounds memory + keeps a first sync on
// a huge history from blocking; the rowid cursor means the next pass resumes.
const SCAN_LIMIT = 5000;

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function signalDir() {
  return expandHome(process.env.SIGNAL_DIR || DEFAULT_SIGNAL_DIR);
}
function configPath() {
  return process.env.SIGNAL_CONFIG_PATH || join(signalDir(), CONFIG_REL);
}
function dbPath() {
  return process.env.SIGNAL_DB_PATH || join(signalDir(), DB_REL);
}

// ---------------------------------------------------------------------------
// Pure mappers (exported for unit tests — no DB, no filesystem, no side effects)
// ---------------------------------------------------------------------------

/**
 * Convert a Signal millisecond-epoch timestamp (`sent_at` / `received_at`) to a
 * JS Date, or `null` when unusable. Signal stores whole milliseconds since the
 * Unix epoch, so no Apple-epoch offset math is needed (unlike iMessage).
 */
export function signalTimestampToDate(value) {
  if (value == null) return null;
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Map a Signal message record to a `type` we ingest, or `null` to skip. Only
 * real person-to-person messages become activity — Signal's `messages.type`
 * also carries `call-history`, `group-v2-change`, `verified-change`, etc.
 */
export function signalActivityKind(type, isFromMe) {
  if (type === 'outgoing') return 'message.sent';
  if (type === 'incoming') return 'message.received';
  // Some rows omit `type` but set an explicit direction — fall back to that.
  if (!type && typeof isFromMe === 'boolean') return isFromMe ? 'message.sent' : 'message.received';
  return null;
}

/**
 * Map one normalized Signal message record to a human-activity candidate, or
 * `null`. `msg`: { messageId, rowid, at: Date, text, type, isFromMe,
 * conversationId, conversationName, handles: string[] (e164s) }.
 * Dedupe key is `signal:<messageId>` (one activity event per message).
 */
export function signalActivityCandidate(msg) {
  if (!msg?.messageId || !(msg.at instanceof Date) || Number.isNaN(msg.at.getTime())) return null;
  const kind = signalActivityKind(msg.type, msg.isFromMe);
  if (!kind) return null;
  const isFromMe = kind === 'message.sent';
  const participants = (msg.handles || [])
    .map(identityFromHandle)
    .filter((p) => p && (p.email || p.phone));
  const counterpart = isFromMe ? '' : (msg.handles?.[0] || '');
  return chatActivityCandidate({
    source: 'signal',
    outgoing: isFromMe,
    happenedAt: msg.at.toISOString(),
    title: msg.conversationName || counterpart || 'Signal',
    summary: shortSummary(msg.text || ''),
    participants,
    dedupeKey: `signal:${msg.messageId}`,
    handle: counterpart,
    metadata: {
      conversationId: msg.conversationId || null,
      rowid: msg.rowid ?? null,
    },
  });
}

export function signalActivityCandidates(messages = []) {
  return (messages || []).map(signalActivityCandidate).filter(Boolean);
}

/**
 * Group message records into Tribe touchpoint candidates — one per (conversation,
 * local day) so a busy thread logs a single daily touchpoint per matched person.
 * Mirrors `imessageTouchpointCandidates`. Dedupe key is
 * `signal:<conversationId>:<localDay>` (mirrors the `imsg:`/`msg:` convention).
 */
export function signalTouchpointCandidates(messages = [], timezone) {
  return chatTouchpointsByDay(messages, timezone, {
    conversationId: msg => signalActivityKind(msg.type, msg.isFromMe) ? msg.conversationId : null,
    title: msg => msg.conversationName,
    handles: msg => msg.handles,
    candidate: ({ id, day, at, title, identities }) => ({
      identities,
      source: 'signal',
      happenedAt: at.toISOString(),
      channel: 'Signal',
      summary: title || 'Signal conversation',
      dedupeKey: `signal:${id}:${day}`,
      metadata: { conversationId: id, day },
    }),
  });
}

// ---------------------------------------------------------------------------
// Config + machine-local cursor state
// ---------------------------------------------------------------------------

export async function getSignalConfig() {
  const settings = await getSettings().catch(() => ({}));
  const c = settings?.signal || {};
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : DEFAULT_CONFIG.enabled,
    intervalMinutes: Number.isFinite(c.intervalMinutes) && c.intervalMinutes >= 1
      ? Math.floor(c.intervalMinutes)
      : DEFAULT_CONFIG.intervalMinutes,
  };
}

// ---------------------------------------------------------------------------
// Key retrieval (side-effecting: reads config.json + shells to the keychain).
// Runs outside the request lifecycle, so try/catch is sanctioned — a native
// error must not crash the process; we return a structured report instead.
// ---------------------------------------------------------------------------

// Read the "Signal Safe Storage" keychain password via the system `security`
// CLI (execFile — no shell, no injection surface). Returns the password string
// or throws (caller maps to a graceful report).
async function readKeychainPassword() {
  if (process.env.SIGNAL_KEYCHAIN_PASSWORD) return process.env.SIGNAL_KEYCHAIN_PASSWORD; // test hook
  const { stdout } = await execFileAsync('security', [
    'find-generic-password', '-w', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT,
  ], { timeout: 15000 });
  const pw = String(stdout || '').replace(/\n$/, '');
  if (!pw) throw new Error('Keychain returned an empty Signal Safe Storage password');
  return pw;
}

/**
 * Resolve the SQLCipher DB key (64-hex-char string) from Signal's config.json.
 * Handles both the legacy plaintext `key` and the modern safeStorage-wrapped
 * `encryptedKey` (Signal ≥6.2). Returns `{ ok, key }` or `{ ok:false, error,
 * remediation }` — never throws.
 */
export async function resolveDbKey() {
  const cfgPath = configPath();
  const raw = await tryReadFile(cfgPath);
  if (raw == null) {
    return {
      ok: false,
      error: `Signal config not found at ${scrubHomePath(cfgPath)}`,
      remediation: 'Signal Desktop does not appear to be installed for this user (no config.json).',
    };
  }
  const cfg = safeJSONParse(raw, null, { allowArray: false });
  if (!cfg || typeof cfg !== 'object') {
    return { ok: false, error: `Could not parse ${scrubHomePath(cfgPath)}`, remediation: 'Signal config.json is malformed.' };
  }

  // Legacy plaintext key.
  if (typeof cfg.key === 'string' && cfg.key.trim()) {
    const key = cfg.key.trim();
    if (!isRawHexKey(key)) {
      return { ok: false, error: 'Signal config.json `key` is not a 64-hex-char SQLCipher key', remediation: 'Unrecognized Signal key format — this Signal version is not yet supported.' };
    }
    return { ok: true, key, source: 'plaintext' };
  }

  // Modern safeStorage-wrapped key.
  if (typeof cfg.encryptedKey === 'string' && cfg.encryptedKey.trim()) {
    let password;
    try {
      password = await readKeychainPassword();
    } catch (err) {
      return {
        ok: false,
        error: `Could not read the Signal Safe Storage keychain entry: ${err?.message || err}`,
        remediation: 'Grant the process running PortOS access to the "Signal Safe Storage" keychain item (approve the keychain prompt), then retry. On PM2, the daemon must run under your login session.',
      };
    }
    const encrypted = Buffer.from(cfg.encryptedKey.trim(), 'hex');
    const decrypted = decryptSafeStorageValue(encrypted, password);
    if (!decrypted.ok) {
      return { ok: false, error: `Signal key unwrap failed: ${decrypted.error}`, remediation: 'Signal key decryption failed — the keychain password may be wrong or this Signal version uses an unsupported scheme.' };
    }
    const key = decrypted.plaintext.toString('utf8').trim();
    if (!isRawHexKey(key)) {
      return { ok: false, error: 'Unwrapped Signal key is not a 64-hex-char SQLCipher key', remediation: 'Unrecognized Signal key format — this Signal version is not yet supported.' };
    }
    return { ok: true, key, source: 'safeStorage' };
  }

  return { ok: false, error: 'Signal config.json has neither `key` nor `encryptedKey`', remediation: 'This Signal version stores its key in an unsupported way.' };
}

// ---------------------------------------------------------------------------
// DB access — read-only SQLCipher transaction over the live database and WAL.
// ---------------------------------------------------------------------------

async function readSignalDb(path, key, readFn) {
  const snapshot = await withConsistentSnapshot(path, key, (db) => {
    const schema = verifySchema(db);
    if (!schema.ok) {
      return { ...schema, remediation: 'This Signal database schema is not yet supported.' };
    }
    return { ok: true, ...readFn(db) };
  });
  return snapshot.ok ? snapshot.value : snapshot;
}

// Confirm the decrypted DB carries the Signal schema we understand. On an
// unexpected shape return a structured error so the UI reports "unsupported
// version" instead of throwing mid-query.
function verifySchema(db) {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('messages', 'conversations')").all().map((r) => r.name),
  );
  for (const t of ['messages', 'conversations']) {
    if (!tables.has(t)) return { ok: false, error: `Signal schema missing expected table "${t}"` };
  }
  const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map((r) => r.name));
  for (const c of ['id', 'conversationId', 'type', 'sent_at', 'received_at', 'body']) {
    if (!cols.has(c)) return { ok: false, error: `Signal "messages" table missing expected column "${c}"` };
  }
  return { ok: true };
}

// Signal's conversation UUID is local. The service ID is stored separately,
// and older Desktop schemas can expose it under legacy UUID fields.
function readConversations(db) {
  const cols = new Set(db.prepare('PRAGMA table_xinfo(conversations)').all().map(row => row.name));
  const serviceId = cols.has('serviceId') ? 'serviceId'
    : cols.has('json') ? "CASE WHEN json_valid(json) THEN COALESCE(json_extract(json, '$.serviceId'), json_extract(json, '$.uuid')) END"
      : cols.has('uuid') ? 'uuid' : 'NULL';
  const groupId = cols.has('groupId') ? 'groupId'
    : cols.has('json') ? "CASE WHEN json_valid(json) THEN json_extract(json, '$.groupId') END" : 'NULL';
  return db.prepare(`SELECT id, e164, name, profileName, ${serviceId} AS service_id, ${groupId} AS group_id FROM conversations`).all()
    .filter(row => row.id)
    .map(row => ({
      id: row.id,
      e164: row.e164 || '',
      name: row.name || row.profileName || '',
      aliases: [
        row.e164 && handleKey(row.e164),
        signalAci(row.service_id),
        /^[\da-z+/]{43}=$/i.test(row.group_id) && `group:${row.group_id}`,
      ].filter(Boolean),
    }));
}

export async function resolveSignalConversationAliases(ids) {
  if (!ids.length) return {};
  if (!(await getSignalConfig()).enabled) return null;
  const key = await resolveDbKey();
  if (!key.ok) return null;
  const snapshot = await readSignalDb(dbPath(), key.key, db => ({ conversations: readConversations(db) }));
  if (!snapshot.ok) return null;
  const byKey = new Map();
  for (const { id, aliases } of snapshot.conversations) {
    const keys = [id, ...aliases].map(signalChatKey);
    for (const key of keys) {
      const related = byKey.get(key) ?? new Set();
      for (const candidate of keys) related.add(candidate);
      byKey.set(key, related);
    }
  }
  return Object.fromEntries(ids.map(id => {
    const key = signalChatKey(id);
    return [id, [...(byKey.get(key) ?? [])].filter(candidate => candidate !== key)];
  }));
}

/** Backfill UUID-only exclusions on first bridge use after an upgrade. Caller holds the privacy lock. */
export async function readSignalBridgeBlocklist() {
  const current = await readBlocklist();
  const missing = current.conversationIds.filter(id => !Object.hasOwn(current.conversationAliases, id));
  if (!missing.length) return { blocklist: current, backfilled: false };
  const resolved = await resolveSignalConversationAliases(missing);
  if (!resolved) return { blocklist: current, backfilled: false };
  const blocklist = await writeBlocklist({
    ...current, conversationAliases: { ...current.conversationAliases, ...resolved },
  }, current.updatedAt);
  return { blocklist, backfilled: true };
}

// Columns marking a message its sender wants gone: disappearing timer, view-once, deleted.
const EPHEMERAL_COLUMNS = ['expireTimer', 'isViewOnce', 'isErased'];

// The subset of `wanted` that the Signal schema actually has.
function ephemeralColumns(db, wanted = EPHEMERAL_COLUMNS) {
  const cols = new Set(db.prepare('PRAGMA table_xinfo(messages)').all().map(row => row.name));
  return wanted.filter(column => cols.has(column));
}

/** True when a Signal `messages` row carries a disappearing timer, view-once or erased flag. */
export const isEphemeralSignalRow = row => EPHEMERAL_COLUMNS.some(column => Number(row?.[column]) > 0);

// Ids of rows still in Signal's database with one of `wanted` flags set, or `null` when the schema has none of them.
function readEphemeralIds(db, wanted) {
  const columns = ephemeralColumns(db, wanted);
  if (!columns.length) return null;
  return db.prepare(`SELECT id FROM messages WHERE ${columns.map(column => `${column} > 0`).join(' OR ')}`)
    .all().map(row => row.id).filter(Boolean);
}

// Read normalized messages plus the highest cursor, including rows skipped by policy.
function readMessages(db, cursorRowid, limit) {
  const flags = ephemeralColumns(db);
  const convById = new Map(readConversations(db).map(row => [row.id, row]));

  const rows = db.prepare(
    `SELECT m.rowid AS rowid, m.id AS id, m.conversationId AS conversation_id,
            m.type AS type, m.sent_at AS sent_at, m.received_at AS received_at, m.body AS body
            ${flags.map(column => `, m.${column} AS ${column}`).join('')}
       FROM messages m
      WHERE m.rowid > ?
      ORDER BY m.rowid ASC
      LIMIT ?`,
  ).all(cursorRowid, limit);

  let maxRowid = cursorRowid;
  const messages = [];
  for (const row of rows) {
    const rowid = Number(row.rowid);
    if (rowid > maxRowid) maxRowid = rowid;
    if (isEphemeralSignalRow(row)) continue;
    const at = signalTimestampToDate(row.sent_at) || signalTimestampToDate(row.received_at);
    if (!at) continue;
    const conv = row.conversation_id ? convById.get(row.conversation_id) : null;
    const handles = conv?.e164 ? [conv.e164] : [];
    messages.push({
      messageId: row.id,
      rowid,
      at,
      text: row.body || '',
      type: row.type || '',
      conversationId: row.conversation_id || null,
      conversationName: conv?.name || '',
      aliases: conv?.aliases,
      handles,
    });
  }
  return { messages, maxRowid, scanned: rows.length };
}

/**
 * Attempt to resolve the key + open the decrypted DB and probe the schema.
 * Returns a structured report — never throws — so the setup-check route can
 * render an actionable error (missing install, key failure, unsupported schema).
 */
export async function checkSetup() {
  const config = await getSignalConfig();
  if (config.enabled !== true) return { enabled: false };

  const keyResult = await resolveDbKey();
  if (!keyResult.ok) {
    return { ok: false, dbPath: scrubHomePath(dbPath()), error: keyResult.error, remediation: keyResult.remediation };
  }
  const path = dbPath();
  const result = await readSignalDb(path, keyResult.key, (db) => {
    const row = db.prepare('SELECT COUNT(*) AS n FROM messages').get();
    return { keySource: keyResult.source, messageCount: Number(row?.n || 0) };
  });
  return { ...result, dbPath: scrubHomePath(path), error: scrubHomePath(result.error) };
}

/**
 * Run one incremental sync pass: resolve the key, read new
 * messages after the stored rowid cursor, record activity events + Tribe
 * touchpoints, and advance the cursor. Returns a summary. Safe to call repeatedly
 * — dedupe keys make re-ingestion a no-op. Runs outside the request lifecycle
 * (scheduler / explicit endpoint), so every failure is try/catch-guarded and
 * returns an error report instead of throwing. Disabled sync rejects with
 * SIGNAL_DISABLED before reading Signal files or the keychain.
 */
export async function runSync() {
  const config = await getSignalConfig();
  if (config.enabled !== true) {
    throw new ServerError('Enable Signal sync in Settings before syncing.', { status: 409, code: 'SIGNAL_DISABLED' });
  }
  return runner.runSync();
}

const runner = createPeriodicSyncRunner({
  statePath: () => dataPath(STATE_FILE),
  cursorKey: 'cursorRowid',
  sync: doRunSync,
  withLock: withSignalPrivacyLock,
  loadStatus: async () => {
    const [config, liveSince] = await Promise.all([getSignalConfig(), getSignalLiveSince()]);
    return { config, liveSince };
  },
});
export const { getStatus, readSyncState } = runner;

async function doRunSync({ state, saveResult }) {
  const keyResult = await resolveDbKey();
  if (!keyResult.ok) {
    const error = scrubHomePath(keyResult.error);
    console.error(`❌ Signal sync: ${error}`);
    return { ok: false, error, remediation: keyResult.remediation };
  }

  // One-time cleanup of copies stored before flagged rows were skipped; the flag lives in the state file.
  // Later syncs only revisit erased rows: a message can be erased after its row is already below the cursor.
  let ephemeralPurged = state.lastResult?.ephemeralPurged === true;
  const batch = await readSignalDb(dbPath(), keyResult.key, (db) => ({
    ...readMessages(db, state.cursorRowid, SCAN_LIMIT),
    ephemeralIds: readEphemeralIds(db, ephemeralPurged ? ['isErased'] : EPHEMERAL_COLUMNS),
  }));
  if (!batch.ok) {
    const error = scrubHomePath(batch.error);
    console.error(`❌ Signal sync: ${error}`);
    return { ...batch, error };
  }

  // A failure leaves the flag unset so the next sync retries; ordinary ingestion continues.
  // Deleting an event that is already gone is a no-op, so the erased list can be sent on every sync.
  if (batch.ephemeralIds) {
    await deleteEventsByDedupeKey('signal', batch.ephemeralIds.map(id => `signal:${id}`))
      .then(() => { ephemeralPurged = true; })
      .catch(err => console.error(`❌ Signal disappearing-message cleanup failed, retrying next sync: ${scrubHomePath(err?.message || err)}`));
  }

  const timezone = await getUserTimezone();
  const tribe = await import('./tribe.js');

  const [blocklist, liveSince] = await Promise.all([readBlocklist(), getSignalLiveSince()]);
  const desktopMessages = liveSince ? batch.messages.filter(message => message.at < new Date(liveSince)) : batch.messages;
  const allowedMessages = filterBlockedMessages(desktopMessages, blocklist);
  const activityCandidates = signalActivityCandidates(allowedMessages);
  const touchpointCandidates = signalTouchpointCandidates(allowedMessages, timezone);

  // Persistence failures must NOT advance the cursor: the dedupe keys make
  // re-processing the batch a harmless no-op, but skipping past unpersisted
  // messages loses them permanently. Hold the cursor so the batch retries.
  let persistFailed = false;
  const activityResult = await recordEvents(activityCandidates, { fromSync: true }).catch((err) => {
    console.error(`❌ Signal activity record failed: ${scrubHomePath(err?.message || err)}`);
    persistFailed = true;
    return { recorded: 0, skipped: activityCandidates.length };
  });
  const touchpointResult = await tribe.autoLogTouchpoints(touchpointCandidates).catch((err) => {
    console.error(`❌ Signal touchpoint log failed: ${scrubHomePath(err?.message || err)}`);
    persistFailed = true;
    return { created: 0, matched: 0 };
  });

  const nextCursor = persistFailed ? state.cursorRowid : batch.maxRowid;
  const result = {
    ok: !persistFailed,
    ...(persistFailed ? { error: 'Persistence failed — cursor held so the batch retries next sync' } : {}),
    scanned: batch.scanned,
    recorded: activityResult.recorded,
    touchpointsCreated: touchpointResult.created,
    touchpointsMatched: touchpointResult.matched,
    cursorRowid: nextCursor,
    keySource: keyResult.source,
    hasMore: batch.scanned === SCAN_LIMIT,
    ephemeralPurged,
  };
  await saveResult(result);
  console.log(`🔒 Signal sync: scanned ${result.scanned}, recorded ${result.recorded} event(s), ${result.touchpointsCreated} touchpoint(s), cursor→${result.cursorRowid}${result.hasMore ? ' (more remaining)' : ''}${persistFailed ? ' — PERSIST FAILED, cursor held' : ''}`);
  return result;
}

// The Desktop database is machine-local, and the earliest paired bridge owns
// the live window for this install. Disabling or disconnecting it is not unpairing.
export async function getSignalLiveSince() {
  const pairedTimes = (await listAccounts())
    .filter(account => account.type === 'signal' && account.bridge?.paired)
    .map(account => Date.parse(account.bridge.pairedAt))
    .filter(Number.isFinite);
  return pairedTimes.length ? new Date(Math.min(...pairedTimes)).toISOString() : null;
}
