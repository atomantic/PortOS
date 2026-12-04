/**
 * Postgres-backed proof that deleting a mail/calendar account or purging an
 * iMessage or Beeper chat erases the subjects, previews and attendees sync copied into
 * the Timeline and Tribe, including the `record_audit` snapshots (#12984).
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`.
 * Fixtures use placeholder data and a per-run nonce; assertions are scoped to
 * this run's own ids.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import * as humanActivity from './humanActivity.js';
import * as tribe from './tribe.js';
import { purgeConversation, encodeChatKey } from './imessageManage.js';
import { purgeConversation as purgeBeeperConversation } from './beeper/beeperConversations.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/accountErasure.db.test', dbReady, skipReason);

const nonce = `erase${Date.now()}`;
const MAIL_A = `mail-a_${nonce}`; // underscore: a LIKE metacharacter that must not widen the match
const MAIL_B = `mailXa_${nonce}`;
const CAL_A = `cal-a-${nonce}`;
const CAL_B = `cal-b-${nonce}`;
const CHAT_A = `chat-a;${nonce}`;
const CHAT_B = `chat-b;${nonce}`;
const SOURCES = [`mail-${nonce}`, `calendar-${nonce}`];
const IMESSAGE = 'imessage'; // purgeConversation is scoped to the real source; chat guids carry the nonce
const personIds = [];
const BEEPER_ACCOUNT = `beeper-${nonce}`;

afterAll(async () => {
  if (!dbReady) return;
  await query('DELETE FROM human_activity_events WHERE source = ANY($1::text[]) OR metadata->>\'chatGuid\' = ANY($2::text[])', [SOURCES, [CHAT_A, CHAT_B]]).catch(() => {});
  await query('DELETE FROM beeper_accounts WHERE account_id = $1', [BEEPER_ACCOUNT]).catch(() => {});
  if (personIds.length) {
    await query('DELETE FROM tribe_people WHERE id = ANY($1::uuid[])', [personIds]).catch(() => {});
    await query(
      `DELETE FROM record_audit WHERE table_name = 'tribe_touchpoints' AND row_snapshot->>'person_id' = ANY($1::text[])`,
      [personIds],
    ).catch(() => {});
  }
  await close();
});

const count = async (sql, params) => Number((await query(sql, params)).rows[0].n);
const touchpointCount = (where, params) => count(`SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE person_id = $1 AND ${where}`, [personIds[0], ...params]);

async function seed() {
  const person = await tribe.createPerson({ name: `Example Person ${nonce}`, emails: [`p-${nonce}@example.com`] });
  personIds.push(person.id);
  const tp = (data) => tribe.autoCreateTouchpoint(person.id, { happenedAt: '2026-07-04T15:00:00Z', channel: 'x', summary: 'Example subject line', ...data });
  await tp({ source: 'message', dedupeKey: `msg:${MAIL_A}:t1:2026-07-04` });
  await tp({ source: 'message', dedupeKey: `msg:${MAIL_B}:t1:2026-07-04` });
  await tp({ source: 'calendar', calendarAccountId: CAL_A, calendarEventId: 'e1', dedupeKey: `cal:${CAL_A}:e1` });
  await tp({ source: 'calendar', calendarAccountId: CAL_B, calendarEventId: 'e1', dedupeKey: `cal:${CAL_B}:e1` });
  await tp({ source: 'imessage', dedupeKey: `imsg:${CHAT_A}:2026-07-04` });
  await tp({ source: 'imessage', dedupeKey: `imsg:${CHAT_B}:2026-07-04` });
  const ev = (source, accountId, key, metadata = {}) => ({
    source, accountId, kind: 'message.received', happenedAt: '2026-07-04T15:00:00Z', dedupeKey: key, title: 'Example subject', metadata,
  });
  await humanActivity.recordEvents([
    ev(SOURCES[0], MAIL_A, 'a1'), ev(SOURCES[0], MAIL_B, 'b1'),
    ev(SOURCES[1], CAL_A, 'a2'), ev(SOURCES[1], CAL_B, 'b2'),
    ev(IMESSAGE, null, `i1-${nonce}`, { chatGuid: CHAT_A }), ev(IMESSAGE, null, `i2-${nonce}`, { chatGuid: CHAT_B }),
  ]);
}

const auditRows = () => count(
  `SELECT COUNT(*) AS n FROM record_audit WHERE table_name = 'tribe_touchpoints' AND row_snapshot->>'person_id' = $1
     AND (row_snapshot->>'dedupe_key' LIKE ANY($2::text[]))`,
  [personIds[0], [`msg:${MAIL_A}:%`, `cal:${CAL_A}:%`, `imsg:${CHAT_A}:%`]],
);
const events = (accountId) => count('SELECT COUNT(*) AS n FROM human_activity_events WHERE account_id = $1', [accountId]);

describe.skipIf(!runDb)('derived-data erasure (#12984)', () => {
  it('mail account delete removes its events, message touchpoints and audit snapshots, sparing other accounts', async () => {
    await seed();
    await humanActivity.deleteEvents({ accountId: MAIL_A });
    const result = await tribe.deleteAutoTouchpoints({ accountId: MAIL_A });
    expect(result.touchpoints).toBe(1);
    expect(await events(MAIL_A)).toBe(0);
    expect(await events(MAIL_B)).toBe(1);
    expect(await touchpointCount(`dedupe_key LIKE 'msg:%'`, [])).toBe(1); // MAIL_B survives the `_` wildcard
    expect(await touchpointCount(`dedupe_key = $2`, [`msg:${MAIL_B}:t1:2026-07-04`])).toBe(1);
    expect(await count(
      `SELECT COUNT(*) AS n FROM record_audit WHERE table_name = 'tribe_touchpoints' AND row_snapshot->>'dedupe_key' LIKE $1`,
      [`msg:${MAIL_A}:%`],
    )).toBe(0);
  });

  it('calendar account delete removes its events and touchpoints, sparing other accounts', async () => {
    await humanActivity.deleteEvents({ accountId: CAL_A });
    await tribe.deleteAutoTouchpoints({ accountId: CAL_A });
    expect(await events(CAL_A)).toBe(0);
    expect(await events(CAL_B)).toBe(1);
    expect(await touchpointCount(`calendar_account_id = $2`, [CAL_A])).toBe(0);
    expect(await touchpointCount(`calendar_account_id = $2`, [CAL_B])).toBe(1);
  });

  it('disabling a subcalendar erases its Timeline, Tribe, and audit rows while preserving enabled subcalendars and other accounts (#18229)', async () => {
    const SUBCAL_ON = `sub-on-${nonce}`;
    const SUBCAL_OFF = `sub-off-${nonce}`;
    const SCOPED_CAL = `cal-sub-${nonce}`;
    const OTHER_CAL = `cal-other-${nonce}`;
    const calSource = `calendar`;
    const personId = personIds[0];

    const tpOff = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-07-04T15:00:00Z',
      channel: 'Calendar',
      summary: 'Private subcalendar meeting',
      source: 'calendar',
      calendarAccountId: SCOPED_CAL,
      calendarEventId: 'evt-off',
      dedupeKey: `cal:${SCOPED_CAL}:evt-off`,
      metadata: { subcalendarId: SUBCAL_OFF },
    });
    const tpLegacyOff = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-07-04T16:00:00Z',
      channel: 'Calendar',
      summary: 'Legacy subcalendar meeting without metadata.subcalendarId',
      source: 'calendar',
      calendarAccountId: SCOPED_CAL,
      calendarEventId: 'evt-legacy-off',
      dedupeKey: `cal:${SCOPED_CAL}:evt-legacy-off`,
      metadata: { title: 'Legacy' },
    });
    const tpOn = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-07-04T17:00:00Z',
      channel: 'Calendar',
      summary: 'Enabled subcalendar meeting',
      source: 'calendar',
      calendarAccountId: SCOPED_CAL,
      calendarEventId: 'evt-shared',
      dedupeKey: `cal:${SCOPED_CAL}:evt-shared`,
      metadata: { subcalendarId: SUBCAL_ON },
    });
    const tpOtherAcct = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-07-04T18:00:00Z',
      channel: 'Calendar',
      summary: 'Other account meeting',
      source: 'calendar',
      calendarAccountId: OTHER_CAL,
      calendarEventId: 'evt-off',
      dedupeKey: `cal:${OTHER_CAL}:evt-off`,
      metadata: { subcalendarId: SUBCAL_OFF },
    });

    // Seed an earlier audit snapshot alongside the delete trigger snapshot to confirm full cleanup.
    await query(
      `INSERT INTO record_audit (table_name, record_id, action, row_snapshot)
       SELECT 'tribe_touchpoints', id::text, 'tombstone', to_jsonb(t) FROM tribe_touchpoints t
       WHERE id = ANY($1::uuid[])`,
      [[tpOff.id, tpLegacyOff.id, tpOn.id]],
    );

    const calEvent = (accountId, key, subcalendarId) => ({
      source: calSource,
      accountId,
      kind: 'calendar.event',
      happenedAt: '2026-07-04T15:00:00Z',
      dedupeKey: `cal:${accountId}:${key}`,
      title: 'Calendar event',
      metadata: { externalId: key, subcalendarId },
    });
    await humanActivity.recordEvents([
      calEvent(SCOPED_CAL, 'evt-off', SUBCAL_OFF),
      calEvent(SCOPED_CAL, 'evt-on', SUBCAL_ON),
      calEvent(OTHER_CAL, 'evt-off', SUBCAL_OFF),
    ]);

    try {
      const haDeleted = await humanActivity.deleteEvents({
        accountId: SCOPED_CAL,
        source: 'calendar',
        subcalendarIds: [SUBCAL_OFF],
        calendarEventIds: ['evt-legacy-off'],
      });
      const tpDeleted = await tribe.deleteAutoTouchpoints({
        accountId: SCOPED_CAL,
        subcalendarIds: [SUBCAL_OFF],
        calendarEventIds: ['evt-legacy-off', 'evt-shared'],
      });

      expect(haDeleted).toEqual({ deleted: 1 });
      expect(tpDeleted.touchpoints).toBe(2);
      expect(tpDeleted.auditRows).toBeGreaterThanOrEqual(2);

      expect(await count('SELECT COUNT(*) AS n FROM human_activity_events WHERE account_id = $1 AND metadata->>\'subcalendarId\' = $2', [SCOPED_CAL, SUBCAL_OFF])).toBe(0);
      expect(await count('SELECT COUNT(*) AS n FROM human_activity_events WHERE account_id = $1 AND metadata->>\'subcalendarId\' = $2', [SCOPED_CAL, SUBCAL_ON])).toBe(1);
      expect(await count('SELECT COUNT(*) AS n FROM human_activity_events WHERE account_id = $1', [OTHER_CAL])).toBe(1);

      expect(await count('SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE id = ANY($1::uuid[])', [[tpOff.id, tpLegacyOff.id]])).toBe(0);
      expect(await count(`SELECT COUNT(*) AS n FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = ANY($1::text[])`, [[tpOff.id, tpLegacyOff.id]])).toBe(0);
      expect(await count('SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE id = ANY($1::uuid[])', [[tpOn.id, tpOtherAcct.id]])).toBe(2);
      expect(await count(`SELECT COUNT(*) AS n FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = $1`, [tpOn.id])).toBe(1);
    } finally {
      await query('DELETE FROM human_activity_events WHERE source = $1 AND account_id = ANY($2::text[])', [calSource, [SCOPED_CAL, OTHER_CAL]]).catch(() => {});
      await query('DELETE FROM tribe_touchpoints WHERE calendar_account_id = ANY($1::text[])', [[SCOPED_CAL, OTHER_CAL]]).catch(() => {});
      await query(`DELETE FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = ANY($1::text[])`, [[tpOff.id, tpLegacyOff.id, tpOn.id, tpOtherAcct.id]]).catch(() => {});
    }
  });

  it('iMessage purge removes that chat\'s touchpoints and snapshots only', async () => {
    await purgeConversation(encodeChatKey(CHAT_A));
    expect(await touchpointCount(`dedupe_key = $2`, [`imsg:${CHAT_A}:2026-07-04`])).toBe(0);
    expect(await touchpointCount(`dedupe_key = $2`, [`imsg:${CHAT_B}:2026-07-04`])).toBe(1);
    const chatEvents = (guid) => count(`SELECT COUNT(*) AS n FROM human_activity_events WHERE metadata->>'chatGuid' = $1`, [guid]);
    expect(await chatEvents(CHAT_A)).toBe(0);
    expect(await chatEvents(CHAT_B)).toBe(1);
    expect(await auditRows()).toBe(0);
  });

  it('Beeper purge erases its touchpoints and all audit snapshots while preserving other conversations and sources', async () => {
    await query('INSERT INTO beeper_accounts (account_id) VALUES ($1)', [BEEPER_ACCOUNT]);
    const conversations = await query(
      `INSERT INTO beeper_conversations (account_id, source_chat_id)
       VALUES ($1, 'example-chat-a'), ($1, 'example-chat-b') RETURNING id, source_chat_id`,
      [BEEPER_ACCOUNT],
    );
    const target = conversations.rows.find((row) => row.source_chat_id === 'example-chat-a').id;
    const other = conversations.rows.find((row) => row.source_chat_id === 'example-chat-b').id;
    await query(
      `INSERT INTO beeper_sync_cursors (account_id, chat_id) VALUES ($1, 'example-chat-a'), ($1, 'example-chat-b')`,
      [BEEPER_ACCOUNT],
    );
    const touchpoint = (source, conversationId) => tribe.autoCreateTouchpoint(personIds[0], {
      happenedAt: '2026-07-04T15:00:00Z', channel: 'Example bridge', summary: 'Example interaction',
      source, dedupeKey: `${source}:${conversationId}:${nonce}`, metadata: { conversationId },
    });
    const erased = await touchpoint('message', target);
    const spared = [await touchpoint('message', other), await touchpoint('signal', target)];
    // Seed historical snapshots as well as the hard-delete snapshot the purge
    // trigger will create, so erasure must clear the full retained history.
    await query(
      `INSERT INTO record_audit (table_name, record_id, action, row_snapshot)
       SELECT 'tribe_touchpoints', id::text, 'tombstone', to_jsonb(t) FROM tribe_touchpoints t
       WHERE id = ANY($1::uuid[])`,
      [[erased.id, ...spared.map((row) => row.id)]],
    );
    const snapshots = (ids) => count(
      `SELECT COUNT(*) AS n FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = ANY($1::text[])`, [ids],
    );
    expect(await snapshots([erased.id])).toBeGreaterThan(0);
    const sparedAuditCount = await snapshots(spared.map((row) => row.id));
    expect(sparedAuditCount).toBeGreaterThan(0);

    expect(await purgeBeeperConversation(target)).toMatchObject({ purged: true, conversationId: target });

    expect(await count('SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE id = $1', [erased.id])).toBe(0);
    expect(await snapshots([erased.id])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE id = ANY($1::uuid[])', [spared.map((row) => row.id)])).toBe(2);
    expect(await snapshots(spared.map((row) => row.id))).toBe(sparedAuditCount);
    expect(await count('SELECT COUNT(*) AS n FROM beeper_conversations WHERE id = $1', [target])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM beeper_conversations WHERE id = $1', [other])).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM beeper_sync_cursors WHERE account_id = $1 AND chat_id = $2', [BEEPER_ACCOUNT, 'example-chat-a'])).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM beeper_sync_cursors WHERE account_id = $1 AND chat_id = $2', [BEEPER_ACCOUNT, 'example-chat-b'])).toBe(1);
  });

  it('source + date-range erasure removes matching auto-logged touchpoints and audit snapshots while keeping manual and out-of-range rows', async () => {
    const personId = personIds[0];
    const inRangeGmail = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-08-05T12:00:00Z',
      channel: 'gmail',
      summary: 'In-range Gmail thread',
      source: 'message',
      dedupeKey: `msg:src-${nonce}:t-in:2026-08-05`,
    });
    const outRangeGmail = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-08-20T12:00:00Z',
      channel: 'gmail',
      summary: 'Out-of-range Gmail thread',
      source: 'message',
      dedupeKey: `msg:src-${nonce}:t-out:2026-08-20`,
    });
    const otherProvider = await tribe.autoCreateTouchpoint(personId, {
      happenedAt: '2026-08-05T12:00:00Z',
      channel: 'outlook',
      summary: 'In-range Outlook thread',
      source: 'message',
      dedupeKey: `msg:src-${nonce}:t-outlook:2026-08-05`,
    });
    const manualTouchpoint = await tribe.createTouchpoint(personId, {
      happenedAt: '2026-08-05T12:00:00Z',
      channel: 'gmail',
      summary: 'Hand-logged note',
      source: 'user',
    });
    const manualMessageSource = await tribe.createTouchpoint(personId, {
      happenedAt: '2026-08-05T12:00:00Z',
      channel: 'gmail',
      summary: 'Hand-logged message note',
      source: 'message',
    });
    const allIds = [inRangeGmail.id, outRangeGmail.id, otherProvider.id, manualTouchpoint.id, manualMessageSource.id];
    await query(
      `INSERT INTO record_audit (table_name, record_id, action, row_snapshot)
       SELECT 'tribe_touchpoints', id::text, 'tombstone', to_jsonb(t) FROM tribe_touchpoints t
       WHERE id = ANY($1::uuid[])`,
      [allIds],
    );

    try {
      const result = await tribe.deleteAutoTouchpoints({
        source: 'gmail',
        from: '2026-08-01T00:00:00Z',
        to: '2026-08-10T00:00:00Z',
      });
      expect(result.touchpoints).toBe(1);
      expect(result.auditRows).toBeGreaterThanOrEqual(1);
      expect(await count('SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE id = $1', [inRangeGmail.id])).toBe(0);
      expect(await count(`SELECT COUNT(*) AS n FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = $1`, [inRangeGmail.id])).toBe(0);
      expect(await count('SELECT COUNT(*) AS n FROM tribe_touchpoints WHERE id = ANY($1::uuid[])', [
        [outRangeGmail.id, otherProvider.id, manualTouchpoint.id, manualMessageSource.id],
      ])).toBe(4);
    } finally {
      await query('DELETE FROM tribe_touchpoints WHERE id = ANY($1::uuid[])', [allIds]).catch(() => {});
      await query(`DELETE FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = ANY($1::text[])`, [allIds]).catch(() => {});
    }
  });

  it('empty selectors delete nothing', async () => {
    expect(await humanActivity.deleteEvents({})).toEqual({ deleted: 0 });
    expect(await humanActivity.deleteEvents({ source: SOURCES[0] })).toEqual({ deleted: 0 });
    expect(await tribe.deleteAutoTouchpoints({})).toEqual({ touchpoints: 0, auditRows: 0 });
    expect(await events(MAIL_B)).toBe(1);
  });
});
