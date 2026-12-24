/**
 * Tribe — relationship/CRM graph (PostgreSQL: tribe_people, tribe_touchpoints,
 * tribe_memory_links).
 *
 * INTENTIONALLY MACHINE-LOCAL — not federated. See ADR
 * docs/decisions/2026-06-26-tribe-and-universe-runs-local.md (#1724). It mirrors
 * the deliberate "relationship data is instance-local" boundary already drawn by
 * memorySync.js (memory NODES federate; memory_links do not), and is coupled to
 * machine-local domains: tribe_memory_links extends the non-federated memory_links
 * layer, and tribe_touchpoints carry per-machine calendar-account refs
 * (calendar_account_id / calendar_event_id). There is no sync hook here by design;
 * adding one is a conscious act (revisit the ADR + the guard in
 * sharing/peerSync.test.js).
 *
 * Storage: `db-primary` — machine-local, never federated (no `sync_sequence`, peer-sync kind
 * or `dataSync` category). Person deletes are a 30-day recovery window: the daily
 * `tribePurge` sweep hard-deletes expired tombstones with their cascades and expires
 * `tribe_*` `record_audit` snapshots, since those copy third-party contact details.
 */
import { MESSAGE_ACCOUNT_TYPES } from '../lib/messageTransport.js';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { afterTransactionCommitOnce, ensureSchema, query, withTransaction } from '../lib/db.js';
import { ServerError } from '../lib/errorHandler.js';
import { toPgJson } from '../lib/pgJson.js';
import { cadenceStatus, DEFAULT_RING_CADENCE } from '../lib/tribeCadence.js';
import { buildCalendarSubcalendarClause, buildPersonMatchIndex, matchPeople, normalizeFilterIds, normalizeIdentifier, normalizePhone } from '../lib/tribeMatch.js';
import { toUserDayKey } from '../lib/activeDays.js';
import { getUserTimezone } from './userTimezone.js';
import { emitToOperators } from './socketIo.js';
import { invalidateUnansweredThreadsCache } from './tribe/outreachCache.js';
import { captureHandSetDates, recomputeLastContact, touchpointDaySql } from './tribe/contactDate.js';

// Unanswered-thread detection resolves handles through Tribe people and rings and
// is cached, so every Tribe change must drop it or the re-read gets the old verdict.
function notifyTribeChanged(payload = {}) {
  invalidateUnansweredThreadsCache();
  emitToOperators('tribe:changed', payload);
}

export function isoDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export function isoDateTime(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function normalizeTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) return tags.map((tag) => String(tag).trim()).filter(Boolean);
  return String(tags).split(',').map((tag) => tag.trim()).filter(Boolean);
}

// Known emails/handles used to match a person to calendar attendees / message
// counterparts. Lowercased + trimmed + de-duplicated so matching (which also
// lowercases) is stable and the stored set has no near-duplicates.
export function normalizeEmails(emails) {
  const list = Array.isArray(emails)
    ? emails
    : (emails == null ? [] : String(emails).split(','));
  const seen = new Set();
  for (const raw of list) {
    const key = normalizeIdentifier(raw);
    if (key) seen.add(key);
  }
  return [...seen];
}

// Phone handles used to match a person to iMessage/Signal counterparts (#2151).
// E.164-normalized + de-duplicated so matching (which also normalizes) is stable.
export function normalizePhones(phones) {
  const list = Array.isArray(phones)
    ? phones
    : (phones == null ? [] : String(phones).split(','));
  const seen = new Set();
  for (const raw of list) {
    const key = normalizePhone(raw);
    if (key) seen.add(key);
  }
  return [...seen];
}

/** Compute normalized additions while retaining the person's existing identifiers. */
export function computePhoneEmailFill(person, contact) {
  const existingPhones = person.phones || [];
  const existingEmails = person.emails || [];
  const havePhones = new Set(normalizePhones(existingPhones));
  const haveEmails = new Set(normalizeEmails(existingEmails));
  const addPhones = normalizePhones(contact.phones).filter((phone) => !havePhones.has(phone));
  const addEmails = normalizeEmails(contact.emails).filter((email) => !haveEmails.has(email));
  if (addPhones.length === 0 && addEmails.length === 0) return null;
  return {
    phones: [...existingPhones, ...addPhones],
    emails: [...existingEmails, ...addEmails],
    addPhones,
    addEmails,
  };
}

export function rowToPerson(row) {
  return {
    id: row.id,
    name: row.name,
    relationship: row.relationship || '',
    ring: row.ring || 'tribe',
    // cadence_days is NOT NULL DEFAULT 45, so it's always present on a real row.
    cadenceDays: row.cadence_days,
    lastContact: isoDate(row.last_contact_on),
    channel: row.channel || '',
    energy: row.energy || 'steady',
    tags: row.tags || [],
    emails: row.emails || [],
    phones: row.phones || [],
    nextMove: row.next_move || '',
    notes: row.notes || '',
    touchpointCount: Number(row.touchpoint_count || 0),
    linkedMemoryCount: Number(row.linked_memory_count || 0),
    createdAt: row.created_at?.toISOString?.() ?? row.created_at,
    updatedAt: row.updated_at?.toISOString?.() ?? row.updated_at,
  };
}

