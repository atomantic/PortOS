import { messageIngestionIdentity } from '../lib/messageBrowserIdentity.js';
import { MESSAGE_ACCOUNT_TYPES } from '../lib/messageTransport.js';
/**
 * Human Activity timeline (#2150) — unified, machine-local event store.
 *
 * All ingestion sources (message/calendar syncs today; iMessage, Spotify,
 * YouTube, Signal in later phases) write normalized events into the
 * `human_activity_events` Postgres table via `recordEvents()`. The store is:
 *
 * - **Idempotent.** Every event carries a stable `dedupeKey`; the unique
 *   `(source, dedupe_key)` index makes re-syncs no-ops. A YouTube Takeout import
 *   can refine a day-only watch with the exact time once.
 * - **Privacy-preserving.** Events store metadata + a SHORT summary line only —
 *   full message bodies stay in the per-source caches (`data/messages/cache/`,
 *   chat.db, …). `metadata` carries pointers (threadId / externalId / account) back
 *   to the source so a consumer can rehydrate the full body on demand.
 * - **Machine-local.** Coupled to per-machine accounts and OS databases; NOT
 *   federated (ADR docs/decisions/2026-06-26-tribe-and-universe-runs-local.md,
 *   guarded in sharing/peerSync.test.js). Derived summaries federate via existing
 *   rails (Brain journals, digital-twin), not the raw events.
 *
 * Ingestion is LLM-free and deterministic; identity matching reuses the tribe
 * email/handle index. No AI-provider calls happen here.
 */
import { v4 as uuidv4 } from '../lib/uuid.js';
import { afterTransactionCommitOnce, ensureSchema, query, withTransaction } from '../lib/db.js';
import { buildCalendarSubcalendarClause, normalizeFilterIds, normalizeIdentifier } from '../lib/tribeMatch.js';
import { getLocalParts, localDayRangeUtc, todayInTimezone, resolveEventInstant, resolveCalendarInstant } from '../lib/timezone.js';
import { getUserTimezone } from './userTimezone.js';
import { toPgJson } from '../lib/pgJson.js';
import { emitToOperators } from './socketIo.js';
import { invalidateUnansweredThreadsCache } from './tribe/outreachCache.js';
import { ServerError } from '../lib/http/serverError.js';
import { cleanMessageId } from '../lib/emailMessageId.js';
import { gmailApiThreadIdFromThrid } from '../lib/gmailThreadKey.js';

export { localDayRangeUtc };

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests — no DB, no side effects).
// ---------------------------------------------------------------------------

