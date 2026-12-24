/**
 * Postgres-backed proof that deleting a mail/calendar account or purging an
 * iMessage chat erases the subjects, previews and attendees sync copied into
 * the Timeline and Tribe, including the `record_audit` snapshots (#12984).
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`.
 * Fixtures use placeholder data and a per-run nonce; assertions are scoped to
 * this run's own ids.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import * as humanActivity from './humanActivity.js';
import * as tribe from './tribe.js';
import { deleteEvent, purgeConversation, encodeChatKey } from './imessageManage.js';
import { createDraft, deleteErasedOutreachDrafts, listDrafts } from './messageDrafts.js';
import { logMessageTouchpoints, recordMessageActivity } from './messageSync.js';

vi.mock('../lib/fileUtils.js', async original => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('account-erasure-db-'),
}));
afterAll(cleanupTempDataRoots);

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
const SYNCED = `chat-${nonce}`;
const DRAFTED = `drafted-${nonce}`;
const SOURCES = [`mail-${nonce}`, `calendar-${nonce}`, SYNCED, DRAFTED];
const IMESSAGE = 'imessage'; // purgeConversation is scoped to the real source; chat guids carry the nonce
const personIds = [];
const PERSON_EMAIL = `p-${nonce}@example.com`;

afterAll(async () => {
  if (!dbReady) return;
  await query('DELETE FROM human_activity_events WHERE source = ANY($1::text[]) OR metadata->>\'chatGuid\' = ANY($2::text[])', [SOURCES, [CHAT_A, CHAT_B, `chat-drafts;${nonce}`]]).catch(() => {});
  await query('DELETE FROM human_activity_sync_floors WHERE source = $1', [SYNCED]).catch(() => {});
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

// Seeds one auto-logged touchpoint for this run's person through the public sync logger and returns its row id.
async function seedTouchpoint(data) {
  await tribe.autoLogTouchpoints([{ identities: [PERSON_EMAIL], ...data }]);
  const { rows } = await query('SELECT id FROM tribe_touchpoints WHERE person_id = $1 AND dedupe_key = $2', [personIds[0], data.dedupeKey]);
  return rows[0];
}

async function seed() {
  const person = await tribe.createPerson({ name: `Example Person ${nonce}`, emails: [PERSON_EMAIL] });
  personIds.push(person.id);
  const tp = (data) => seedTouchpoint({ happenedAt: '2026-07-04T15:00:00Z', channel: 'x', summary: 'Example subject line', ...data });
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

  it('a background sync does not restore an erased source, while new messages and a file import still land (#25713)', async () => {
    const account = { id: `synced-${nonce}`, type: SYNCED, email: 'owner@example.com' };
    const message = (id, date) => ({ id, externalId: id, threadId: id, from: { email: PERSON_EMAIL }, subject: 'Example subject', bodyText: 'Example text', date });
    const old = message('old', '2026-07-04T15:00:00Z');
    // Every sync re-reads the whole message cache.
    const sync = async (...messages) => {
      await recordMessageActivity(account, messages);
      await logMessageTouchpoints(account, messages);
    };
    const stored = async () => ({
      events: await events(account.id),
      touchpoints: await touchpointCount(`dedupe_key LIKE $2`, [`msg:${account.id}:%`]),
    });
    const erase = async (filters) => {
      await humanActivity.eraseEvents({ source: SYNCED, ...filters });
      await tribe.deleteAutoTouchpoints({ accountId: account.id });
    };

    await sync(old);
    expect(await stored()).toEqual({ events: 1, touchpoints: 1 });
    // A partial erase, or a cleanup that is not the user's erasure, leaves the sync alone.
    await erase({ kind: 'message.received' });
    await erase({ from: '2026-01-01T00:00:00Z' });
    await erase({ allowResync: true });
    await sync(old);
    expect(await stored()).toEqual({ events: 1, touchpoints: 1 });

    await erase();
    await sync(old);
    expect(await stored()).toEqual({ events: 0, touchpoints: 0 });
    // An older cutoff cannot reopen the erased period.
    await erase({ to: '2026-01-01T00:00:00Z' });
    await sync(old, message('new', new Date(Date.now() + 60_000).toISOString()));
    expect(await stored()).toEqual({ events: 1, touchpoints: 1 });

    const imported = await humanActivity.recordEvents([
      { source: SYNCED, accountId: account.id, kind: 'message.received', happenedAt: old.date, dedupeKey: 'imported', title: 'Example subject' },
    ]);
    expect(imported.recorded).toBe(1);
  });

  it('disabling a subcalendar erases its Timeline, Tribe, and audit rows while preserving enabled subcalendars and other accounts (#18229)', async () => {
    const SUBCAL_ON = `sub-on-${nonce}`;
    const SUBCAL_OFF = `sub-off-${nonce}`;
    const SCOPED_CAL = `cal-sub-${nonce}`;
    const OTHER_CAL = `cal-other-${nonce}`;
    const calSource = `calendar`;

    const tpOff = await seedTouchpoint({
      happenedAt: '2026-07-04T15:00:00Z',
      channel: 'Calendar',
      summary: 'Private subcalendar meeting',
      source: 'calendar',
      calendarAccountId: SCOPED_CAL,
      calendarEventId: 'evt-off',
      dedupeKey: `cal:${SCOPED_CAL}:evt-off`,
      metadata: { subcalendarId: SUBCAL_OFF },
    });
    const tpLegacyOff = await seedTouchpoint({
      happenedAt: '2026-07-04T16:00:00Z',
      channel: 'Calendar',
      summary: 'Legacy subcalendar meeting without metadata.subcalendarId',
      source: 'calendar',
      calendarAccountId: SCOPED_CAL,
      calendarEventId: 'evt-legacy-off',
      dedupeKey: `cal:${SCOPED_CAL}:evt-legacy-off`,
      metadata: { title: 'Legacy' },
    });
    const tpOn = await seedTouchpoint({
      happenedAt: '2026-07-04T17:00:00Z',
      channel: 'Calendar',
      summary: 'Enabled subcalendar meeting',
      source: 'calendar',
      calendarAccountId: SCOPED_CAL,
      calendarEventId: 'evt-shared',
      dedupeKey: `cal:${SCOPED_CAL}:evt-shared`,
      metadata: { subcalendarId: SUBCAL_ON },
    });
    const tpOtherAcct = await seedTouchpoint({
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

      expect(haDeleted).toEqual({ deleted: 1, days: ['2026-07-04'] });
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

  it('deletes the outreach drafts of a conversation with its last event, and no other draft (#26121)', async () => {
    const chat = `chat-drafts;${nonce}`;
    const event = (key, source, metadata, accountId = null) => ({
      source, accountId, kind: 'message.received', happenedAt: '2026-07-04T15:00:00Z', dedupeKey: `${key}-${nonce}`, title: 'Example Contact', metadata,
    });
    await humanActivity.recordEvents([
      event('d1', IMESSAGE, { chatGuid: chat, handle: '+15550100001' }),
      event('d2', IMESSAGE, { chatGuid: chat, handle: '+15550100001' }),
      event('d3', DRAFTED, { conversationId: `convo-${nonce}` }),
      event('d4', DRAFTED, { handle: `handle-${nonce}` }),
      event('d5', DRAFTED, { threadId: `shared-${nonce}` }, `mail-c-${nonce}`),
      event('d6', DRAFTED, { threadId: `shared-${nonce}` }, `mail-d-${nonce}`),
    ]);
    const outreach = (conversationKey) => createDraft({ generatedBy: 'tribe-outreach', conversationKey, to: ['+15550100001'], body: 'Example reply', sendVia: 'review' });
    const threads = ['c', 'd'].map((account) => `thread:mail-${account}-${nonce}:shared-${nonce}`);
    for (const key of [chat, `convo-${nonce}`, `handle-${nonce}`, ...threads]) await outreach(key);
    await createDraft({ generatedBy: 'ai', to: ['contact@example.com'], body: 'Ordinary draft' });
    await createDraft({ generatedBy: 'privacy-optout', to: ['broker@example.com'], body: 'Opt-out request' });
    const left = async () => (await listDrafts()).map((draft) => draft.conversationKey || draft.generatedBy).sort();
    const others = [`convo-${nonce}`, `handle-${nonce}`, 'ai', 'privacy-optout'];

    const [first] = await humanActivity.listEvents({ source: IMESSAGE, chatGuid: chat });
    expect(await deleteEvent(first.id)).toEqual({ deleted: 1 });
    expect(await left()).toEqual([chat, ...others, ...threads].sort());

    await purgeConversation(encodeChatKey(chat));
    expect(await left()).toEqual([...others, ...threads].sort());

    await humanActivity.deleteEvents({ accountId: `mail-c-${nonce}` });
    await deleteErasedOutreachDrafts();
    expect(await left()).toEqual([...others, threads[1]].sort());

    await humanActivity.eraseEvents({ source: DRAFTED, allowResync: true });
    await deleteErasedOutreachDrafts();
    expect(await left()).toEqual(['ai', 'privacy-optout']);
  });

  it('source + date-range erasure removes matching auto-logged touchpoints and audit snapshots while keeping manual and out-of-range rows', async () => {
    const personId = personIds[0];
    const inRangeGmail = await seedTouchpoint({
      happenedAt: '2026-08-05T12:00:00Z',
      channel: 'gmail',
      summary: 'In-range Gmail thread',
      source: 'message',
      dedupeKey: `msg:src-${nonce}:t-in:2026-08-05`,
    });
    const outRangeGmail = await seedTouchpoint({
      happenedAt: '2026-08-20T12:00:00Z',
      channel: 'gmail',
      summary: 'Out-of-range Gmail thread',
      source: 'message',
      dedupeKey: `msg:src-${nonce}:t-out:2026-08-20`,
    });
    const otherProvider = await seedTouchpoint({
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
    expect(await humanActivity.deleteEvents({})).toMatchObject({ deleted: 0 });
    expect(await humanActivity.deleteEvents({ source: SOURCES[0] })).toMatchObject({ deleted: 0 });
    expect(await tribe.deleteAutoTouchpoints({})).toEqual({ touchpoints: 0, auditRows: 0 });
    expect(await events(MAIL_B)).toBe(1);
  });
});