export function rowToTouchpoint(row) {
  return {
    id: row.id,
    personId: row.person_id,
    happenedAt: isoDateTime(row.happened_at),
    channel: row.channel || '',
    summary: row.summary || '',
    source: row.source || 'user',
    calendarAccountId: row.calendar_account_id || null,
    calendarEventId: row.calendar_event_id || null,
    metadata: row.metadata || {},
    createdAt: row.created_at?.toISOString?.() ?? row.created_at,
  };
}

export function rowToMemoryLink(row) {
  return {
    personId: row.person_id,
    memoryId: row.memory_id,
    note: row.note || '',
    createdAt: row.created_at?.toISOString?.() ?? row.created_at,
    memory: row.memory_id ? {
      id: row.memory_id,
      type: row.type,
      summary: row.summary,
      content: row.content,
      category: row.category,
      tags: row.memory_tags || [],
      createdAt: row.memory_created_at?.toISOString?.() ?? row.memory_created_at,
    } : null,
  };
}

async function ensureReady() {
  await ensureSchema();
}

// Cadence health for a person — the server-side entry point into the shared,
// authoritative cadence rules in server/lib/tribeCadence.js (mirrored to the
// client). Kept as a named re-export so existing callers/tests importing
// `personCadenceStatus` from this service stay stable while the rules live in
// exactly one place. See tribeCadence.js for the state semantics.
export const personCadenceStatus = cadenceStatus;

// Care summary for the dashboard widget + proactive alert: who in the active
// tribe (external excluded) is overdue or has no touchpoint yet, most-overdue
// first. `missing` (never contacted) sorts above any dated-overdue person.
export async function getCareSummary(limit = 5) {
  await ensureReady();
  // Deliberately NOT listPeople(): this runs on every Dashboard mount and on the
  // 2-minute proactive-alerts poll, and listPeople() hydrates every column
  // (notes, next_move, tags/emails/phones arrays) for the whole table just to
  // date-check a handful of people. Project only what cadenceStatus() reads
  // (ring, cadence_days, last_contact_on) plus the response fields (id, name,
  // channel), and push the `external` exclusion into SQL (#6024).
  const result = await query(
    `SELECT id, name, ring, cadence_days, last_contact_on, channel
     FROM tribe_people
     WHERE deleted = FALSE AND ring <> 'external'`,
  );
  const tribe = result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    ring: row.ring || 'tribe',
    cadenceDays: row.cadence_days,
    lastContact: isoDate(row.last_contact_on),
    channel: row.channel || '',
  }));
  const overdue = [];
  for (const person of tribe) {
    const status = personCadenceStatus(person);
    if (status.state === 'overdue' || status.state === 'missing') {
      overdue.push({ person, status });
    }
  }
  // missing (daysOverdue null) first, then by daysOverdue desc, then by name.
  overdue.sort((a, b) => {
    const aMissing = a.status.daysOverdue == null;
    const bMissing = b.status.daysOverdue == null;
    if (aMissing !== bMissing) return aMissing ? -1 : 1;
    if (!aMissing && b.status.daysOverdue !== a.status.daysOverdue) {
      return b.status.daysOverdue - a.status.daysOverdue;
    }
    return String(a.person.name).localeCompare(String(b.person.name));
  });
  return {
    hasPeople: tribe.length > 0,
    peopleCount: tribe.length,
    overdueCount: overdue.length,
    overdue: overdue.slice(0, Math.max(0, limit)).map(({ person, status }) => ({
      id: person.id,
      name: person.name,
      ring: person.ring,
      channel: person.channel,
      lastContact: person.lastContact,
      state: status.state,
      daysOverdue: status.daysOverdue,
    })),
  };
}

/**
 * Identifiers (emails/phones) held by more than one tracked person, using the SAME
 * normalization the matcher uses — so a case-only email variant or a formatting-only
 * phone variant collides here exactly as it would during identity matching.
 *
 * Pure and non-blocking by design (#5908): `tribe_people` has no uniqueness on
 * `emails[]`/`phones[]`, and nothing checks across rows, so two people can end up
 * sharing one. When that happens, `buildPersonMatchIndex` (`lib/tribeMatch.js`) keeps
 * whichever person it sees first — and `listPeople`'s sort key includes
 * `last_contact_on`, which routine auto-logging advances, so a shared identifier can
 * silently re-target from one person to the other on a later sync. This is a report
 * only: it never merges, writes, or blocks a save.
 *
 * @param {Array<{id: string, name: string, emails?: string[], phones?: string[]}>} people
 *   Already-loaded, non-deleted people — `listPeople()` already filters `deleted = FALSE`.
 */
export function findDuplicateTribeIdentifiers(people) {
  const collect = (getRaw, normalize) => {
    const owners = new Map(); // normalized identifier -> [{id, name}]
    for (const person of people || []) {
      // One hit per person per identifier — a person listing the same email twice in
      // different casings must not count as two "owners" of it.
      const seen = new Set();
      for (const raw of getRaw(person) || []) {
        const key = normalize(raw);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (!owners.has(key)) owners.set(key, []);
        owners.get(key).push({ id: person.id, name: person.name });
      }
    }
    return [...owners.entries()]
      .filter(([, owned]) => owned.length > 1)
      .map(([identifier, owned]) => ({ identifier, people: owned }));
  };
  return {
    emails: collect((p) => p.emails, normalizeIdentifier),
    phones: collect((p) => p.phones, normalizePhone),
  };
}

