// Recording, Gmail rekey/dedup and alias repair for the human activity timeline.
import { query, withTransaction } from '../../lib/db.js';
import { normalizeIdentifier } from '../../lib/tribeMatch.js';
import { toPgJson } from '../../lib/pgJson.js';
import { gmailApiThreadIdFromThrid } from '../../lib/gmailThreadKey.js';
import { normalizeCandidate, normalizeEmailList, shortSummary } from '../../lib/humanActivity/normalizers.js';
import { ensureReady, notifyTimelineChanged } from './shared.js';

// Idempotently persist a batch of activity candidates. Returns
// { recorded, skipped } where `recorded` counts inserts plus any watch refined
// by a Takeout import, and `skipped` counts duplicates and invalid candidates.
//
// A candidate may carry `supersedesDedupeKey`: the key an earlier version of the
// same ingester wrote for this event (#15308). See `recordRekeyedChunk`.
//
// Background syncs pass `fromSync` so they cannot restore what the user erased
// (see `dropErased`). A file import omits it: re-importing restores rows.
export async function recordEvents(candidates = [], { refineYoutubeWatches = false, fromSync = false } = {}) {
  const entries = [];
  // Takeout can contain multiple watches of one video on the same day. Keep
  // the first candidate for each key: a Postgres upsert may target a row once.
  const seen = refineYoutubeWatches ? new Set() : null;
  for (const candidate of (fromSync ? await dropErased(candidates) : candidates) || []) {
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

// Drop one sync's candidates that happened before the user erased their source
// (#25713). Syncs re-read whole caches and history pages, and an erased row no
// longer conflicts with its copy there. `autoLogTouchpoints` does the same.
async function dropErased(candidates) {
  if (!candidates?.length) return candidates;
  await ensureReady();
  const { rows } = await query('SELECT floor FROM human_activity_sync_floors WHERE source = $1', [candidates[0].source]);
  const floor = rows[0]?.floor;
  return floor ? candidates.filter((candidate) => new Date(candidate.happenedAt) >= new Date(floor)) : candidates;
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
    notifyTimelineChanged(client);
  }
  return repaired;
}

