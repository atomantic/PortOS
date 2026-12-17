// Pure, DB-free normalizers, candidate builders and histogram helpers for the human activity timeline.
import { messageIngestionIdentity } from '../messageBrowserIdentity.js';
import { v4 as uuidv4 } from '../uuid.js';
import { normalizeIdentifier } from '../tribeMatch.js';
import { getLocalParts, localDayRangeUtc, resolveEventInstant, resolveCalendarInstant } from '../timezone.js';
import { cleanMessageId } from '../emailMessageId.js';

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