/** DB-backed wrapper for the route: loads every tracked person and runs the pure
 * detector above. */
export async function checkDuplicateTribeIdentifiers() {
  return findDuplicateTribeIdentifiers(await listPeople());
}

const PERSON_LIST_ORDER = `CASE ring WHEN 'support' THEN 1 WHEN 'core' THEN 2 WHEN 'tribe' THEN 3 WHEN 'village' THEN 4 WHEN 'external' THEN 5 ELSE 6 END,
       COALESCE(last_contact_on, DATE '1900-01-01') ASC,
       name ASC`;

export async function listPeople(options = {}, { client } = {}) {
  if (!client) await ensureReady();
  const conditions = ['deleted = FALSE'];
  const params = [];
  let idx = 1;
  if (options.ring && options.ring !== 'all') {
    conditions.push(`ring = $${idx++}`);
    params.push(options.ring);
  }
  if (options.search) {
    conditions.push(`(
      name ILIKE $${idx} OR relationship ILIKE $${idx} OR channel ILIKE $${idx}
      OR next_move ILIKE $${idx} OR notes ILIKE $${idx} OR array_to_string(tags, ' ') ILIKE $${idx}
    )`);
    params.push(`%${options.search}%`);
    idx++;
  }

  // No touchpoint/memory-link counts here: they cost 2N correlated subqueries
  // per list, no client view reads them, and `rowToPerson` already defaults both
  // to 0 when the column is absent. Detail views get them from getPerson() (#6024).
  const result = await (client ?? { query }).query(
    `SELECT *
     FROM tribe_people
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${PERSON_LIST_ORDER}`,
    params,
  );
  return result.rows.map(rowToPerson);
}

// Palette lookup projects only display fields and treats LIKE metacharacters literally.
export async function searchPeople(search, limit) {
  await ensureReady();
  const { rows } = await query(
    `SELECT id, name, relationship, notes
     FROM tribe_people
     WHERE deleted = FALSE AND (
       strpos(lower(name), $1) > 0 OR strpos(lower(relationship), $1) > 0 OR strpos(lower(notes), $1) > 0
     )
     ORDER BY ${PERSON_LIST_ORDER}, id
     LIMIT $2`,
    [search, limit],
  );
  return rows;
}

export async function getPerson(id) {
  await ensureReady();
  const result = await query(
    `SELECT p.*,
       (SELECT COUNT(*) FROM tribe_touchpoints t WHERE t.person_id = p.id) AS touchpoint_count,
       (SELECT COUNT(*) FROM tribe_memory_links ml WHERE ml.person_id = p.id) AS linked_memory_count
     FROM tribe_people p
     WHERE p.id = $1 AND p.deleted = FALSE`,
    [id],
  );
  return result.rows[0] ? rowToPerson(result.rows[0]) : null;
}

export async function createPerson(data, { client } = {}) {
  if (!client) await ensureReady();
  const id = data.id || uuidv4();
  const ring = data.ring || 'tribe';
  const cadenceDays = data.cadenceDays ?? DEFAULT_RING_CADENCE[ring] ?? 45;
  const result = await (client ?? { query }).query(
    `INSERT INTO tribe_people (
      id, name, relationship, ring, cadence_days, last_contact_on, channel,
      energy, tags, emails, phones, next_move, notes, updated_at, last_contact_manual_on, last_contact_manual_at
    ) VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13,NOW(),$6::date,
      CASE WHEN $6::date IS NULL THEN NULL ELSE clock_timestamp() END)
    RETURNING *, 0 AS touchpoint_count, 0 AS linked_memory_count`,
    [
      id,
      data.name,
      data.relationship || '',
      ring,
      cadenceDays,
      data.lastContact || null,
      data.channel || '',
      data.energy || 'steady',
      normalizeTags(data.tags),
      normalizeEmails(data.emails),
      normalizePhones(data.phones),
      data.nextMove || '',
      data.notes || '',
    ],
  );
  return rowToPerson(result.rows[0]);
}

export async function importPersonByIdentifiers(data) {
  const phones = normalizePhones(data.phones);
  const emails = normalizeEmails(data.emails);
  await ensureReady();
  const result = await withTransaction(async (client) => {
    // Hold the lock through commit so a waiting import searches again after the insert.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tribe_import_contact'))");
    // Multiple identifiers can match different existing people. Keep the existing
    // phone-first, input-order priority and use Tribe list order for shared identifiers.
    const { rows: [existing] } = await client.query(
      `SELECT * FROM tribe_people
       WHERE deleted = FALSE AND (phones && $1::text[] OR emails && $2::text[])
       ORDER BY (
         SELECT min(position)
         FROM unnest($1::text[] || $2::text[]) WITH ORDINALITY AS input(identifier, position)
         WHERE identifier = ANY(CASE WHEN position <= cardinality($1::text[]) THEN phones ELSE emails END)
       ), ${PERSON_LIST_ORDER}
       LIMIT 1`,
      [phones, emails],
    );
    if (existing) {
      const reason = phones.some((phone) => existing.phones?.includes(phone)) ? 'phone-match' : 'email-match';
      return { person: rowToPerson(existing), created: false, reason };
    }
    const person = await createPerson({ ...data, phones, emails }, { client });
    return { person, created: true };
  });
  if (result.created) notifyTribeChanged({ personId: result.person.id });
  return result;
}

