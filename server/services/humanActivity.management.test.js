import { beforeEach, expect, it, vi } from 'vitest';
import { MESSAGE_ACCOUNT_TYPES } from '../lib/messageTransport.js';
vi.mock('../lib/db.js', () => ({ ensureSchema: vi.fn(), query: vi.fn(), withTransaction: vi.fn(), afterTransactionCommitOnce: vi.fn((_client, _key, notify) => notify()) }));
vi.mock('./userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));
vi.mock('./socketIo.js', () => ({ emitToOperators: vi.fn() }));
import { afterTransactionCommitOnce, query } from '../lib/db.js';
import { emitToOperators } from './socketIo.js';
import { deleteEvents, eraseEvents, stripParticipantsForAccount, recordEvents, listEvents, listConversations, sourceStats } from './humanActivity.js';
// What the delete statement reports: how many rows went and the days they were on.
const removed = (deleted, days = []) => ({ rows: [{ deleted, days }] });
beforeEach(() => { emitToOperators.mockClear(); query.mockReset().mockResolvedValue({ rows: [], rowCount: 0 }); });
it('groups and counts Signal conversations by the stored conversation identifier', async () => {
  query.mockResolvedValueOnce({ rows: [{ chat_guid: 'first', event_count: 2 }, { chat_guid: 'second', event_count: 1 }] });
  expect(await listConversations({ source: 'signal' })).toMatchObject([{ chatGuid: 'first' }, { chatGuid: 'second' }]);
  const grouping = query.mock.calls[0][0].split('GROUP BY ')[1].split('\n     ORDER BY')[0];

  await sourceStats('signal');
  expect(query.mock.calls[1][0]).toContain(`COUNT(DISTINCT ${grouping})`);
});
it('deletes only exact source-scoped conversation IDs and refuses an unscoped conversation delete', async () => {
  await deleteEvents({ conversationId: 'opaque:%_id' });
  expect(query).not.toHaveBeenCalled();
  query.mockResolvedValueOnce(removed(2));
  expect(await deleteEvents({ source: 'signal', conversationId: 'opaque:%_id' })).toEqual({ deleted: 2, days: [] });
  expect(query).toHaveBeenCalledWith(expect.stringContaining("source = $1 AND metadata->>'conversationId' = $2"), ['signal', 'opaque:%_id', 'UTC']);
});

it('deletes an exact Gmail thread within its source and account while refusing unbounded selectors', async () => {
  for (const filters of [{ threadId: 'thread:%_123' }, { source: 'gmail' }, { source: 'gmail', threadId: '' }, { source: 'gmail', threadId: null }]) {
    expect(await deleteEvents(filters)).toEqual({ deleted: 0, days: [] });
  }
  expect(query).not.toHaveBeenCalled();

  query.mockResolvedValueOnce(removed(2));
  expect(await deleteEvents({ source: 'gmail', threadId: 'thread:%_123' })).toEqual({ deleted: 2, days: [] });
  expect(query.mock.lastCall).toEqual([
    expect.stringContaining("source = $1 AND metadata->>'threadId' = $2"),
    ['gmail', 'thread:%_123', 'UTC'],
  ]);

  query.mockResolvedValueOnce(removed(0));
  await deleteEvents({ source: 'gmail', accountId: 'account-example', threadId: 'thread:%_123' });
  expect(query.mock.lastCall).toEqual([
    expect.stringContaining("source = $1 AND account_id = $2 AND metadata->>'threadId' = $3"),
    ['gmail', 'account-example', 'thread:%_123', 'UTC'],
  ]);
});

it('guards ambiguous raw WhatsApp deletion and uses typed management selectors', async () => {
  query.mockResolvedValueOnce(removed(0));
  await deleteEvents({ source: 'whatsapp', conversationId: 'family:%_' });
  expect(query.mock.calls[0][0]).toContain('COUNT(DISTINCT CASE');
  expect(query.mock.calls[0][1]).toEqual(['whatsapp', 'family:%_', 'UTC']);
  await listEvents({ source: 'whatsapp', chatGuid: '["scope", "family"]' });
  expect(query.mock.calls[1][0]).toContain('jsonb_build_array(');
  expect(query.mock.calls[1][0]).not.toContain("metadata->>'threadId'");
  expect(query.mock.calls[1][1]).toEqual(['whatsapp', '["scope", "family"]', 500]);
});

// The selector returned to the management UI must target the same records when
// viewing or purging a channel, including imports predating conversationId.
it('uses the Discord channel fallback consistently for listing, viewing and purging', async () => {
  query.mockResolvedValueOnce({ rows: [{ chat_guid: 'channel-a' }, { chat_guid: 'channel-b' }] });
  const conversations = await listConversations({ source: 'discord', q: 'channel' });
  expect(conversations.map(({ chatGuid }) => chatGuid)).toEqual(['channel-a', 'channel-b']);
  const listing = query.mock.calls[0][0];
  const selector = "COALESCE(NULLIF(metadata->>'chatGuid', ''), NULLIF(metadata->>'conversationId', ''), NULLIF(metadata->>'channelId', ''), '')";
  const grouping = listing.split('GROUP BY ')[1].split('\n     ORDER BY')[0];
  expect(grouping).toContain(`WHEN source = 'discord' THEN ${selector}`);
  expect(listing).toContain(`LOWER(${grouping})`);
  await sourceStats('discord');
  expect(query.mock.calls[1][0]).toContain(`COUNT(DISTINCT ${grouping})`);
  for (const field of ['chatGuid', 'conversationId']) {
    await listEvents({ source: 'discord', [field]: conversations[0].chatGuid });
    expect(query.mock.lastCall).toEqual([expect.stringContaining(`source = $1 AND ${selector} = $2`), ['discord', 'channel-a', 500]]);
    query.mockResolvedValueOnce(removed(2));
    expect(await deleteEvents({ source: 'discord', [field]: conversations[0].chatGuid })).toEqual({ deleted: 2, days: [] });
    expect(query.mock.lastCall).toEqual([expect.stringContaining(`source = $1 AND ${selector} = $2`), ['discord', 'channel-a', 'UTC']]);
  }
  await listEvents({ source: 'signal', conversationId: 'channel-a' });
  expect(query.mock.lastCall[0]).not.toContain("metadata->>'channelId'");
});

// The selector returned to the management UI must target the same records when
// viewing or purging a message thread, including imports predating conversationId
// and account-scoped threads.
it('uses the message thread fallback consistently for listing, viewing and purging', async () => {
  // The native Signal and WhatsApp selectors are exercised above.
  const threadSources = MESSAGE_ACCOUNT_TYPES.filter(type => !['signal', 'whatsapp'].includes(type));
  for (const source of threadSources) {
    query.mockResolvedValueOnce({ rows: [{ chat_guid: 'thread-a' }, { chat_guid: 'thread-b' }] });
    const conversations = await listConversations({ source, q: 'invoice' });
    expect(conversations.map(({ chatGuid }) => chatGuid)).toEqual(['thread-a', 'thread-b']);
    const listing = query.mock.calls[0][0];
    const raw = "COALESCE(NULLIF(metadata->>'chatGuid', ''), NULLIF(metadata->>'conversationId', ''), NULLIF(metadata->>'threadId', ''), '')";
    const selector = `CASE\n  WHEN ${raw} = '' THEN ''\n  WHEN NULLIF(account_id, '') IS NOT NULL THEN jsonb_build_array(account_id, ${raw})::text\n  ELSE ${raw} END`;
    const grouping = listing.split('GROUP BY ')[1].split('\n     ORDER BY')[0];
    expect(grouping).toContain(`WHEN source IN (${threadSources.map(type => `'${type}'`).join(', ')}) THEN ${selector}`);
    expect(listing).toContain(`LOWER(${grouping})`);
    query.mockClear();
    await sourceStats(source);
    expect(query.mock.calls[0][0]).toContain(`COUNT(DISTINCT ${grouping})`);
    for (const field of ['chatGuid', 'conversationId']) {
      await listEvents({ source, [field]: conversations[0].chatGuid });
      expect(query.mock.lastCall).toEqual([expect.stringContaining(`source = $1 AND ${selector} = $2`), [source, 'thread-a', 500]]);
      query.mockResolvedValueOnce(removed(2));
      expect(await deleteEvents({ source, [field]: conversations[0].chatGuid })).toEqual({ deleted: 2, days: [] });
      expect(query.mock.lastCall).toEqual([expect.stringContaining(`source = $1 AND ${selector} = $2`), [source, 'thread-a', 'UTC']]);
    }
    query.mockClear();
  }
  await listEvents({ source: 'signal', conversationId: 'thread-a' });
  expect(query.mock.lastCall[0]).not.toContain("metadata->>'threadId'");
});

it('scopes calendar subcalendar deletion to accountId + source=calendar and refuses empty or unscoped filters (#18229)', async () => {
  for (const invalid of [
    { subcalendarIds: ['cal-1'] },
    { source: 'calendar', subcalendarIds: ['cal-1'] },
    { accountId: 'acct-1', source: 'gmail', subcalendarIds: ['cal-1'] },
    { accountId: 'acct-1', subcalendarIds: [] },
    { accountId: 'acct-1', subcalendarIds: [''], calendarEventIds: [] },
  ]) {
    expect(await deleteEvents(invalid)).toEqual({ deleted: 0, days: [] });
  }
  expect(query).not.toHaveBeenCalled();

  query.mockResolvedValueOnce(removed(3));
  expect(await deleteEvents({
    accountId: 'acct-1',
    subcalendarIds: ['cal-off', 'cal-off'],
    calendarEventIds: ['evt-1'],
  })).toEqual({ deleted: 3, days: [] });
  expect(query.mock.lastCall[0]).toContain("source = $1");
  expect(query.mock.lastCall[0]).toContain("account_id = $2");
  expect(query.mock.lastCall[0]).toContain(
    "(metadata->>'subcalendarId' = ANY($3::text[]) OR (NULLIF(metadata->>'subcalendarId', '') IS NULL AND metadata->>'externalId' = ANY($4::text[])))",
  );
  expect(query.mock.lastCall[1]).toEqual(['calendar', 'acct-1', ['cal-off'], ['evt-1'], 'UTC']);
});

it('emits timeline:changed once per recorded batch and not when every row was a duplicate', async () => {
  const candidates = Array.from({ length: 3 }, (_, i) => ({
    source: 'signal', kind: 'message', happenedAt: '2026-01-02T03:04:05Z', dedupeKey: `signal:${i}`, title: 'Example',
  }));
  query.mockResolvedValue({ rowCount: 3, rows: [] });
  expect(await recordEvents(candidates)).toMatchObject({ recorded: 3 });
  expect(emitToOperators).toHaveBeenCalledTimes(1);
  expect(emitToOperators).toHaveBeenCalledWith('timeline:changed', {});

  emitToOperators.mockClear();
  query.mockResolvedValue({ rowCount: 0, rows: [] });
  expect(await recordEvents(candidates)).toMatchObject({ recorded: 0 });
  expect(emitToOperators).not.toHaveBeenCalled();
});

it('emits timeline:changed when deleteEvents or eraseEvents removed rows only', async () => {
  query.mockResolvedValueOnce(removed(2));
  await deleteEvents({ source: 'signal', conversationId: 'example' });
  expect(emitToOperators).toHaveBeenCalledTimes(1);

  query.mockResolvedValueOnce(removed(0));
  await deleteEvents({ source: 'signal', conversationId: 'example' });
  expect(emitToOperators).toHaveBeenCalledTimes(1);

  query.mockResolvedValue(removed(4));
  await eraseEvents({ source: 'spotify' });
  expect(emitToOperators).toHaveBeenCalledTimes(2);
  expect(emitToOperators).toHaveBeenLastCalledWith('timeline:changed', {});

  query.mockResolvedValue(removed(0));
  await eraseEvents({ source: 'spotify' });
  expect(emitToOperators).toHaveBeenCalledTimes(2);
});

it('defers the deleteEvents emit to COMMIT when a caller owns the transaction', async () => {
  const client = { query: vi.fn().mockResolvedValue(removed(2)) };
  let commit;
  afterTransactionCommitOnce.mockImplementationOnce((_client, _key, notify) => { commit = notify; });
  await deleteEvents({ source: 'signal', conversationId: 'example', client });
  expect(emitToOperators).not.toHaveBeenCalled();
  commit();
  expect(emitToOperators).toHaveBeenCalledTimes(1);
  expect(emitToOperators).toHaveBeenCalledWith('timeline:changed', {});
});

it('emits timeline:changed when stripParticipantsForAccount repaired rows only, deferred to COMMIT in a caller transaction', async () => {
  query.mockResolvedValueOnce({ rowCount: 0 });
  await stripParticipantsForAccount('acct-1', 'gmail', ['alias@example.com']);
  expect(emitToOperators).not.toHaveBeenCalled();

  query.mockResolvedValueOnce({ rowCount: 2 });
  expect(await stripParticipantsForAccount('acct-1', 'gmail', ['alias@example.com'])).toBe(2);
  expect(emitToOperators).toHaveBeenCalledTimes(1);
  expect(emitToOperators).toHaveBeenCalledWith('timeline:changed', {});

  emitToOperators.mockClear();
  const client = { query: vi.fn().mockResolvedValue({ rowCount: 3 }) };
  let commit;
  afterTransactionCommitOnce.mockImplementationOnce((_client, _key, notify) => { commit = notify; });
  await stripParticipantsForAccount('acct-1', 'gmail', ['alias@example.com'], { client });
  expect(emitToOperators).not.toHaveBeenCalled();
  commit();
  expect(emitToOperators).toHaveBeenCalledWith('timeline:changed', {});
});
