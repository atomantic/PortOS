// Listing, keyset paging, deletion, conversations, day summary and search for the human activity timeline.
import { query, withTransaction } from '../../lib/db.js';
import { MESSAGE_ACCOUNT_TYPES } from '../../lib/messageTransport.js';
import { buildCalendarSubcalendarClause, normalizeFilterIds } from '../../lib/tribeMatch.js';
import { localDayRangeUtc, todayInTimezone } from '../../lib/timezone.js';
import { getUserTimezone } from '../userTimezone.js';
import { toPgJson } from '../../lib/pgJson.js';
import { decodeKeysetCursor, encodeKeysetCursor, isPgTimestampText } from '../../lib/http/keysetCursor.js';
import { hourlyHistogram, localDayKey, summarizeCounts } from '../../lib/humanActivity/normalizers.js';
import { ensureReady, notifyTimelineChanged, rowToEvent } from './shared.js';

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

/**
 * Of these Tribe outreach conversation keys, the ones that still have an event. A key is any conversation selector
 * `listEvents` takes, or `thread:<account>:<thread>` (services/tribeOutreach.js).
 */
export async function findConversationKeysWithEvents(keys) {
  await ensureReady();
  const { rows } = await query(
    `SELECT DISTINCT key FROM human_activity_events, LATERAL unnest(ARRAY[
       metadata->>'chatGuid', metadata->>'conversationId', metadata->>'threadId', metadata->>'handle',
       'thread:' || account_id || ':' || (metadata->>'threadId'), ${CONVERSATION_ID_SQL}
     ]) AS key WHERE key = ANY($1::text[])`,
    [keys],
  );
  return rows.map((row) => row.key);
}

export async function listEvents(filters = {}) {
  const rows = await selectEventRows(filters);
  return rows.map(rowToEvent);
}

// Opaque keyset cursor over (happened_at, id). happened_at travels as Postgres
// text so microsecond precision survives; a JS Date would truncate to ms and let
// rows sharing a millisecond be skipped or repeated at a page boundary.
const encodeEventCursor = (row) => encodeKeysetCursor([row.cursor_at, row.id]);
export function decodeEventCursor(cursor) {
  const [at, id] = decodeKeysetCursor(cursor, { arity: 2, validators: [isPgTimestampText] });
  return { at, id };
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

// Delete the matching rows and report, from the same statement, how many went and
// which calendar days (user's timezone) they were on. A caller needs the days to
// refresh copies made per day, and a large erase must not return every row.
async function deleteReportingDays(execute, clauses, params) {
  const timezone = await getUserTimezone();
  const { rows } = await execute(
    `WITH removed AS (
       DELETE FROM human_activity_events WHERE ${clauses.join(' AND ')} RETURNING happened_at
     )
     SELECT COUNT(*)::int AS deleted,
            COALESCE(array_agg(DISTINCT to_char(happened_at AT TIME ZONE $${params.length + 1}, 'YYYY-MM-DD')), '{}') AS days
       FROM removed`,
    [...params, timezone],
  );
  return rows[0];
}

/**
 * Delete activity events by explicit id list and/or filters. Returns
 * `{ deleted, days }`. Pass `days` to activityDigest's refreshDigestsAfterErase
 * once the delete has committed.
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
      return { deleted: 0, days: [] };
    }
  } else if (!hasIds && !hasAccount && !(source && (hasChat || hasConversation || hasThread || hasHandle))) {
    return { deleted: 0, days: [] };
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
  const { deleted, days } = await deleteReportingDays(execute, clauses, params);
  if (deleted > 0) {
    console.log(`🗓️  Deleted ${deleted} activity event(s)${source ? ` (source=${source})` : ''}`);
    notifyTimelineChanged(client);
  }
  return { deleted, days };
}

/** Delete exact events by their ingest keys, for messages the source says must not be kept (#25712). */
export async function deleteEventsByDedupeKey(source, dedupeKeys) {
  if (!source || !dedupeKeys?.length) return { deleted: 0 };
  await ensureReady();
  const { rowCount } = await query(
    'DELETE FROM human_activity_events WHERE source = $1 AND dedupe_key = ANY($2::text[])',
    [String(source), dedupeKeys.map(String)],
  );
  const deleted = rowCount || 0;
  if (deleted > 0) {
    console.log(`🗓️  Deleted ${deleted} activity event(s) (source=${source})`);
    notifyTimelineChanged();
  }
  return { deleted };
}

/**
 * User-driven erasure of one source's events (#12987), optionally limited to a
 * `kind` and a `from` (inclusive) / `to` (exclusive) range. `source` is
 * required so a single call can never wipe the whole table. Importers are
 * idempotent, so re-importing the same export restores erased rows. Erasing
 * without `kind` or `from` also moves the source's sync floor, so background
 * syncs do not (#25713). `allowResync` leaves the floor alone, for a cleanup
 * the user did not ask for as an erasure. Returns `{ deleted, days }` like
 * deleteEvents.
 */
export async function eraseEvents({ source, kind, from, to, allowResync = false } = {}) {
  if (!source) return { deleted: 0, days: [] };
  await ensureReady();
  const params = [String(source)];
  const clauses = ['source = $1'];
  if (kind) { params.push(String(kind)); clauses.push(`kind = $${params.length}`); }
  if (from) { params.push(new Date(from).toISOString()); clauses.push(`happened_at >= $${params.length}`); }
  if (to) { params.push(new Date(to).toISOString()); clauses.push(`happened_at < $${params.length}`); }
  if (!kind && !from && !allowResync) {
    // Committed before the delete: a sync that runs during a long one must already see it.
    await query(
      `INSERT INTO human_activity_sync_floors (source, floor) VALUES ($1, LEAST($2::timestamptz, NOW()))
       ON CONFLICT (source) DO UPDATE SET floor = GREATEST(human_activity_sync_floors.floor, EXCLUDED.floor)`,
      [String(source), to ? new Date(to).toISOString() : null],
    );
  }
  const { deleted, days } = await deleteReportingDays(query, clauses, params);
  console.log(`🗓️  Erased ${deleted} activity event(s) (source=${source})`);
  if (deleted > 0) notifyTimelineChanged();
  return { deleted, days };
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