export async function mergePersonIdentifiers(id, { addPhones = [], addEmails = [] } = {}) {
  await ensureReady();
  return withTransaction(async (client) => {
    const { rows: [existing] } = await client.query(
      'SELECT * FROM tribe_people WHERE id = $1 AND deleted = FALSE FOR UPDATE',
      [id],
    );
    if (!existing) return null;
    const fill = computePhoneEmailFill(existing, { phones: addPhones, emails: addEmails });
    if (!fill) return null;
    const { rows: [updated] } = await client.query(
      `UPDATE tribe_people SET phones = $2, emails = $3, updated_at = NOW()
       WHERE id = $1
       RETURNING *,
         (SELECT COUNT(*) FROM tribe_touchpoints t WHERE t.person_id = tribe_people.id) AS touchpoint_count,
         (SELECT COUNT(*) FROM tribe_memory_links ml WHERE ml.person_id = tribe_people.id) AS linked_memory_count`,
      [id, fill.phones, fill.emails],
    );
    return rowToPerson(updated);
  });
}

export async function updatePerson(id, updates) {
  await ensureReady();
  // Row lock serializes the read-merge-write with autoLogTouchpoints/createTouchpoint,
  // so a concurrent last_contact_on advance is never overwritten with a stale value.
  return withTransaction(async (client) => {
    const locked = await client.query(
      'SELECT * FROM tribe_people WHERE id = $1 AND deleted = FALSE FOR UPDATE',
      [id],
    );
    if (!locked.rows[0]) return null;
    const next = { ...rowToPerson(locked.rows[0]), ...updates };
    const result = await client.query(
      `UPDATE tribe_people
       SET name = $2,
           relationship = $3,
           ring = $4,
           cadence_days = $5,
           last_contact_on = $6::date,
           channel = $7,
           energy = $8,
           tags = $9,
           emails = $10,
           phones = $11,
           next_move = $12,
           notes = $13,
           -- A hand edit is a changed date; echoing the stored one back is not.
           last_contact_manual_on = CASE WHEN $14::boolean AND $6::date IS DISTINCT FROM last_contact_on
             THEN $6::date ELSE last_contact_manual_on END,
           last_contact_manual_at = CASE WHEN $14::boolean AND $6::date IS DISTINCT FROM last_contact_on
             THEN clock_timestamp() ELSE last_contact_manual_at END,
           updated_at = NOW()
       WHERE id = $1 AND deleted = FALSE
       RETURNING *,
         (SELECT COUNT(*) FROM tribe_touchpoints t WHERE t.person_id = tribe_people.id) AS touchpoint_count,
         (SELECT COUNT(*) FROM tribe_memory_links ml WHERE ml.person_id = tribe_people.id) AS linked_memory_count`,
      [
        id,
        next.name,
        next.relationship || '',
        next.ring || 'tribe',
        next.cadenceDays ?? DEFAULT_RING_CADENCE[next.ring] ?? 45,
        next.lastContact || null,
        next.channel || '',
        next.energy || 'steady',
        normalizeTags(next.tags),
        normalizeEmails(next.emails),
        normalizePhones(next.phones),
        next.nextMove || '',
        next.notes || '',
        updates.lastContact !== undefined,
      ],
    );
    return result.rows[0] ? rowToPerson(result.rows[0]) : null;
  });
}

// Days a deleted person stays recoverable before `purgeDeletedPeople` erases
// them for good. It is also the retention for the `record_audit` snapshots of
// the tribe tables: a third party's contact details and conversation summaries
// must not outlive the user's delete, and the audit log copies the full row
// (#8459).
export const DELETED_PERSON_RETENTION_DAYS = 30;
// `tribe_identities` belongs to retired Beeper; it lingers until the user deletes it
// (lib/retiredFeatures.js), so its cascaded snapshots still expire with the person.
const TRIBE_AUDITED_TABLES = ['tribe_people', 'tribe_touchpoints', 'tribe_identities'];

// Soft delete. The row keeps every field until `purgeDeletedPeople` hard-deletes
// it DELETED_PERSON_RETENTION_DAYS later. Tribe is machine-local, so the
// tombstone is never needed for sync — it is only a short recovery window.
export async function deletePerson(id) {
  await ensureReady();
  const result = await query(
    `UPDATE tribe_people
     SET deleted = TRUE, deleted_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND deleted = FALSE
     RETURNING id`,
    [id],
  );
  return result.rowCount > 0;
}

/**
 * Erase people deleted more than `olderThanDays` ago, and expire the tribe
 * tables' `record_audit` snapshots on the same window (#8459).
 *
 * The hard delete cascades to touchpoints, memory links and any retired Beeper identities. The audit trigger writes a
 * `hard_delete` snapshot for every row the cascade removes; those are erased in
 * the same transaction, together with the person's earlier tombstone snapshot.
 * Audit rows for the creative tables are never touched — there the log is the
 * data-loss recovery source.
 *
 * Returns counts only, so callers can log without naming anyone.
 */