// Collapse whitespace and clamp to a short single line. Guards the privacy
// contract: we keep a preview, never the full body.
export function shortSummary(text, max = 160) {
  if (!text) return '';
  const line = String(text).replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

// A stable local-day key (YYYY-MM-DD) for a timestamp in the user's timezone.
// Using the UTC day would split one local evening across two days whenever an
// event straddles UTC midnight (common in the Americas).
export function localDayKey(when, timezone) {
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  const p = getLocalParts(d, timezone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

// Normalize a participant to { name, email, phone, personId } — trimmed, empty
// fields dropped. Accepts a bare email string or a { name, email, phone } object.
export function normalizeParticipant(p) {
  if (!p) return null;
  const raw = typeof p === 'string' ? { email: p } : p;
  const out = {};
  if (raw.name) out.name = String(raw.name).trim();
  if (raw.email) out.email = String(raw.email).trim().toLowerCase();
  if (raw.phone) out.phone = String(raw.phone).trim();
  if (raw.personId) out.personId = String(raw.personId);
  return out.name || out.email || out.phone || out.personId ? out : null;
}

export function normalizeParticipants(list) {
  if (!Array.isArray(list)) return [];
  return list.map(normalizeParticipant).filter(Boolean);
}

// Normalize a raw ingestion candidate into the DB row shape, or null if it's
// missing a required field (source / kind / happened_at / dedupeKey). A candidate
// may supply its own id (stable across re-derivations) or get a fresh uuid.
export function normalizeCandidate(candidate) {
  if (!candidate) return null;
  const source = String(candidate.source || '').trim();
  const kind = String(candidate.kind || '').trim();
  const dedupeKey = String(candidate.dedupeKey ?? candidate.dedupe_key ?? '').trim();
  const when = candidate.happenedAt ?? candidate.happened_at;
  const happenedAt = when ? new Date(when) : null;
  if (!source || !kind || !dedupeKey || !happenedAt || Number.isNaN(happenedAt.getTime())) {
    return null;
  }
  const durationRaw = candidate.durationS ?? candidate.duration_s;
  const durationS = Number.isFinite(Number(durationRaw)) ? Math.round(Number(durationRaw)) : null;
  return {
    id: candidate.id || uuidv4(),
    source,
    accountId: candidate.accountId ?? candidate.account_id ?? null,
    kind,
    happenedAt: happenedAt.toISOString(),
    durationS,
    title: candidate.title ? shortSummary(candidate.title, 300) : null,
    summary: candidate.summary ? shortSummary(candidate.summary) : null,
    url: candidate.url || null,
    participants: normalizeParticipants(candidate.participants),
    metadata: candidate.metadata && typeof candidate.metadata === 'object' ? candidate.metadata : {},
    dedupeKey,
  };
}

// Bucket events into a 24-slot local-hour histogram: [{ hour, count }].
export function hourlyHistogram(events, timezone) {
  const counts = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  for (const ev of events || []) {
    const d = new Date(ev.happenedAt ?? ev.happened_at);
    if (Number.isNaN(d.getTime())) continue;
    const { hour } = getLocalParts(d, timezone);
    if (hour >= 0 && hour < 24) counts[hour].count += 1;
  }
  return counts;
}

// Tally events by source and by kind: { bySource: {…}, byKind: {…}, total }.
export function summarizeCounts(events) {
  const bySource = {};
  const byKind = {};
  for (const ev of events || []) {
    const source = ev.source || 'unknown';
    const kind = ev.kind || 'unknown';
    bySource[source] = (bySource[source] || 0) + 1;
    byKind[kind] = (byKind[kind] || 0) + 1;
  }
  return { bySource, byKind, total: (events || []).length };
}

// ---------------------------------------------------------------------------
// Ingestion mappers (pure — turn source-specific records into candidates).
// Kept here so the sync-hook glue in messageSync.js / calendarSync.js stays a
// thin `.catch()`-guarded call, and so mapping is unit-testable without a DB.
// ---------------------------------------------------------------------------

function participantEmail(p) {
  if (!p) return '';
  return normalizeIdentifier(typeof p === 'string' ? p : p.email);
}

// Lowercase + trim + dedupe a list of email addresses, dropping empties. Shares
// `normalizeIdentifier` with the Tribe matcher so owner-address comparison here
// can't drift from the identity matching that consumes these events.
export function normalizeEmailList(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(normalizeIdentifier).filter(Boolean))];
}

// Map an account's cached messages to activity candidates. Direction (sent vs
// received) is derived deterministically from the sender vs the account owner.
export function messageActivityCandidates(account, messages = []) {
  const selfEmail = String(account?.email || '').trim().toLowerCase();
  // Owner-address set: the primary account email PLUS every Gmail "send-as" alias
  // (#2831). A received 1:1 message delivered to an alias (not account.email) would
  // otherwise keep the alias as a second participant, making the thread look like a
  // group and suppressing its Tribe-outreach nudge. Aliases are refreshed on sync
  // (messageGmailSync → messageAccounts.sendAsAliases); absent/failed fetch leaves the
  // set as just the primary email, i.e. today's behavior.
  const ownerEmails = new Set(
    normalizeEmailList([selfEmail, ...(Array.isArray(account?.sendAsAliases) ? account.sendAsAliases : [])])
  );
  const source = account?.type || 'message';
  const accountId = account?.id || null;
  const out = [];
  for (const message of messages || []) {
    const when = message?.date || message?.happenedAt;
    if (!when) continue;
    const externalId = message.activityIdentity || messageIngestionIdentity(message);
    if (!externalId) continue;
    const fromEmail = participantEmail(message.from);
    // Direction: prefer Gmail's authoritative SENT label when the provider supplies
    // labels — it correctly marks mail sent from a "send-as" alias (where From ≠
    // account.email), which a bare From-vs-owner match would misclassify as received
    // and so never cancel its inbound in outreach detection (#2796). Sources without
    // labels (Outlook/other) fall back to matching the sender against the owner.
    const labels = Array.isArray(message.labels) ? message.labels : null;
    const sent = labels
      ? labels.includes('SENT')
      : (Boolean(selfEmail) && fromEmail === selfEmail);
    const participants = normalizeParticipants([
      message.from,
      ...(message.to || []),
      ...(message.cc || []),
    ]).filter((p) => !(p.email && ownerEmails.has(p.email)));
    // Gmail mail with an RFC-822 Message-ID takes the Takeout importer's key
    // (#15308) so a live row and an mbox row for one email collide on
    // (source, dedupe_key). The candidate names the per-account key it replaces,
    // and recordEvents retires that row atomically with the insert.
    const legacyKey = `msg:${accountId || 'x'}:${externalId}`;
    const rfcMessageId = source === 'gmail' ? cleanMessageId(message.rfcMessageId) : '';
    out.push({
      source,
      accountId,
      kind: sent ? 'message.sent' : 'message.received',
      happenedAt: when,
      title: message.subject || '(no subject)',
      summary: shortSummary(message.bodyText || message.snippet || ''),
      participants,
      dedupeKey: rfcMessageId ? `gmail:${rfcMessageId}` : legacyKey,
      ...(rfcMessageId ? { supersedesDedupeKey: legacyKey } : {}),
      metadata: {
        threadId: message.threadId || null,
        externalId,
        ...(rfcMessageId ? { rfcMessageId } : {}),
        channel: source,
        // The counterpart handle for a RECEIVED message is the sender's email —
        // set it so `enrichActivityEvent` (which resolves the top-level personId
        // from `metadata.handle`) can tag the Tribe sender, exactly as the iMessage
        // mapper does. Without this, email inbound never resolves to a person and
        // Tribe-outreach detection (#2796) drops every Gmail thread. Sent turns
        // carry no counterpart handle (mirrors iMessage); email threads group by
        // `threadId`, so handle is never the grouping key here.
        handle: sent ? null : (fromEmail || null),
      },
    });
  }
  return out;
}

// Owner addresses present in `next` but not in `previous` — the aliases an
// account just LEARNED (#2855). Only these can appear as a stale participant on
// already-stored rows, so the backfill repairs exactly this set; a removed alias
// needs no repair, and an unchanged set means there is nothing to do (which keeps
// every routine sync from re-UPDATEing the whole table). Lowercased + deduped so
// a casing-only refresh doesn't read as a change.
export function newlyLearnedAliases(previous, next) {
  const before = new Set(normalizeEmailList(previous));
  return normalizeEmailList(next).filter((e) => !before.has(e));
}

// Re-exported so calendar and message importers keep their existing import.
// The implementation lives in lib/timezone.js (the agenda read path uses it too).
export { resolveEventInstant };

// Map calendar events to activity candidates. Only events that have already
// happened (end/start <= now) and weren't declined/cancelled count as activity,
// mirroring the tribe touchpoint gate. `timezone` (the user's configured IANA
// zone) anchors offset-less/all-day values; without it they fall back to
// `new Date()` semantics.
export function calendarActivityCandidates(account, events = [], now = Date.now(), timezone = null) {
  const accountId = account?.id || null;
  const out = [];
  for (const event of events || []) {
    if (event?.isCancelled || event?.myStatus === 'declined') continue;
    // All-day midnights are floating dates, including Outlook's `Z`-stamped ones.
    const at = (value) => resolveCalendarInstant(value, timezone, event?.isAllDay === true);
    const startedAt = at(event.startTime) || at(event.endTime);
    if (!startedAt) continue;
    const completedAt = at(event.endTime) || startedAt;
    if (completedAt.getTime() > now) continue; // not finished yet
    const eventKey = event.externalId || event.id;
    if (!eventKey) continue;
    const start = at(event.startTime)?.getTime();
    const end = at(event.endTime)?.getTime();
    const durationS = Number.isFinite(start) && Number.isFinite(end) && end > start
      ? Math.round((end - start) / 1000)
      : null;
    out.push({
      source: 'calendar',
      accountId,
      kind: 'calendar.event',
      happenedAt: startedAt.toISOString(),
      durationS,
      title: event.title || '(untitled event)',
      summary: shortSummary(event.location || event.description || ''),
      participants: normalizeParticipants([event.organizer, ...(event.attendees || [])].filter(Boolean)),
      dedupeKey: `cal:${accountId || 'x'}:${eventKey}`,
      metadata: {
        externalId: eventKey,
        location: event.location || null,
        startTime: event.startTime || null,
        endTime: event.endTime || null,
        subcalendarId: event.subcalendarId || null,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// DB access.
// ---------------------------------------------------------------------------

let schemaReady = false;
async function ensureReady() {
  if (schemaReady) return;
  await ensureSchema();
  schemaReady = true;
}

function rowToEvent(row) {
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

// Idempotently persist a batch of activity candidates. Returns
// { recorded, skipped } where `recorded` counts inserts plus any watch refined
// by a Takeout import, and `skipped` counts duplicates and invalid candidates.
//
// A candidate may carry `supersedesDedupeKey`: the key an earlier version of the
// same ingester wrote for this event (#15308). See `recordRekeyedChunk`.
// The unanswered-thread detection is cached, so drop it with every timeline
// change or the Care Queue's re-read would be served the pre-change verdict.
// Inside a caller's transaction, wait for COMMIT so a re-read sees the change.
function notifyTimelineChanged(client) {
  const notify = () => {
    invalidateUnansweredThreadsCache();
    emitToOperators('timeline:changed', {});
  };
  if (client) afterTransactionCommitOnce(client, 'timeline:changed', notify);
  else notify();
}

export async function recordEvents(candidates = [], { refineYoutubeWatches = false } = {}) {
  const entries = [];
  // Takeout can contain multiple watches of one video on the same day. Keep
  // the first candidate for each key: a Postgres upsert may target a row once.
  const seen = refineYoutubeWatches ? new Set() : null;
  for (const candidate of candidates || []) {
    const row = normalizeCandidate(candidate);
    if (!row) continue;
    if (seen) {
      const key = `${row.source}\u0000${row.dedupeKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const legacyKey = String(candidate.supersedesDedupeKey ?? '').trim();
    entries.push({
      row,
      legacyKey: legacyKey && legacyKey !== row.dedupeKey ? legacyKey : null,
      previousGmailFallbackKey: candidate.previousGmailFallbackKey,
    });
  }
  if (entries.length === 0) return { recorded: 0, skipped: (candidates || []).length };
  await ensureReady();

  // Chunk the multi-row insert so a large batch (the message hook passes the full
  // capped cache each sync) can't exceed Postgres's 65535-param-per-statement
  // limit — 12 params/row, so a 500-row chunk stays well under it. Each chunk
  // commits on its own, so one failing chunk never discards the others.
  const CHUNK = 500;
  let recorded = 0;
  for (let start = 0; start < entries.length; start += CHUNK) {
    const chunk = entries.slice(start, start + CHUNK);
    const rekey = chunk.some((e) => e.legacyKey);
    const checkGmailFallbacks = chunk.some((e) => e.previousGmailFallbackKey);
    if (rekey || checkGmailFallbacks) {
      recorded += await withTransaction(async (client) => {
        const pending = checkGmailFallbacks ? await excludeRecordedGmailFallbacks(client, chunk) : chunk;
        return rekey
          ? recordRekeyedChunk(client, pending)
          : insertActivityChunk(pending.map((e) => e.row), client.query.bind(client), refineYoutubeWatches);
      });
    } else {
      recorded += await insertActivityChunk(chunk.map((e) => e.row), query, refineYoutubeWatches);
    }
  }
  const skipped = (candidates || []).length - recorded;
  if (recorded > 0) {
    console.log(`🗓️  Recorded ${recorded} activity event(s) (${skipped} skipped as duplicate/invalid)`);
    // One emit per batch (all chunks committed), not per row.
    notifyTimelineChanged();
  }
  return { recorded, skipped };
}

// Keep historical unscoped rows in place. They are evidence of a duplicate
// only when their saved Takeout header proves the same Gmail thread.
async function excludeRecordedGmailFallbacks(client, entries) {
  const { rows } = await client.query(
    `SELECT dedupe_key, metadata->>'threadId' AS thread_id FROM human_activity_events
      WHERE source = 'gmail' AND account_id IS NULL AND metadata->>'messageId' IS NULL
        AND dedupe_key = ANY($1::text[])
      FOR SHARE`,
    [entries.map((e) => e.previousGmailFallbackKey)],
  );
  const byKey = new Map(rows.map((r) => [r.dedupe_key, gmailApiThreadIdFromThrid(r.thread_id)]));
  return entries.filter(({ row, previousGmailFallbackKey }) => {
    const storedThread = byKey.get(previousGmailFallbackKey);
    return !storedThread || storedThread !== gmailApiThreadIdFromThrid(row.metadata.threadId);
  });
}

// Move a chunk's events off their superseded keys inside one transaction, so a
// crash between the delete and the insert cannot lose an event. The new key is
// adopted only when no row holds it or the holder is account-less (a Takeout
// import) or this same account; when ANOTHER account already holds it (one
// email delivered to two connected mailboxes), this account keeps its own
// per-account row. Otherwise its event would ride on the other account's row
// and vanish when that account is erased. The legacy row is deleted only after
// the insert, against the holder actually present then.
async function recordRekeyedChunk(client, entries) {
  const rekeyed = entries.filter((e) => e.legacyKey);
  const execute = client.query.bind(client);
  // Insert first so a concurrent import or sync that won the unique key is
  // visible to the next statement under READ COMMITTED.
  let inserted = await insertActivityChunk(entries.map((e) => e.row), execute);
  const { rows: holders } = await client.query(
    `SELECT e.source, e.dedupe_key, e.account_id FROM human_activity_events e
       JOIN unnest($1::text[], $2::text[], $3::text[]) AS k(source, dedupe_key, account_id)
         ON e.source = k.source AND e.dedupe_key = k.dedupe_key
      WHERE e.account_id IS DISTINCT FROM k.account_id
      ORDER BY e.source, e.dedupe_key FOR UPDATE OF e`,
    [rekeyed.map((e) => e.row.source), rekeyed.map((e) => e.row.dedupeKey), rekeyed.map((e) => e.row.accountId)],
  );
  const holderAccount = new Map(holders.map((h) => [`${h.source}\u0000${h.dedupe_key}`, h.account_id]));
  const promotions = [];
  const fallbacks = [];
  for (const e of rekeyed) {
    const { row } = e;
    const key = `${row.source}\u0000${row.dedupeKey}`;
    const holder = holderAccount.get(key);
    if (holder === null && row.source === 'gmail' && row.accountId && row.dedupeKey === `gmail:${row.metadata.rfcMessageId}`) {
      promotions.push(row);
      holderAccount.set(key, row.accountId);
    } else if (holder != null && holder !== row.accountId) {
      fallbacks.push({ ...row, dedupeKey: e.legacyKey });
      e.legacyKey = null;
    }
  }
  if (promotions.length) {
    // Keep the Timeline row id while adopting the provider's direction,
    // timestamp, normalized participants and mailbox-specific thread identity.
    await client.query(
      `UPDATE human_activity_events e SET
         account_id = p."accountId", kind = p.kind, happened_at = p."happenedAt",
         title = p.title, summary = p.summary, participants = p.participants, metadata = p.metadata
       FROM jsonb_to_recordset($1::jsonb) AS p("dedupeKey" text, "accountId" text, kind text,
         "happenedAt" timestamptz, title text, summary text, participants jsonb, metadata jsonb)
       WHERE e.source = 'gmail' AND e.dedupe_key = p."dedupeKey" AND e.account_id IS NULL`,
      [toPgJson(promotions)],
    );
  }
  if (fallbacks.length) inserted += await insertActivityChunk(fallbacks, execute);
  const retiring = entries.filter((e) => e.legacyKey);
  if (retiring.length === 0) return inserted;
  const retired = await client.query(
    `DELETE FROM human_activity_events e
      USING unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS k(source, dedupe_key, legacy_key, account_id),
            human_activity_events n
      WHERE n.source = k.source AND n.dedupe_key = k.dedupe_key
        AND n.account_id IS NOT DISTINCT FROM k.account_id
        AND e.source = k.source AND e.dedupe_key = k.legacy_key`,
    [
      retiring.map((e) => e.row.source),
      retiring.map((e) => e.row.dedupeKey),
      retiring.map((e) => e.legacyKey),
      retiring.map((e) => e.row.accountId),
    ],
  );
  if (retired.rowCount > 0) console.log(`🗓️  Re-keyed ${retired.rowCount} activity event(s) off a superseded dedupe key`);
  return inserted;
}

// Gmail live thread keys that still hold a row live sync wrote before #15308:
// a per-account `msg:` key and no Message-ID (#15320). A Takeout import only
// tracks candidates in these threads for `retireLegacyGmailDuplicates`, which
// keeps its memory bounded by the legacy rows, not the size of the mailbox.
export async function listLegacyGmailThreadKeys() {
  await ensureReady();
  const { rows } = await query(
    `SELECT DISTINCT metadata->>'threadId' AS thread_key FROM human_activity_events
      WHERE source = 'gmail' AND dedupe_key LIKE 'msg:%' AND account_id IS NOT NULL
        AND metadata->>'rfcMessageId' IS NULL AND metadata->>'threadId' IS NOT NULL`,
  );
  return new Set(rows.map((r) => r.thread_key));
}

// Retire the rows live Gmail sync wrote before #15308 for emails a Takeout
// import has now recorded (#15320). Such a row has a per-account `msg:` key and
// no Message-ID, so it can only be recognized by resemblance: same live thread
// key (derived from X-GM-THRID), kind, title, sender (`metadata.handle`,
// received mail only) and a `happened_at` within 10 minutes of the mbox Date
// (live sync stores Gmail's receive time, not the header date).
//
// The import calls this only after every message is stored, so each sibling in
// the export is visible here, and a row is deleted only while its imported
// replacement exists: an interrupted import leaves a duplicate, never a loss.
// A wrong delete would erase a distinct email, so it is refused unless the
// match is unambiguous on every side:
// - exactly one legacy row fits the imported email;
// - no OTHER row looks like the same email: the lookalike count spans every
//   Gmail row in the thread (by live key or the raw X-GM-THRID imported rows
//   store) with the same kind, title and window whose sender matches or who
//   lists the sender as a participant, so a second legacy row, a re-keyed live
//   row or an imported sibling makes it ambiguous;
// - the imported email's own key is held by an account-less row with a Takeout
//   thread id matching the candidate, so a live or unrelated import row cannot
//   absorb this mailbox's event;
// - seen from the legacy row, the imported email is the only other stored row
//   that fits it (thread, kind, title, sender, 10 minutes of ITS time), so a
//   second claimant more than 10 minutes from the first, or a sibling stored
//   under a content-hash key, keeps it.
// A derivation that does not hold (thread ids, subject decoding) simply finds
// no match and leaves the duplicate, never a wrong delete.
//
// `matches`: [{ dedupeKey, kind, title, happenedAt, threadKey, rawThreadId, fromEmail }].
export async function retireLegacyGmailDuplicates(matches = []) {
  // One email can appear in several mbox files of an export; a repeat of the
  // same key is one claimant, not two.
  const byKey = new Map();
  for (const m of matches || []) {
    if (m?.dedupeKey && m.kind && m.happenedAt && m.threadKey && !byKey.has(m.dedupeKey) && gmailApiThreadIdFromThrid(m.rawThreadId)) {
      byKey.set(m.dedupeKey, m);
    }
  }
  const rows = [...byKey.values()];
  if (rows.length === 0) return { retired: 0 };
  await ensureReady();
  // One statement over every match; each array is a single bind parameter.
  const { rowCount } = await query(
    `WITH k AS (
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[], $5::text[], $6::text[], $7::text[])
         AS k(dedupe_key, kind, title, happened_at, thread_key, raw_thread, from_email)
     ),
     near AS (
       SELECT k.*, e.id, e.dedupe_key AS row_key, e.account_id, e.participants, e.metadata
         FROM k JOIN human_activity_events e
           ON e.source = 'gmail' AND e.kind = k.kind AND e.title = k.title
          AND e.happened_at BETWEEN k.happened_at - INTERVAL '10 minutes' AND k.happened_at + INTERVAL '10 minutes'
          AND (e.metadata->>'threadId' = k.thread_key
               OR (length(e.metadata->>'threadId') <= 20 AND ltrim(e.metadata->>'threadId', '0') = k.raw_thread))
          AND e.dedupe_key <> k.dedupe_key
     ),
     legacy AS (
       SELECT dedupe_key, id FROM near
        WHERE row_key LIKE 'msg:%' AND account_id IS NOT NULL
          AND metadata->>'rfcMessageId' IS NULL AND metadata->>'threadId' = thread_key
          AND (kind = 'message.sent' OR metadata->>'handle' = from_email)
     ),
     targets AS (SELECT dedupe_key, min(id) AS target_id, count(*) AS n FROM legacy GROUP BY dedupe_key),
     lookalikes AS (
       SELECT dedupe_key, count(*) AS n FROM near
        WHERE kind = 'message.sent' OR metadata->>'handle' = from_email
           OR participants @> jsonb_build_array(jsonb_build_object('email', from_email))
        GROUP BY dedupe_key
     ),
     rivals AS (
       SELECT t.dedupe_key, count(DISTINCT r.id) AS n,
              bool_or(r.dedupe_key = t.dedupe_key AND r.account_id IS NULL
                      AND length(r.metadata->>'threadId') <= 20 AND ltrim(r.metadata->>'threadId', '0') = k.raw_thread) AS has_own
         FROM targets t
         JOIN k ON k.dedupe_key = t.dedupe_key
         JOIN human_activity_events lr ON lr.id = t.target_id
         JOIN human_activity_events r
           ON r.source = 'gmail' AND r.id <> lr.id AND r.kind = lr.kind AND r.title = lr.title
          AND r.happened_at BETWEEN lr.happened_at - INTERVAL '10 minutes' AND lr.happened_at + INTERVAL '10 minutes'
          AND (r.metadata->>'threadId' = k.thread_key
               OR (length(r.metadata->>'threadId') <= 20 AND ltrim(r.metadata->>'threadId', '0') = k.raw_thread))
          AND (k.kind = 'message.sent' OR r.metadata->>'handle' = k.from_email
               OR r.participants @> jsonb_build_array(jsonb_build_object('email', k.from_email)))
        GROUP BY t.dedupe_key
     ),
     picked AS (
       SELECT t.target_id FROM targets t
         JOIN lookalikes l ON l.dedupe_key = t.dedupe_key
         JOIN rivals v ON v.dedupe_key = t.dedupe_key
        WHERE t.n = 1 AND l.n = 1 AND v.n = 1 AND v.has_own
     )
     DELETE FROM human_activity_events e USING picked p WHERE e.id = p.target_id`,
    [
      rows.map((m) => String(m.dedupeKey)),
      rows.map((m) => String(m.kind)),
      // Stored titles went through normalizeCandidate; compare the same form.
      rows.map((m) => (m.title ? shortSummary(m.title, 300) : null)),
      rows.map((m) => new Date(m.happenedAt).toISOString()),
      rows.map((m) => String(m.threadKey)),
      rows.map((m) => String(m.rawThreadId).trim().replace(/^0+/, '')),
      rows.map((m) => normalizeIdentifier(m.fromEmail)),
    ],
  );
  const retired = rowCount || 0;
  if (retired > 0) {
    console.log(`🗓️  Retired ${retired} pre-#15308 live Gmail activity event(s) a Takeout import now records`);
    notifyTimelineChanged();
  }
  return { retired };
}

// Write one chunk of normalized rows; returns the count actually changed.
// 12 bound params per row (created_at is a NOW() literal, not a param);
// participants and metadata are toPgJson-serialized + ::jsonb-cast (node-pg would
// otherwise coerce a JS array to a Postgres array literal and fail on jsonb).
async function insertActivityChunk(rows, execute, refineYoutubeWatches = false) {
  if (rows.length === 0) return 0;
  const paramsPerRow = 12;
  const values = [];
  const placeholders = rows.map((r, i) => {
    const b = i * paramsPerRow;
    values.push(
      r.id, r.source, r.accountId, r.kind, r.happenedAt, r.durationS,
      r.title, r.summary, r.url, toPgJson(r.participants),
      toPgJson(r.metadata), r.dedupeKey,
    );
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}::jsonb, $${b + 11}::jsonb, $${b + 12}, NOW())`;
  });
  // The conflict predicate and update share the insert's row lock. A scrape
  // replay or another import cannot overwrite a timestamp already refined.
  const onConflict = refineYoutubeWatches
    ? `DO UPDATE SET
         happened_at = EXCLUDED.happened_at, title = EXCLUDED.title,
         summary = EXCLUDED.summary, url = EXCLUDED.url, metadata = EXCLUDED.metadata
       WHERE human_activity_events.source = 'youtube'
         AND human_activity_events.kind = 'media.watch' AND EXCLUDED.kind = 'media.watch'
         AND human_activity_events.metadata @> '{"scraped": true}'::jsonb
         AND NOT (EXCLUDED.metadata @> '{"scraped": true}'::jsonb)`
    : 'DO NOTHING';
  const result = await execute(
    `INSERT INTO human_activity_events
       (id, source, account_id, kind, happened_at, duration_s, title, summary, url, participants, metadata, dedupe_key, created_at)
     VALUES ${placeholders.join(', ')}
     ON CONFLICT (source, dedupe_key) ${onConflict}
     RETURNING id`,
    values,
  );
  return result.rowCount || 0;
}

// Repair already-stored events whose participants still list an owner address
// (#2855, follow-up to #2831). `messageActivityCandidates` strips every owner
// address at INSERT time, but rows written BEFORE an account's send-as aliases
// were learned kept the alias as a second participant — and since re-syncs are
// no-ops (`ON CONFLICT (source, dedupe_key) DO NOTHING`, a deliberate contract
// shared with `tribe_touchpoints`), they never self-correct. A 1:1 message
// delivered to an alias therefore keeps looking like a group conversation to
// `findUnansweredTribeThreads` until it ages out of the 14-day window.
//
// This is a SCOPED backfill, not a change to the insert contract: it rewrites
// only rows for one account+source that actually contain one of the named
// alias emails, and only removes those participant entries. `metadata.handle`
// (the counterpart sender) is left untouched. Returns the number of rows
// repaired. Emails are compared lowercased (participants are stored that way).
//
// `client` (optional) runs the rewrite on a caller-supplied pg transaction client
// instead of the pool — the boot db-migration that repairs already-known alias
// sets passes its transaction client so the repair shares the migration's
// all-or-nothing semantics, without re-stating the statement.
//
// The EXISTS gate keeps the rewrite off rows that don't need it (so a re-run is a
// genuine no-op and reports 0 rows), and jsonb_agg over the filtered elements
// rebuilds the array. COALESCE covers the all-owner row: jsonb_agg returns NULL
// over an empty set, which would null the column.
//
// The predicate is deliberately stated twice (positive in EXISTS, negated in the
// rebuild) rather than shared via one LATERAL unnest: Postgres rejects an
// `UPDATE t … FROM LATERAL (… t.col …)` with "invalid reference to FROM-clause
// entry", so the target row's participants can't be expanded once and reused.
const STRIP_OWNER_PARTICIPANTS_SQL = `
  UPDATE human_activity_events
     SET participants = COALESCE((
           SELECT jsonb_agg(p)
             FROM jsonb_array_elements(participants) AS p
            WHERE lower(COALESCE(p->>'email', '')) <> ALL($3::text[])
         ), '[]'::jsonb)
   WHERE account_id = $1
     AND source = $2
     AND EXISTS (
           SELECT 1
             FROM jsonb_array_elements(participants) AS p
            WHERE lower(COALESCE(p->>'email', '')) = ANY($3::text[])
         )`;

export async function stripParticipantsForAccount(accountId, source, aliasEmails = [], { client } = {}) {
  const emails = normalizeEmailList(aliasEmails);
  if (!accountId || !source || emails.length === 0) return 0;
  const params = [String(accountId), String(source), emails];
  let result;
  if (client) {
    // The migration runner ensures the base schema before applying migrations,
    // so ensureReady() (which would go through the pool) is neither needed nor
    // safe to run inside someone else's transaction.
    result = await client.query(STRIP_OWNER_PARTICIPANTS_SQL, params);
  } else {
    await ensureReady();
    result = await query(STRIP_OWNER_PARTICIPANTS_SQL, params);
  }
  const repaired = result.rowCount || 0;
  if (repaired > 0) {
    console.log(`🗓️  Repaired ${repaired} activity event(s) for account ${accountId} (${emails.length} owner alias(es) stripped)`);
  }
  return repaired;
}

// Query events with optional filters. `from`/`to` are ISO timestamps (inclusive
// lower, exclusive upper); `personId` matches a participant via the JSONB
// containment operator. `chatGuid` / `handle` match iMessage-style metadata
// pointers. `accountId` scopes to one source account (#2820). Newest first,
// capped by `limit` (default 500, max 2000).
// Historical WhatsApp scopes and filename titles occupy different namespaces.
// Encode each management selector as a JSON tuple, so even delimiter-like user
// labels remain distinct. New and historical records of the same type converge.
const WHATSAPP_RAW_ID_SQL = "COALESCE(NULLIF(metadata->>'chatGuid', ''), NULLIF(metadata->>'conversationId', ''), NULLIF(metadata->>'chatScope', ''), NULLIF(metadata->>'chatTitle', ''), '')";
const WHATSAPP_ID_TYPE_SQL = `CASE
  WHEN NULLIF(metadata->>'chatGuid', '') IS NOT NULL THEN 'guid'
  WHEN NULLIF(metadata->>'conversationId', '') IS NOT NULL THEN
    CASE WHEN metadata->>'conversationId' = metadata->>'chatScope' THEN 'scope'
         WHEN metadata->>'conversationId' = metadata->>'chatTitle' THEN 'title' ELSE 'id' END
  WHEN NULLIF(metadata->>'chatScope', '') IS NOT NULL THEN 'scope'
  ELSE 'title' END`;
const WHATSAPP_CONVERSATION_SQL = `jsonb_build_array(${WHATSAPP_ID_TYPE_SQL}, ${WHATSAPP_RAW_ID_SQL})::text`;
const DISCORD_CONVERSATION_SQL = "COALESCE(NULLIF(metadata->>'chatGuid', ''), NULLIF(metadata->>'conversationId', ''), NULLIF(metadata->>'channelId', ''), '')";
const MESSAGE_THREAD_RAW_ID_SQL = "COALESCE(NULLIF(metadata->>'chatGuid', ''), NULLIF(metadata->>'conversationId', ''), NULLIF(metadata->>'threadId', ''), '')";
const MESSAGE_THREAD_CONVERSATION_SQL = `CASE
  WHEN ${MESSAGE_THREAD_RAW_ID_SQL} = '' THEN ''
  WHEN NULLIF(account_id, '') IS NOT NULL THEN jsonb_build_array(account_id, ${MESSAGE_THREAD_RAW_ID_SQL})::text
  ELSE ${MESSAGE_THREAD_RAW_ID_SQL} END`;
// Signal and WhatsApp share their conversation selectors with their respective importers.
const MESSAGE_THREAD_SOURCES = MESSAGE_ACCOUNT_TYPES.filter(type => type !== 'signal' && type !== 'whatsapp');
const CONVERSATION_ID_SQL = `CASE WHEN source = 'whatsapp' THEN ${WHATSAPP_CONVERSATION_SQL}
  WHEN source = 'discord' THEN ${DISCORD_CONVERSATION_SQL}
  WHEN source IN (${MESSAGE_THREAD_SOURCES.map((s) => `'${s}'`).join(', ')}) THEN ${MESSAGE_THREAD_CONVERSATION_SQL}
  ELSE COALESCE(NULLIF(metadata->>'chatGuid', ''), metadata->>'conversationId', '') END`;

function conversationFilter(field, source, parameter) {
  if (source === 'discord') return `${DISCORD_CONVERSATION_SQL} = $${parameter}`;
  // Message threads are keyed by [account_id, threadId] when an account is present,
  // or raw threadId for unscoped imports (e.g. mbox); MESSAGE_THREAD_CONVERSATION_SQL
  // evaluates to the exact selector for both chatGuid and conversationId.
  if (MESSAGE_THREAD_SOURCES.includes(source)) return `${MESSAGE_THREAD_CONVERSATION_SQL} = $${parameter}`;
  if (source !== 'whatsapp') return `metadata->>'${field}' = $${parameter}`;
  if (field === 'chatGuid') return `${WHATSAPP_CONVERSATION_SQL} = $${parameter}`;
  // Raw conversationId remains supported. An ambiguous scope/title label must
  // be selected using the typed chatGuid returned by listConversations instead.
  return `${WHATSAPP_RAW_ID_SQL} = $${parameter} AND
    (SELECT COUNT(DISTINCT ${WHATSAPP_ID_TYPE_SQL}) FROM human_activity_events
     WHERE source = 'whatsapp' AND ${WHATSAPP_RAW_ID_SQL} = $${parameter}) = 1`;
}

export async function listEvents(filters = {}) {
  const rows = await selectEventRows(filters);
  return rows.map(rowToEvent);
}

// Opaque keyset cursor over (happened_at, id). happened_at travels as Postgres
// text so microsecond precision survives; a JS Date would truncate to ms and let
// rows sharing a millisecond be skipped or repeated at a page boundary.
const encodeEventCursor = (row) => Buffer.from(JSON.stringify({ at: row.cursor_at, id: row.id })).toString('base64url');
// The exact text shape `happened_at::text` emits (e.g. 2026-07-04 15:00:00.123456+00). JavaScript's
// lenient Date.parse accepts strings Postgres refuses, which would surface as a 500 instead of a 400.
const PG_TIMESTAMPTZ_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?)?$/;
export function decodeEventCursor(cursor) {
  try {
    const { at, id } = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (typeof at === 'string' && PG_TIMESTAMPTZ_TEXT.test(at) && typeof id === 'string' && id.length > 0 && !id.includes(String.fromCharCode(0))) return { at, id };
  } catch {
    // fall through to the refusal below
  }
  throw new ServerError('Invalid cursor', { status: 400, code: 'BAD_REQUEST' });
}

/**
 * One newest-first page of listEvents with a stable keyset cursor. `nextCursor`
 * is non-null exactly when more rows exist beyond this page (the query peeks one
 * row past the limit), so callers never infer "has older" from a total.
 */
export async function listEventsPage({ cursor, limit, ...filters } = {}) {
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  const rows = await selectEventRows({ ...filters, limit: cap, cursor: cursor ? decodeEventCursor(cursor) : null, peek: true });
  const page = rows.slice(0, cap);
  return {
    events: page.map(rowToEvent),
    nextCursor: rows.length > cap ? encodeEventCursor(page[page.length - 1]) : null,
  };
}

async function selectEventRows({ from, to, source, accountId, kind, personId, chatGuid, conversationId, threadId, handle, limit, cursor = null, peek = false } = {}) {
  await ensureReady();
  const clauses = [];
  const params = [];
  if (from) { params.push(new Date(from).toISOString()); clauses.push(`happened_at >= $${params.length}`); }
  if (to) { params.push(new Date(to).toISOString()); clauses.push(`happened_at < $${params.length}`); }
  if (source) { params.push(source); clauses.push(`source = $${params.length}`); }
  // Optional per-account scope (#2820): lets a caller cap events one account at a
  // time so a high-volume account can't fill a shared cap and starve another.
  if (accountId != null && String(accountId).length > 0) {
    params.push(String(accountId));
    clauses.push(`account_id = $${params.length}`);
  }
  if (kind) { params.push(kind); clauses.push(`kind = $${params.length}`); }
  if (personId) {
    params.push(toPgJson([{ personId: String(personId) }]));
    clauses.push(`participants @> $${params.length}::jsonb`);
  }
  if (chatGuid != null && String(chatGuid).length > 0) {
    params.push(String(chatGuid));
    clauses.push(conversationFilter('chatGuid', source, params.length));
  }
  if (conversationId != null && String(conversationId).length > 0) {
    params.push(String(conversationId));
    clauses.push(conversationFilter('conversationId', source, params.length));
  }
  if (threadId != null && String(threadId).length > 0) {
    params.push(String(threadId));
    clauses.push(`metadata->>'threadId' = $${params.length}`);
  }
  if (handle != null && String(handle).length > 0) {
    params.push(String(handle));
    clauses.push(`metadata->>'handle' = $${params.length}`);
  }
  if (cursor) {
    params.push(cursor.at, cursor.id);
    clauses.push(`(happened_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  params.push(cap + (peek ? 1 : 0));
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const result = await query(
    `SELECT *, happened_at::text AS cursor_at FROM human_activity_events
     ${where}
     ORDER BY happened_at DESC, id DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

/**
 * Walk every event in [from, to) newest-first in keyset-paginated pages and hand
 * each page (rowToEvent shape, scorecard columns only) to `onPage`. Unlike
 * listEvents there is no total cap, and memory stays bounded to one page. The
 * cursor is (happened_at, id) so events sharing a timestamp across a page
 * boundary are each visited exactly once. happened_at is carried as text to keep
 * Postgres' microsecond precision (a JS Date would truncate to milliseconds and
 * could skip or repeat rows at the boundary).
 */
export async function forEachEventPage({ from, to, pageSize = 2000 } = {}, onPage) {
  await ensureReady();
  const size = Math.min(Math.max(Math.floor(Number(pageSize)) || 2000, 1), 2000);
  const clauses = [];
  const params = [];
  if (from) { params.push(new Date(from).toISOString()); clauses.push(`happened_at >= $${params.length}`); }
  if (to) { params.push(new Date(to).toISOString()); clauses.push(`happened_at < $${params.length}`); }
  let cursor = null;
  for (;;) {
    const pageParams = [...params];
    const pageClauses = [...clauses];
    if (cursor) {
      pageParams.push(cursor.at, cursor.id);
      pageClauses.push(`(happened_at, id) < ($${pageParams.length - 1}::timestamptz, $${pageParams.length})`);
    }
    pageParams.push(size);
    const where = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';
    const { rows } = await query(
      `SELECT id, kind, happened_at, happened_at::text AS cursor_at, duration_s, title, summary, participants, metadata
       FROM human_activity_events
       ${where}
       ORDER BY happened_at DESC, id DESC
       LIMIT $${pageParams.length}`,
      pageParams,
    );
    if (rows.length === 0) return;
    await onPage(rows.map(rowToEvent));
    if (rows.length < size) return;
    const last = rows[rows.length - 1];
    cursor = { at: last.cursor_at, id: last.id };
  }
}

/**
 * Delete activity events by explicit id list and/or filters. Returns `{ deleted }`.
 *
 * Safety: refuses unbounded wipes. Accepts either:
 *   - `ids` (optionally scoped with `source`), or
 *   - `source` + (`chatGuid`, `conversationId`, `threadId` and/or `handle`), or
 *   - `accountId` (alone or with `source`) — erases everything an account's sync
 *     copied in when the account is deleted (#12984), or scoped to specific
 *     `subcalendarIds` / `calendarEventIds` on `source = 'calendar'` (#18229).
 *
 * Used by PortOS-side managers (iMessage #2413, later Signal/etc.) — never
 * mutates the external source (chat.db, Gmail, …).
 */
export async function deleteEvents({ ids, source, chatGuid, conversationId, threadId, handle, accountId, subcalendarIds, calendarEventIds, client } = {}) {
  const hasIds = Array.isArray(ids) && ids.length > 0;
  const hasChat = chatGuid != null && String(chatGuid).length > 0;
  const hasConversation = conversationId != null && String(conversationId).length > 0;
  const hasThread = threadId != null && String(threadId).length > 0;
  const hasHandle = handle != null && String(handle).length > 0;
  const hasAccount = accountId != null && String(accountId).length > 0;
  const hasCalendarFilter = subcalendarIds !== undefined || calendarEventIds !== undefined;
  const subcalendars = normalizeFilterIds(subcalendarIds);
  const calendarEvents = normalizeFilterIds(calendarEventIds);
  if (hasCalendarFilter) {
    if (!hasAccount || (source && source !== 'calendar') || (subcalendars.length === 0 && calendarEvents.length === 0)) {
      return { deleted: 0 };
    }
  } else if (!hasIds && !hasAccount && !(source && (hasChat || hasConversation || hasThread || hasHandle))) {
    return { deleted: 0 };
  }
  if (!client) await ensureReady();

  const clauses = [];
  const params = [];
  if (hasIds) {
    params.push(ids.map(String));
    clauses.push(`id = ANY($${params.length}::text[])`);
  }
  const effectiveSource = source || (hasCalendarFilter ? 'calendar' : null);
  if (effectiveSource) {
    params.push(String(effectiveSource));
    clauses.push(`source = $${params.length}`);
  }
  if (hasAccount) {
    params.push(String(accountId));
    clauses.push(`account_id = $${params.length}`);
  }
  if (hasCalendarFilter) {
    const calendarClause = buildCalendarSubcalendarClause({
      subcalendars,
      calendarEvents,
      eventIdColumn: "metadata->>'externalId'",
      params,
    });
    if (calendarClause) clauses.push(calendarClause);
  }
  if (hasChat) {
    params.push(String(chatGuid));
    clauses.push(conversationFilter('chatGuid', source, params.length));
  }
  if (hasConversation) {
    params.push(String(conversationId));
    clauses.push(conversationFilter('conversationId', source, params.length));
  }
  if (hasThread) {
    params.push(String(threadId));
    clauses.push(`metadata->>'threadId' = $${params.length}`);
  }
  if (hasHandle) {
    params.push(String(handle));
    clauses.push(`metadata->>'handle' = $${params.length}`);
  }

  const execute = client ? client.query.bind(client) : query;
  const result = await execute(
    `DELETE FROM human_activity_events WHERE ${clauses.join(' AND ')}`,
    params,
  );
  const deleted = result.rowCount || 0;
  if (deleted > 0) {
    console.log(`🗓️  Deleted ${deleted} activity event(s)${source ? ` (source=${source})` : ''}`);
    notifyTimelineChanged(client);
  }
  return { deleted };
}

/**
 * User-driven erasure of one source's events (#12987), optionally limited to a
 * `kind` and a `from` (inclusive) / `to` (exclusive) range. `source` is
 * required so a single call can never wipe the whole table. Importers are
 * idempotent, so re-importing the same export restores erased rows.
 */
export async function eraseEvents({ source, kind, from, to } = {}) {
  if (!source) return { deleted: 0 };
  await ensureReady();
  const params = [String(source)];
  const clauses = ['source = $1'];
  if (kind) { params.push(String(kind)); clauses.push(`kind = $${params.length}`); }
  if (from) { params.push(new Date(from).toISOString()); clauses.push(`happened_at >= $${params.length}`); }
  if (to) { params.push(new Date(to).toISOString()); clauses.push(`happened_at < $${params.length}`); }
  const result = await query(
    `DELETE FROM human_activity_events WHERE ${clauses.join(' AND ')}`,
    params,
  );
  const deleted = result.rowCount || 0;
  console.log(`🗓️  Erased ${deleted} activity event(s) (source=${source})`);
  if (deleted > 0) notifyTimelineChanged();
  return { deleted };
}

/** Per-source event counts and date range, for the "Manage imported data" panel. */
export async function listSourceCounts() {
  await ensureReady();
  const result = await query(
    `SELECT source, COUNT(*)::int AS event_count, MIN(happened_at) AS earliest_at, MAX(happened_at) AS latest_at
     FROM human_activity_events
     GROUP BY source
     ORDER BY source`,
  );
  const iso = (v) => (v instanceof Date ? v.toISOString() : (v || null));
  return result.rows.map((row) => ({
    source: row.source,
    eventCount: Number(row.event_count) || 0,
    earliestAt: iso(row.earliest_at),
    latestAt: iso(row.latest_at),
  }));
}

/**
 * Aggregate conversations for a single source (iMessage, Signal, …) grouped by
 * source conversation selector (CONVERSATION_ID_SQL: falls back to channelId for Discord,
 * threadId for message-account sources such as Gmail/Outlook/Teams, and typed tuples for
 * WhatsApp). Newest activity first. Optional free-text `q` filters title/handle/summary.
 * Cap defaults to 500 conversations.
 */
export async function listConversations({ source, q, limit } = {}) {
  if (!source) return [];
  await ensureReady();
  const params = [String(source)];
  const clauses = [`source = $1`];
  if (q != null && String(q).trim()) {
    params.push(`%${String(q).trim().toLowerCase()}%`);
    clauses.push(`(
      LOWER(COALESCE(title, '')) LIKE $${params.length}
      OR LOWER(COALESCE(summary, '')) LIKE $${params.length}
      OR LOWER(COALESCE(metadata->>'handle', '')) LIKE $${params.length}
      OR LOWER(${CONVERSATION_ID_SQL}) LIKE $${params.length}
    )`);
  }
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  params.push(cap);
  const result = await query(
    `SELECT
       ${CONVERSATION_ID_SQL} AS chat_guid,
       MAX(title) AS title,
       MAX(NULLIF(metadata->>'handle', '')) AS handle,
       COUNT(*)::int AS event_count,
       MIN(happened_at) AS first_at,
       MAX(happened_at) AS last_at,
       (array_agg(summary ORDER BY happened_at DESC)
          FILTER (WHERE summary IS NOT NULL AND summary <> ''))[1] AS last_summary
     FROM human_activity_events
     WHERE ${clauses.join(' AND ')}
     GROUP BY ${CONVERSATION_ID_SQL}
     ORDER BY MAX(happened_at) DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows.map((row) => ({
    chatGuid: row.chat_guid || '',
    title: row.title || row.handle || row.chat_guid || '(unknown)',
    handle: row.handle || null,
    eventCount: Number(row.event_count) || 0,
    firstAt: row.first_at instanceof Date ? row.first_at.toISOString() : row.first_at,
    lastAt: row.last_at instanceof Date ? row.last_at.toISOString() : row.last_at,
    lastSummary: row.last_summary || '',
  }));
}

/**
 * Rank `metadata.handle` values by recent event frequency for one source,
 * aggregated in SQL rather than loaded into Node. `eventLimit` bounds the
 * same recency window a caller would otherwise pass to `listEvents` before
 * counting client-side — only the handle column crosses the wire, and
 * Postgres does the GROUP BY instead of a per-row Map in Node.
 */
export async function countEventsByHandle({ source, eventLimit } = {}) {
  if (!source) return [];
  await ensureReady();
  const cap = Math.min(Math.max(Number(eventLimit) || 2000, 1), 5000);
  const result = await query(
    `SELECT handle, COUNT(*)::int AS event_count
     FROM (
       SELECT metadata->>'handle' AS handle
       FROM human_activity_events
       WHERE source = $1
       ORDER BY happened_at DESC
       LIMIT $2
     ) recent
     WHERE handle IS NOT NULL AND handle <> ''
     GROUP BY handle
     ORDER BY event_count DESC`,
    [String(source), cap],
  );
  return result.rows.map((row) => ({ handle: row.handle, eventCount: Number(row.event_count) || 0 }));
}

/**
 * Source-level stats for a manager UI: total events, conversation count, date
 * range. Cheap aggregates over the machine-local activity store.
 */
export async function sourceStats(source) {
  if (!source) {
    return { source: null, eventCount: 0, conversationCount: 0, earliestAt: null, latestAt: null };
  }
  await ensureReady();
  const result = await query(
    `SELECT
       COUNT(*)::int AS event_count,
       COUNT(DISTINCT ${CONVERSATION_ID_SQL})::int AS conversation_count,
       MIN(happened_at) AS earliest_at,
       MAX(happened_at) AS latest_at
     FROM human_activity_events
     WHERE source = $1`,
    [String(source)],
  );
  const row = result.rows[0] || {};
  return {
    source: String(source),
    eventCount: Number(row.event_count) || 0,
    conversationCount: Number(row.conversation_count) || 0,
    earliestAt: row.earliest_at instanceof Date ? row.earliest_at.toISOString() : (row.earliest_at || null),
    latestAt: row.latest_at instanceof Date ? row.latest_at.toISOString() : (row.latest_at || null),
  };
}

// Max event rows hydrated for the day view. The day's counts and histogram are
// aggregated in SQL over the WHOLE day and are independent of this page size.
export const DAY_EVENT_PAGE_SIZE = 2000;

const PAGED_EVENT_LIMIT = 300;
const localHourSql = (timezoneParam) => `EXTRACT(HOUR FROM happened_at AT TIME ZONE $${timezoneParam})::int`;

function eventWindow({ from, to, sources }) {
  const clauses = [];
  const params = [];
  if (from) clauses.push(`happened_at >= $${params.push(from)}`);
  if (to) clauses.push(`happened_at < $${params.push(to)}`);
  if (sources?.length) clauses.push(`source = ANY($${params.push(sources)}::text[])`);
  return { clauses, params };
}

async function readEventPage(runQuery, { clauses, params }, before, limit) {
  if (before) {
    params.push(before.at, before.id);
    clauses.push(`(happened_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  // Keep PostgreSQL's microseconds in the cursor. Passing through JS Date
  // would round down and could skip events tied at the page boundary.
  const { rows } = await runQuery(
    `SELECT *, to_char(happened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
       FROM human_activity_events
      WHERE ${clauses.join(' AND ')}
      ORDER BY happened_at DESC, id DESC LIMIT $${params.push(limit + 1)}`,
    params,
  );
  const returned = rows.slice(0, limit);
  const last = returned.at(-1);
  const hasMore = rows.length > limit;
  return {
    events: returned.map(rowToEvent),
    eventPage: { returned: returned.length, limit, hasMore, nextBefore: hasMore ? `${last.cursor_at}/${last.id}` : null },
  };
}

export async function searchEvents({ q, sources, from, to, before, limit = PAGED_EVENT_LIMIT }) {
  const timezone = await getUserTimezone();
  await ensureReady();
  const window = eventWindow({ from, to, sources });
  const term = `$${window.params.push(q)}`;
  window.clauses.push(`(strpos(lower(title), lower(${term})) > 0
    OR strpos(lower(summary), lower(${term})) > 0
    OR strpos(lower(url), lower(${term})) > 0)`);
  const page = await readEventPage(query, window, before, limit);
  return {
    ...page,
    timezone,
    events: page.events.map((event) => ({ ...event, date: localDayKey(event.happenedAt, timezone) })),
  };
}

// Counts and histogram always cover the whole local day. Rows are filtered
// and paged in the same snapshot, retaining the legacy oldest-first order
// within each page and the legacy first-page size for existing callers.
export async function getDaySummary({ date, sources, hour, before, limit, eventLimit } = {}) {
  const defaultLimit = before || sources?.length || hour != null ? PAGED_EVENT_LIMIT : DAY_EVENT_PAGE_SIZE;
  const pageSize = Math.min(Math.max(Math.floor(Number(limit ?? eventLimit)) || defaultLimit, 1), DAY_EVENT_PAGE_SIZE);
  const timezone = await getUserTimezone();
  // `today` is computed in the USER's configured timezone (not the browser's) and
  // returned so the client can default the bare /timeline route and gate its
  // Today/next-day controls on the server's notion of the current day.
  const today = todayInTimezone(timezone);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : today;
  const range = localDayRangeUtc(day, timezone);
  if (!range) {
    return { date: day, today, timezone, events: [], eventPage: { total: 0, returned: 0, limit: pageSize, hasMore: false, nextBefore: null }, histogram: hourlyHistogram([], timezone), counts: summarizeCounts([]) };
  }
  await ensureReady();
  const bounds = [range.start.toISOString(), range.end.toISOString()];
  const { aggregates, page } = await withTransaction(async (client) => {
    // Must be the transaction's first statement: every query below then sees
    // one snapshot.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const agg = await client.query(
      `SELECT 'source' AS dim, source AS key, COUNT(*)::int AS n
         FROM human_activity_events WHERE happened_at >= $1 AND happened_at < $2 GROUP BY source
       UNION ALL
       SELECT 'kind', kind, COUNT(*)::int
         FROM human_activity_events WHERE happened_at >= $1 AND happened_at < $2 GROUP BY kind
       UNION ALL
       SELECT 'hour', ${localHourSql(3)}::text, COUNT(*)::int
         FROM human_activity_events WHERE happened_at >= $1 AND happened_at < $2 GROUP BY 2`,
      [...bounds, timezone],
    );
    const window = eventWindow({ from: bounds[0], to: bounds[1], sources });
    if (hour != null) {
      const localHour = localHourSql(window.params.push(timezone));
      window.clauses.push(`${localHour} = $${window.params.push(hour)}`);
    }
    const page = await readEventPage(client.query.bind(client), window, before, pageSize);
    return { aggregates: agg.rows, page };
  });

  const bySource = Object.create(null);
  const byKind = Object.create(null);
  const histogram = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  for (const { dim, key, n } of aggregates) {
    if (dim === 'source') bySource[key || 'unknown'] = (bySource[key || 'unknown'] || 0) + n;
    else if (dim === 'kind') byKind[key || 'unknown'] = (byKind[key || 'unknown'] || 0) + n;
    else if (histogram[Number(key)]) histogram[Number(key)].count += n;
  }
  const total = Object.values(bySource).reduce((sum, n) => sum + n, 0);
  // Newest-first from SQL; a day view reads better oldest-first.
  const events = page.events.reverse();
  return { date: day, today, timezone, events, eventPage: { ...page.eventPage, total }, histogram, counts: { bySource, byKind, total } };
}