export async function purgeDeletedPeople({ olderThanDays = DELETED_PERSON_RETENTION_DAYS } = {}) {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 0) {
    throw new ServerError('olderThanDays must be a non-negative integer', { status: 400, code: 'BAD_REQUEST' });
  }
  await ensureReady();
  return withTransaction(async (client) => {
    const purged = await client.query(
      `DELETE FROM tribe_people
       WHERE deleted = TRUE AND deleted_at < NOW() - make_interval(days => $1::int)
       RETURNING id`,
      [olderThanDays],
    );
    const ids = purged.rows.map((row) => String(row.id));
    let auditRows = 0;
    if (ids.length > 0) {
      const snapshots = await client.query(
        `DELETE FROM record_audit
         WHERE (table_name = 'tribe_people' AND record_id = ANY($1::text[]))
            OR (table_name IN ('tribe_touchpoints', 'tribe_identities')
                AND row_snapshot->>'person_id' = ANY($1::text[]))`,
        [ids],
      );
      auditRows += snapshots.rowCount;
    }
    const expired = await client.query(
      `DELETE FROM record_audit
       WHERE table_name = ANY($1::text[])
         AND occurred_at < NOW() - make_interval(days => $2::int)`,
      [TRIBE_AUDITED_TABLES, olderThanDays],
    );
    auditRows += expired.rowCount;
    return { people: ids.length, auditRows };
  });
}

/** Newest first. `before` (`{ happenedAt, id }`, the last row of a page) starts the next one. */
export async function listTouchpoints(personId, limit = 50, before = null) {
  await ensureReady();
  // Milliseconds on both sides: a cursor carries no finer time than that.
  const result = await query(
    `SELECT * FROM tribe_touchpoints
     WHERE person_id = $1
       AND ($3::timestamptz IS NULL OR (date_trunc('milliseconds', happened_at), id) < ($3::timestamptz, $4::uuid))
     ORDER BY date_trunc('milliseconds', happened_at) DESC, id DESC
     LIMIT $2`,
    [personId, limit, before?.happenedAt ?? null, before?.id ?? null],
  );
  return result.rows.map(rowToTouchpoint);
}

const escapeLike = (value) => String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);

const DIRECT_TOUCHPOINT_SOURCES = new Set(['calendar', 'imessage', 'signal']);
const MESSAGE_TOUCHPOINT_SOURCES = new Set(MESSAGE_ACCOUNT_TYPES);
// When the synced source says it happened: a re-dated row keeps that in
// `originalHappenedAt`, so a range erase still reaches it.
const SOURCE_TIME_SQL = `COALESCE((metadata->>'originalHappenedAt')::timestamptz, happened_at)`;

/**
 * Erase the touchpoints a synced source wrote, plus their `record_audit`
 * snapshots (which would otherwise keep the subject/title for the 30-day Tribe
 * sweep), in one transaction (#12984). Selectors:
 *   - `accountId` (alone): message touchpoints (`msg:<id>:%`) and every calendar
 *     touchpoint of that account, including hand-logged ones — the account and
 *     its event details are going away together.
 *   - `accountId` + `subcalendarIds` / `calendarEventIds`: scoped calendar
 *     touchpoints (`source = 'calendar'`) for disabled subcalendars, matching
 *     `metadata.subcalendarId` or legacy rows lacking it via `calendar_event_id`
 *     (#18229).
 *   - `dedupePrefix`: any other source's dedupe-key family (e.g. `imsg:<chat>:`).
 *   - `signalConversationId`: exact source-scoped
 *     conversation metadata; opaque ids
 *     never become wildcard or prefix expressions.
 *   - `source` (optional `from` inclusive / `to` exclusive range): auto-logged
 *     touchpoints for a timeline source (`calendar`, `gmail`, `outlook`, `teams`,
 *     `imessage`, `signal`), preserving manual touchpoints (`dedupe_key IS NULL`
 *     or `source = 'user'`).
 * Returns counts only. An empty selector deletes nothing.
 */
export async function deleteAutoTouchpoints({
  accountId,
  subcalendarIds,
  calendarEventIds,
  dedupePrefix,
  signalConversationId,
  source,
  from,
  to,
  client,
} = {}) {
  const hasAccount = accountId != null && String(accountId).length > 0;
  const hasCalendarFilter = subcalendarIds !== undefined || calendarEventIds !== undefined;
  const subcalendars = normalizeFilterIds(subcalendarIds);
  const calendarEvents = normalizeFilterIds(calendarEventIds);
  const clauses = [];
  const params = [];
  if (hasCalendarFilter) {
    if (hasAccount && (subcalendars.length > 0 || calendarEvents.length > 0)) {
      params.push(String(accountId));
      const accountParam = params.length;
      const calendarClause = buildCalendarSubcalendarClause({
        subcalendars,
        calendarEvents,
        eventIdColumn: 'calendar_event_id',
        params,
      });
      clauses.push(`(source = 'calendar' AND calendar_account_id = $${accountParam} AND ${calendarClause})`);
    }
  } else if (hasAccount) {
    params.push(`msg:${escapeLike(accountId)}:%`, String(accountId));
    clauses.push(`(source IN ('message', 'signal') AND dedupe_key LIKE $${params.length - 1})`);
    clauses.push(`(source = 'calendar' AND calendar_account_id = $${params.length})`);
  }
  if (dedupePrefix != null && String(dedupePrefix).length > 0) {
    params.push(`${escapeLike(dedupePrefix)}%`);
    clauses.push(`dedupe_key LIKE $${params.length}`);
  }
  if (signalConversationId != null && String(signalConversationId).length > 0) {
    params.push(String(signalConversationId));
    clauses.push(`(source = 'signal' AND metadata->>'conversationId' = $${params.length})`);
  }
  if (source != null && String(source).length > 0) {
    const normalizedSource = String(source).trim().toLowerCase();
    if (DIRECT_TOUCHPOINT_SOURCES.has(normalizedSource)) {
      params.push(normalizedSource);
      clauses.push(`(source = $${params.length} AND dedupe_key IS NOT NULL)`);
    } else if (MESSAGE_TOUCHPOINT_SOURCES.has(normalizedSource)) {
      params.push(normalizedSource);
      clauses.push(`(source = 'message' AND dedupe_key LIKE 'msg:%' AND LOWER(channel) = $${params.length})`);
    }
  }
  if (clauses.length === 0) return { touchpoints: 0, auditRows: 0 };

  const rangeClauses = [];
  if (from != null && String(from).length > 0) {
    const parsedFrom = isoDateTime(from);
    if (!parsedFrom) return { touchpoints: 0, auditRows: 0 };
    params.push(parsedFrom);
    rangeClauses.push(`${SOURCE_TIME_SQL} >= $${params.length}`);
  }
  if (to != null && String(to).length > 0) {
    const parsedTo = isoDateTime(to);
    if (!parsedTo) return { touchpoints: 0, auditRows: 0 };
    params.push(parsedTo);
    rangeClauses.push(`${SOURCE_TIME_SQL} < $${params.length}`);
  }

  const selectorSql = clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`;
  const whereSql = rangeClauses.length > 0
    ? `${selectorSql} AND ${rangeClauses.join(' AND ')}`
    : selectorSql;
  if (!client) await ensureReady();
  const remove = async (client) => {
    const removed = await client.query(
      `DELETE FROM tribe_touchpoints WHERE ${whereSql} RETURNING id`,
      params,
    );
    const ids = removed.rows.map((row) => String(row.id));
    // A row the user deleted earlier survives only in its snapshot, so the same
    // selectors are matched against the snapshots too.
    const snapshots = await client.query(
      `DELETE FROM record_audit AS audit
       WHERE audit.table_name = 'tribe_touchpoints'
         AND (audit.record_id = ANY($${params.length + 1}::text[]) OR EXISTS (
           SELECT 1 FROM jsonb_populate_record(NULL::tribe_touchpoints, audit.row_snapshot) AS tribe_touchpoints
           WHERE ${whereSql}
         ))`,
      [...params, ids],
    );
    return { touchpoints: ids.length, auditRows: snapshots.rowCount };
  };
  const result = client ? await remove(client) : await withTransaction(remove);
  if (result.touchpoints > 0 || result.auditRows > 0) {
    console.log(`🧹 Erased ${result.touchpoints} touchpoint(s) and ${result.auditRows} audit snapshot(s)`);
  }
  if (result.touchpoints > 0) {
    // Inside a caller's transaction, wait for COMMIT so a re-read sees the delete.
    if (client) afterTransactionCommitOnce(client, 'tribe:changed', () => notifyTribeChanged());
    else notifyTribeChanged();
  }
  return result;
}

export async function createTouchpoint(personId, data = {}) {
  await ensureReady();
  const timezone = await getUserTimezone();
  const happenedAt = data.happenedAt || new Date().toISOString();
  const contactDate = data.localDate || toUserDayKey(happenedAt, timezone) || happenedAt;

  const dedupeKey = data.dedupeKey || null;
  // Server-owned metadata keys are never taken from the caller.
  const { originalHappenedAt: _originalHappenedAt, ...metadata } = data.metadata || {};
  return withTransaction(async (client) => {
    if (!await lockPerson(client, personId)) throw new ServerError('Person not found', { status: 404 });
    await captureHandSetDates(client, [personId], timezone);
    // With a dedupeKey the insert is idempotent per person (partial unique index
    // idx_tribe_touchpoints_dedupe): a retry, a double-click, or an event the
    // calendar sync already auto-logged returns the existing row untouched.
    const result = await client.query(
      `INSERT INTO tribe_touchpoints (
        id, person_id, happened_at, channel, summary, source,
        calendar_account_id, calendar_event_id, dedupe_key, metadata, dated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp())
      ON CONFLICT (person_id, dedupe_key) WHERE dedupe_key IS NOT NULL
      DO NOTHING
      RETURNING *`,
      [
        data.id || uuidv4(),
        personId,
        happenedAt,
        data.channel || '',
        data.summary || '',
        data.source || 'user',
        data.calendarAccountId || null,
        data.calendarEventId || null,
        dedupeKey,
        { ...metadata, contactDay: contactDate },
      ],
    );
    if (!result.rows[0]) {
      const existing = await client.query(
        'SELECT * FROM tribe_touchpoints WHERE person_id = $1 AND dedupe_key = $2',
        [personId, dedupeKey],
      );
      return rowToTouchpoint(existing.rows[0]);
    }

    await client.query(
      `UPDATE tribe_people
       SET last_contact_on = GREATEST(COALESCE(last_contact_on, DATE '1900-01-01'), $2::date),
           channel = CASE WHEN $3::text = '' THEN channel ELSE $3::text END,
           updated_at = NOW()
       WHERE id = $1`,
      [personId, contactDate, data.channel || ''],
    );
    return rowToTouchpoint(result.rows[0]);
  });
}

// Every touchpoint writer takes the person row first, so writes to one person serialize.
async function lockPerson(client, personId) {
  const { rows } = await client.query(
    'SELECT id FROM tribe_people WHERE id = $1 AND deleted = FALSE FOR UPDATE',
    [personId],
  );
  return rows.length > 0;
}

// Lock the person and one of their touchpoints, with the day it counts as today.
async function lockTouchpoint(client, personId, touchpointId, timezone) {
  if (!await lockPerson(client, personId)) return null;
  await captureHandSetDates(client, [personId], timezone);
  const { rows: [row] } = await client.query(
    `SELECT t.dedupe_key, ${touchpointDaySql}::text AS day
     FROM tribe_touchpoints t
     WHERE t.id = $1 AND t.person_id = $3
     FOR UPDATE OF t`,
    [touchpointId, timezone, personId],
  );
  return row ? { dedupeKey: row.dedupe_key, day: row.day } : null;
}

/** Edit a touchpoint's note or date. Returns null when the person or touchpoint is gone. */
export async function updateTouchpoint(personId, touchpointId, updates) {
  await ensureReady();
  const timezone = await getUserTimezone();
  const day = updates.happenedAt
    ? updates.localDate || toUserDayKey(updates.happenedAt, timezone)
    : null;
  return withTransaction(async (client) => {
    const target = await lockTouchpoint(client, personId, touchpointId, timezone);
    if (!target) return null;
    // Right-hand sides read the old row, so the first move keeps the source's time.
    const { rows: [row] } = await client.query(
      `UPDATE tribe_touchpoints
       SET summary = COALESCE($2::text, summary),
           happened_at = COALESCE($3::timestamptz, happened_at),
           dated_at = CASE WHEN $5::boolean THEN clock_timestamp() ELSE dated_at END,
           metadata = metadata
             || CASE WHEN $4::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('contactDay', $4::text) END
             || CASE WHEN $3::timestamptz IS NULL OR dedupe_key IS NULL OR metadata->>'originalHappenedAt' IS NOT NULL
                  THEN '{}'::jsonb ELSE jsonb_build_object('originalHappenedAt', happened_at) END
       WHERE id = $1
       RETURNING *`,
      [touchpointId, updates.summary ?? null, updates.happenedAt ?? null, day, !!day && day !== target.day],
    );
    if (day) await recomputeLastContact(client, personId, timezone);
    return rowToTouchpoint(row);
  });
}

/**
 * Delete one touchpoint. An auto-logged one leaves a suppression behind so the
 * next sync does not bring it back. Returns false when there is nothing to delete.
 */
export async function deleteTouchpoint(personId, touchpointId) {
  await ensureReady();
  const timezone = await getUserTimezone();
  return withTransaction(async (client) => {
    const target = await lockTouchpoint(client, personId, touchpointId, timezone);
    if (!target) return false;
    await client.query('DELETE FROM tribe_touchpoints WHERE id = $1', [touchpointId]);
    if (target.dedupeKey) {
      await client.query(
        `INSERT INTO tribe_touchpoint_suppressions (person_id, dedupe_hash)
         VALUES ($1, md5($2::text)) ON CONFLICT DO NOTHING`,
        [personId, target.dedupeKey],
      );
    }
    await recomputeLastContact(client, personId, timezone);
    return true;
  });
}

/**
 * Auto-log touchpoints from a batch of sync candidates (calendar events /
 * messages). Each candidate:
 *   { identities: [{ email, name } | string], source, happenedAt, channel,
 *     summary, dedupeKey, calendarAccountId?, calendarEventId?, metadata? }
 *
 * Identities are matched deterministically (email/handle, unique exact name) to
 * tracked people via the shared matcher; one deduped touchpoint is inserted per
 * matched person. `dedupeKey` MUST be set for idempotency across re-syncs.
 * Returns `{ created, matched }`. No LLM calls.
 */
export async function autoLogTouchpoints(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return { created: 0, matched: 0 };
  const people = await listPeople();
  if (people.length === 0) return { created: 0, matched: 0 };

  const index = buildPersonMatchIndex(people);
  const matches = [];
  for (const candidate of candidates) {
    if (!candidate?.dedupeKey) continue; // no idempotency key → refuse to log
    const personIds = matchPeople(candidate.identities, index);
    if (personIds.size > 0) matches.push({ candidate, personIds });
  }
  if (matches.length === 0) return { created: 0, matched: 0 };

  const timezone = await getUserTimezone();
  const rows = matches.flatMap(({ candidate, personIds }) => {
    const happenedAt = candidate.happenedAt || new Date().toISOString();
    const contactDay = toUserDayKey(happenedAt, timezone) || happenedAt;
    return Array.from(personIds, (personId) => ({ id: uuidv4(), personId, happenedAt, contactDay, candidate }));
  });
  const result = await withTransaction(async (client) => {
    // Lock the people (in a stable order) before the insert: a concurrent delete
    // then commits its suppression first, where the insert's snapshot sees it.
    const personIds = [...new Set(rows.map(({ personId }) => personId))];
    await client.query(
      'SELECT id FROM tribe_people WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
      [personIds],
    );
    await captureHandSetDates(client, personIds, timezone);
    // Order shared dedupe keys consistently across batches and keep the first
    // candidate when the same person and key appear more than once in a batch.
    const { rows: inserted } = await client.query(
      `INSERT INTO tribe_touchpoints (
         id, person_id, happened_at, channel, summary, source,
         calendar_account_id, calendar_event_id, dedupe_key, metadata, dated_at
       )
       SELECT id, person_id, happened_at, channel, summary, source,
              calendar_account_id, calendar_event_id, dedupe_key, metadata, clock_timestamp()
       FROM unnest(
         $1::uuid[], $2::uuid[], $3::timestamptz[], $4::text[], $5::text[],
         $6::text[], $7::text[], $8::text[], $9::text[], $10::jsonb[]
       ) WITH ORDINALITY AS input(
         id, person_id, happened_at, channel, summary, source,
         calendar_account_id, calendar_event_id, dedupe_key, metadata, position
       )
       WHERE NOT EXISTS (
         SELECT 1 FROM tribe_touchpoint_suppressions s
         WHERE s.person_id = input.person_id AND s.dedupe_hash = md5(input.dedupe_key)
       )
       -- What the user erased from this Timeline source stays erased (#25713).
       -- Message rows carry their account type in the channel, as in deleteAutoTouchpoints.
       AND NOT EXISTS (
         SELECT 1 FROM human_activity_sync_floors f
         WHERE f.source = CASE WHEN input.source = 'message' THEN LOWER(input.channel) ELSE input.source END
           AND input.happened_at < f.floor
       )
       ORDER BY input.person_id, input.dedupe_key, input.position
       ON CONFLICT (person_id, dedupe_key) WHERE dedupe_key IS NOT NULL
       DO NOTHING RETURNING id, person_id`,
      [
        rows.map(({ id }) => id),
        rows.map(({ personId }) => personId),
        rows.map(({ happenedAt }) => happenedAt),
        rows.map(({ candidate }) => candidate.channel || ''),
        rows.map(({ candidate }) => candidate.summary || ''),
        rows.map(({ candidate }) => candidate.source || 'user'),
        rows.map(({ candidate }) => candidate.calendarAccountId || null),
        rows.map(({ candidate }) => candidate.calendarEventId || null),
        rows.map(({ candidate }) => candidate.dedupeKey),
        // Keep the day this row advances the date to, so a later delete recognizes it.
        rows.map(({ candidate, contactDay }) => toPgJson({ ...candidate.metadata, contactDay })),
      ],
    );

    if (inserted.length > 0) {
      // Associate each insert with its actual input row: a later duplicate may
      // carry a newer date, but only the accepted row advances last_contact_on.
      const contactDays = new Map(rows.map(({ id, contactDay }) => [id, contactDay]));
      // Keep the curated channel and take person locks in stable order so
      // overlapping batches with different dedupe keys can advance safely.
      await client.query(
        `WITH latest AS (
           SELECT person_id, MAX(contact_day) AS contact_day
           FROM unnest($1::uuid[], $2::date[]) AS input(person_id, contact_day)
           GROUP BY person_id
         )
         UPDATE tribe_people AS p
         SET last_contact_on = GREATEST(COALESCE(p.last_contact_on, DATE '1900-01-01'), locked.contact_day),
             updated_at = NOW()
         FROM (
           SELECT person.id, latest.contact_day
           FROM latest JOIN tribe_people AS person ON person.id = latest.person_id
           ORDER BY person.id
           FOR NO KEY UPDATE OF person
         ) AS locked
         WHERE p.id = locked.id`,
        [
          inserted.map(({ person_id }) => person_id),
          inserted.map(({ id }) => contactDays.get(id)),
        ],
      );
    }
    return { created: inserted.length, matched: rows.length };
  });
  // One emit per sync batch, after commit, so a re-read sees the new rows.
  if (result.created > 0) notifyTribeChanged();
  return result;
}

export async function listMemoryLinks(personId) {
  await ensureReady();
  const result = await query(
    `SELECT ml.*, m.type, m.summary, m.content, m.category, m.tags AS memory_tags, m.created_at AS memory_created_at
     FROM tribe_memory_links ml
     JOIN memories m ON m.id = ml.memory_id
     WHERE ml.person_id = $1
     ORDER BY ml.created_at DESC`,
    [personId],
  );
  return result.rows.map(rowToMemoryLink);
}

export async function linkMemory(personId, memoryId, note = '') {
  await ensureReady();
  const person = await getPerson(personId);
  if (!person) throw new ServerError('Person not found', { status: 404 });
  const result = await query(
    `INSERT INTO tribe_memory_links (person_id, memory_id, note)
     VALUES ($1, $2, $3)
     ON CONFLICT (person_id, memory_id)
     DO UPDATE SET note = CASE
       WHEN COALESCE(BTRIM(EXCLUDED.note), '') = '' THEN tribe_memory_links.note
       ELSE EXCLUDED.note
     END
     RETURNING *`,
    [personId, memoryId, note],
  ).catch((err) => {
    if (err?.code === '23503') throw new ServerError('Memory not found', { status: 404 });
    throw err;
  });
  return result.rows[0];
}

export async function unlinkMemory(personId, memoryId) {
  await ensureReady();
  const result = await query(
    'DELETE FROM tribe_memory_links WHERE person_id = $1 AND memory_id = $2',
    [personId, memoryId],
  );
  return result.rowCount > 0;
}
