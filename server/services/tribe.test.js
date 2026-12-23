import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the DB layer so the SQL builders and row mappers can be tested without a
// live Postgres — the route test mocks the whole service away, so this is the
// only coverage for the contract-dense SQL↔JS mapping code.
vi.mock('../lib/db.js', () => ({
  afterTransactionCommitOnce: vi.fn(),
  ensureSchema: vi.fn().mockResolvedValue(undefined),
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

// Fixed, mockable timezone for the auto-logger's user-local-day derivation
// (#8451) — otherwise it would read the real (or unset) `settings.json` and make
// the last-contact-day assertions depend on this machine's configured timezone.
vi.mock('./userTimezone.js', () => ({
  getUserTimezone: vi.fn().mockResolvedValue('America/Los_Angeles'),
}));

vi.mock('./socketIo.js', () => ({ emitToOperators: vi.fn() }));

import { afterTransactionCommitOnce, query, withTransaction } from '../lib/db.js';
import { emitToOperators } from './socketIo.js';
import { getUserTimezone } from './userTimezone.js';
import {
  deleteAutoTouchpoints,
  importPersonByIdentifiers,
  listPeople,
  getPerson,
  createPerson,
  createTouchpoint,
  normalizeTags,
  normalizeEmails,
  isoDate,
  isoDateTime,
  rowToPerson,
  rowToTouchpoint,
  personCadenceStatus,
  getCareSummary,
  autoLogTouchpoints,
  findDuplicateTribeIdentifiers,
  checkDuplicateTribeIdentifiers,
} from './tribe.js';
import { DEFAULT_RING_CADENCE } from '../lib/tribeCadence.js';

// ISO date (YYYY-MM-DD) `n` whole days before local today.
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

describe('tribe service — pure helpers', () => {
  describe('normalizeTags', () => {
    it('splits a comma string, trimming and dropping empties', () => {
      expect(normalizeTags('a, b , ,c')).toEqual(['a', 'b', 'c']);
    });

    it('maps and trims an array, dropping empties', () => {
      expect(normalizeTags([' a ', '', 'b'])).toEqual(['a', 'b']);
    });

    it('returns [] for nullish input', () => {
      expect(normalizeTags(null)).toEqual([]);
      expect(normalizeTags(undefined)).toEqual([]);
    });
  });

  describe('isoDate / isoDateTime', () => {
    it('isoDate slices a Date to YYYY-MM-DD', () => {
      expect(isoDate(new Date('2026-06-18T15:00:00.000Z'))).toBe('2026-06-18');
    });

    it('isoDate keeps the date head of a string', () => {
      expect(isoDate('2026-06-18')).toBe('2026-06-18');
    });

    it('isoDate returns null for empty', () => {
      expect(isoDate(null)).toBeNull();
    });

    it('isoDateTime returns null for an unparseable string instead of throwing', () => {
      expect(isoDateTime('not-a-date')).toBeNull();
    });

    it('isoDateTime renders a valid Date', () => {
      expect(isoDateTime(new Date('2026-06-18T15:00:00.000Z'))).toBe('2026-06-18T15:00:00.000Z');
    });
  });

  describe('rowToPerson', () => {
    it('maps a full DB row to the API shape and coerces counts to numbers', () => {
      const row = {
        id: 'p1',
        name: 'Ada',
        relationship: 'mentor',
        ring: 'core',
        cadence_days: 21,
        last_contact_on: '2026-06-01',
        channel: 'sms',
        energy: 'steady',
        tags: ['x'],
        next_move: 'call',
        notes: 'n',
        touchpoint_count: '3',
        linked_memory_count: '2',
        created_at: '2026-05-01T00:00:00.000Z',
        updated_at: '2026-05-02T00:00:00.000Z',
      };
      expect(rowToPerson(row)).toMatchObject({
        id: 'p1',
        name: 'Ada',
        ring: 'core',
        cadenceDays: 21,
        lastContact: '2026-06-01',
        tags: ['x'],
        touchpointCount: 3,
        linkedMemoryCount: 2,
      });
    });

    it('defaults absent optional columns', () => {
      const r = rowToPerson({ id: 'p2', name: 'B', ring: 'tribe', cadence_days: 45 });
      expect(r.relationship).toBe('');
      expect(r.tags).toEqual([]);
      expect(r.touchpointCount).toBe(0);
      expect(r.lastContact).toBeNull();
    });
  });

  describe('rowToTouchpoint', () => {
    it('maps a touchpoint row and defaults nullable calendar fields', () => {
      const r = rowToTouchpoint({
        id: 't1',
        person_id: 'p1',
        happened_at: new Date('2026-06-18T15:00:00.000Z'),
        summary: 'Walk',
      });
      expect(r).toMatchObject({
        id: 't1',
        personId: 'p1',
        happenedAt: '2026-06-18T15:00:00.000Z',
        summary: 'Walk',
        calendarAccountId: null,
        calendarEventId: null,
        metadata: {},
      });
    });
  });
});

describe('tribe service — listPeople query builder', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  // The list view renders contact status/tags/energy/next move — never the
  // touchpoint or memory-link counts — so the per-row correlated counts were
  // pure overhead (2N index scans per request). getPerson() still carries them.
  it('does not run correlated touchpoint/memory-link count subqueries', async () => {
    await listPeople();
    const [sql] = query.mock.calls[0];
    expect(sql).not.toContain('COUNT(*)');
    expect(sql).not.toContain('tribe_touchpoints');
    expect(sql).not.toContain('tribe_memory_links');
    expect(sql).toContain('FROM tribe_people');
  });

  it('keeps the ring-rank, oldest-contact, name ordering', async () => {
    await listPeople();
    const [sql] = query.mock.calls[0];
    expect(sql).toContain("CASE ring WHEN 'support' THEN 1");
    expect(sql).toContain("COALESCE(last_contact_on, DATE '1900-01-01') ASC");
    expect(sql).toContain('name ASC');
  });

  it('maps rows to full person objects with counts defaulted to 0', async () => {
    query.mockResolvedValue({ rows: [
      { id: 'p1', name: 'Ada', ring: 'core', cadence_days: 21, tags: ['x'], notes: 'n' },
    ] });
    const [person] = await listPeople();
    expect(person).toMatchObject({ id: 'p1', name: 'Ada', ring: 'core', tags: ['x'], notes: 'n' });
    expect(person.touchpointCount).toBe(0);
    expect(person.linkedMemoryCount).toBe(0);
  });

  it('getPerson still hydrates the touchpoint and memory-link counts', async () => {
    query.mockResolvedValue({ rows: [
      { id: 'p1', name: 'Ada', ring: 'core', cadence_days: 21, touchpoint_count: '3', linked_memory_count: '2' },
    ] });
    const person = await getPerson('p1');
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM tribe_touchpoints t');
    expect(sql).toContain('FROM tribe_memory_links ml');
    expect(params).toEqual(['p1']);
    expect(person).toMatchObject({ id: 'p1', touchpointCount: 3, linkedMemoryCount: 2 });
  });

  it('filters by ring with a single $1 parameter', async () => {
    await listPeople({ ring: 'core' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('ring = $1');
    expect(params).toEqual(['core']);
  });

  it('does not add a ring filter when ring is "all"', async () => {
    await listPeople({ ring: 'all' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).not.toContain('ring = $');
    expect(params).toEqual([]);
  });

  it('reuses one parameter across every search column, wrapped in %%', async () => {
    await listPeople({ search: 'ada' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('ILIKE $1');
    expect(params).toEqual(['%ada%']);
  });

  it('assigns sequential parameter indices for ring + search together', async () => {
    await listPeople({ ring: 'core', search: 'ada' });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('ring = $1');
    expect(sql).toContain('ILIKE $2');
    expect(params).toEqual(['core', '%ada%']);
  });
});

describe('tribe service — createTouchpoint', () => {
  beforeEach(() => {
    query.mockReset();
    withTransaction.mockReset();
  });

  it('persists the browser-local date independently from the UTC timestamp', async () => {
    const clientQuery = vi.fn().mockImplementation(async (sql) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ id: 'person-1' }] };
      if (sql.includes('INSERT INTO tribe_touchpoints')) {
        return { rows: [{ id: 'touch-1', person_id: 'person-1', happened_at: '2026-01-02T04:00:00.000Z' }] };
      }
      return { rows: [] };
    });
    withTransaction.mockImplementation(async (fn) => fn({ query: clientQuery }));

    await createTouchpoint('person-1', {
      happenedAt: '2026-01-02T04:00:00.000Z',
      localDate: '2026-01-01',
    });

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('SET last_contact_on = GREATEST'),
      ['person-1', '2026-01-01', ''],
    );
  });
});

describe('tribe service — personCadenceStatus', () => {
  it('external people are never overdue', () => {
    expect(personCadenceStatus({ ring: 'external', lastContact: daysAgo(999), cadenceDays: 7 }))
      .toMatchObject({ state: 'external', daysOverdue: 0 });
  });

  it('no touchpoint → missing with null daysOverdue', () => {
    const s = personCadenceStatus({ ring: 'core', lastContact: null, cadenceDays: 21 });
    expect(s.state).toBe('missing');
    expect(s.daysOverdue).toBeNull();
  });

  it('elapsed beyond cadence → overdue with positive daysOverdue', () => {
    const s = personCadenceStatus({ ring: 'support', lastContact: daysAgo(10), cadenceDays: 7 });
    expect(s.state).toBe('overdue');
    expect(s.daysOverdue).toBe(3);
  });

  it('within a week of cadence → soon', () => {
    expect(personCadenceStatus({ ring: 'core', lastContact: daysAgo(18), cadenceDays: 21 }).state).toBe('soon');
  });

  it('comfortably inside cadence → steady', () => {
    expect(personCadenceStatus({ ring: 'village', lastContact: daysAgo(2), cadenceDays: 90 }).state).toBe('steady');
  });
});

describe('tribe service — getCareSummary', () => {
  beforeEach(() => {
    query.mockReset();
  });

  // The care query projects only the cadence + response columns, so mock rows
  // carry exactly those snake_case columns and no full person entity.
  const row = (over) => ({
    id: over.id, name: over.name, ring: over.ring,
    cadence_days: over.cadence_days, last_contact_on: over.last_contact_on ?? null,
    channel: '',
  });

  it('projects only the cadence columns and excludes external people in SQL', async () => {
    query.mockResolvedValue({ rows: [] });
    await getCareSummary();
    const [sql] = query.mock.calls[0];
    expect(sql).toContain('SELECT id, name, ring, cadence_days, last_contact_on, channel');
    expect(sql).toContain("ring <> 'external'");
    expect(sql).toContain('deleted = FALSE');
    // Never the full entity, and never the 2N correlated counts (#6024).
    expect(sql).not.toContain('notes');
    expect(sql).not.toContain('COUNT(*)');
  });

  it('sorts missing first, then most-overdue', async () => {
    query.mockResolvedValue({ rows: [
      row({ id: 'a', name: 'Overdue Small', ring: 'support', cadence_days: 7, last_contact_on: daysAgo(10) }), // 3d overdue
      row({ id: 'b', name: 'Never', ring: 'core', cadence_days: 21, last_contact_on: null }),                  // missing
      row({ id: 'c', name: 'Overdue Big', ring: 'core', cadence_days: 21, last_contact_on: daysAgo(60) }),     // 39d overdue
      row({ id: 'd', name: 'Steady', ring: 'village', cadence_days: 90, last_contact_on: daysAgo(1) }),        // steady
    ] });

    const summary = await getCareSummary();
    expect(summary.hasPeople).toBe(true);
    expect(summary.peopleCount).toBe(4);
    expect(summary.overdueCount).toBe(3); // missing + 2 overdue
    expect(summary.overdue.map((p) => p.id)).toEqual(['b', 'c', 'a']);
    // Response shape the dashboard widget + proactive alert consume.
    expect(Object.keys(summary.overdue[1]).sort()).toEqual(
      ['channel', 'daysOverdue', 'id', 'lastContact', 'name', 'ring', 'state'],
    );
    expect(summary.overdue[1]).toMatchObject({ ring: 'core', state: 'overdue', daysOverdue: 39 });
  });

  it('renders a Date last_contact_on as an ISO date string', async () => {
    query.mockResolvedValue({ rows: [
      { id: 'a', name: 'A', ring: 'core', cadence_days: 21, last_contact_on: new Date('2020-01-02T00:00:00.000Z'), channel: 'sms' },
    ] });
    const summary = await getCareSummary();
    expect(summary.overdue[0].lastContact).toBe('2020-01-02');
    expect(summary.overdue[0].channel).toBe('sms');
  });

  it('respects the limit while still reporting the full overdueCount', async () => {
    query.mockResolvedValue({ rows: [
      row({ id: 'a', name: 'A', ring: 'core', cadence_days: 21, last_contact_on: daysAgo(60) }),
      row({ id: 'b', name: 'B', ring: 'core', cadence_days: 21, last_contact_on: daysAgo(50) }),
    ] });
    const summary = await getCareSummary(1);
    expect(summary.overdueCount).toBe(2);
    expect(summary.overdue).toHaveLength(1);
  });

  it('reports hasPeople false for an empty tribe', async () => {
    query.mockResolvedValue({ rows: [] });
    const summary = await getCareSummary();
    expect(summary.hasPeople).toBe(false);
    expect(summary.overdueCount).toBe(0);
  });
});

describe('tribe service — createPerson', () => {
  beforeEach(() => {
    query.mockReset();
  });

  it('resolves the ring-aware default cadence and normalizes a tag string', async () => {
    query.mockResolvedValue({
      rows: [{ id: 'p1', name: 'Ada', ring: 'core', cadence_days: 21, tags: ['a', 'b'] }],
    });
    await createPerson({ name: 'Ada', ring: 'core', tags: 'a, b' });

    const [, params] = query.mock.calls[0];
    // INSERT param order: id,name,relationship,ring,cadence_days,last_contact,
    // channel,energy,tags,emails,next_move,notes
    expect(params[3]).toBe('core');
    expect(params[4]).toBe(DEFAULT_RING_CADENCE.core); // 21, not the flat SQL default
    expect(params[8]).toEqual(['a', 'b']);
  });

  it('normalizes emails to a lowercased de-duplicated array on insert', async () => {
    query.mockResolvedValue({ rows: [{ id: 'p1', name: 'Ada', ring: 'tribe', cadence_days: 45 }] });
    await createPerson({ name: 'Ada', emails: [' Ada@Work.com ', 'ada@work.com', 'GRACE@x.io'] });
    const [, params] = query.mock.calls[0];
    expect(params[9]).toEqual(['ada@work.com', 'grace@x.io']); // emails at $10
  });
});

describe('tribe service — normalizeEmails', () => {
  it('lowercases, trims, splits a comma string, and de-dupes', () => {
    expect(normalizeEmails('A@x.com, a@x.com , ,B@Y.io')).toEqual(['a@x.com', 'b@y.io']);
  });
  it('handles an array and drops empties', () => {
    expect(normalizeEmails([' A@x.com ', '', 'a@X.com'])).toEqual(['a@x.com']);
  });
  it('returns [] for nullish', () => {
    expect(normalizeEmails(null)).toEqual([]);
    expect(normalizeEmails(undefined)).toEqual([]);
  });
});

describe('tribe service — rowToPerson emails', () => {
  it('maps the emails array and defaults to []', () => {
    expect(rowToPerson({ id: 'p', name: 'N', ring: 'tribe', cadence_days: 45, emails: ['a@x.com'] }).emails)
      .toEqual(['a@x.com']);
    expect(rowToPerson({ id: 'p', name: 'N', ring: 'tribe', cadence_days: 45 }).emails).toEqual([]);
  });
});

describe('tribe service — autoLogTouchpoints', () => {
  beforeEach(() => {
    emitToOperators.mockClear();
    query.mockReset();
    withTransaction.mockReset();
    getUserTimezone.mockClear();
  });

  // One tracked person "Ada" with a known email; listPeople() is the first query.
  function mockPeople() {
    query.mockResolvedValue({ rows: [
      { id: 'ada', name: 'Ada', ring: 'tribe', cadence_days: 45, emails: ['ada@work.com'] },
    ] });
  }

  it('inserts matched candidates in one transaction and updates only newly inserted contact days', async () => {
    mockPeople();
    // The middle candidate conflicts in Postgres and must contribute no contact date.
    const clientQuery = vi.fn().mockImplementation(async (sql, [ids, personIds]) => ({
      rows: sql.includes('INSERT INTO tribe_touchpoints')
        ? [0, 2].map((index) => ({ id: ids[index], person_id: personIds[index] }))
        : [],
    }));
    withTransaction.mockImplementation(async (fn) => fn({ query: clientQuery }));

    const result = await autoLogTouchpoints([
      { identities: [{ email: 'ada@work.com' }], dedupeKey: 'cal:a:e1', happenedAt: '2026-06-02T01:00:00Z' },
      { identities: [{ email: 'ada@work.com' }], dedupeKey: 'cal:a:e2', happenedAt: '2026-06-30T01:00:00Z' },
      { identities: [{ email: 'ada@work.com' }], dedupeKey: 'cal:a:e3', happenedAt: '2026-06-03T01:00:00Z' },
      { identities: [{ email: 'unknown@example.com' }], dedupeKey: 'cal:a:e4' },
    ]);

    expect(result).toEqual({ created: 2, matched: 3 });
    expect(emitToOperators).toHaveBeenCalledTimes(1);
    expect(emitToOperators).toHaveBeenCalledWith('tribe:changed', {});
    expect(getUserTimezone).toHaveBeenCalledTimes(1);
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(clientQuery).toHaveBeenLastCalledWith(
      expect.stringContaining('SET last_contact_on'),
      [['ada', 'ada'], ['2026-06-01', '2026-06-02']],
    );
  });

  it('counts a matched-but-duplicate insert (ON CONFLICT no row) as matched, not created', async () => {
    mockPeople();
    // INSERT returns no row → duplicate; UPDATE must not run.
    const clientQuery = vi.fn().mockResolvedValue({ rows: [] });
    withTransaction.mockImplementation(async (fn) => fn({ query: clientQuery }));

    const result = await autoLogTouchpoints([
      { identities: [{ email: 'ada@work.com' }], source: 'message', dedupeKey: 'msg:a:t:2026-06-01' },
    ]);

    expect(result).toEqual({ created: 0, matched: 1 });
    expect(emitToOperators).not.toHaveBeenCalled();
    // No last-contact advance on a duplicate.
    expect(clientQuery).not.toHaveBeenCalledWith(expect.stringContaining('SET last_contact_on = GREATEST'), expect.anything());
  });

  it('skips candidates without a dedupeKey (idempotency required)', async () => {
    mockPeople();
    const result = await autoLogTouchpoints([{ identities: [{ email: 'ada@work.com' }], source: 'calendar' }]);
    expect(result).toEqual({ created: 0, matched: 0 });
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('is a no-op when nothing is tracked', async () => {
    query.mockResolvedValue({ rows: [] });
    const result = await autoLogTouchpoints([
      { identities: [{ email: 'ada@work.com' }], dedupeKey: 'cal:a:e1' },
    ]);
    expect(result).toEqual({ created: 0, matched: 0 });
  });

  it('returns zeros for an empty batch without touching the DB', async () => {
    const result = await autoLogTouchpoints([]);
    expect(result).toEqual({ created: 0, matched: 0 });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('tribe service — findDuplicateTribeIdentifiers (#5908)', () => {
  it('flags an email shared by two people, case-insensitively', () => {
    const report = findDuplicateTribeIdentifiers([
      { id: 'p1', name: 'Ada', emails: ['Alice@Example.com'], phones: [] },
      { id: 'p2', name: 'Bea', emails: ['alice@example.com'], phones: [] },
    ]);
    expect(report.emails).toEqual([
      { identifier: 'alice@example.com', people: [{ id: 'p1', name: 'Ada' }, { id: 'p2', name: 'Bea' }] },
    ]);
    expect(report.phones).toEqual([]);
  });

  it('flags a phone shared by two people despite different formatting', () => {
    const report = findDuplicateTribeIdentifiers([
      { id: 'p1', name: 'Ada', emails: [], phones: ['(555) 010-0199'] },
      { id: 'p2', name: 'Bea', emails: [], phones: ['+15550100199'] },
    ]);
    expect(report.phones).toEqual([
      { identifier: '+15550100199', people: [{ id: 'p1', name: 'Ada' }, { id: 'p2', name: 'Bea' }] },
    ]);
  });

  it('does not flag a person against themself, even with a near-duplicate raw value', () => {
    const report = findDuplicateTribeIdentifiers([
      { id: 'p1', name: 'Ada', emails: ['Alice@Example.com', 'alice@example.com'], phones: [] },
    ]);
    expect(report.emails).toEqual([]);
  });

  it('reports nothing for a unique roster', () => {
    const report = findDuplicateTribeIdentifiers([
      { id: 'p1', name: 'Ada', emails: ['ada@x.com'], phones: ['+15551234567'] },
      { id: 'p2', name: 'Bea', emails: ['bea@x.com'], phones: ['+15557654321'] },
    ]);
    expect(report).toEqual({ emails: [], phones: [] });
  });

  it('handles an empty roster', () => {
    expect(findDuplicateTribeIdentifiers([])).toEqual({ emails: [], phones: [] });
    expect(findDuplicateTribeIdentifiers(undefined)).toEqual({ emails: [], phones: [] });
  });
});

describe('tribe service — checkDuplicateTribeIdentifiers', () => {
  beforeEach(() => {
    query.mockReset();
  });

  it('loads through listPeople (soft-deleted people already excluded) and reduces to a report', async () => {
    query.mockResolvedValue({ rows: [
      { id: 'p1', name: 'Ada', ring: 'core', cadence_days: 21, emails: ['shared@x.com'] },
      { id: 'p2', name: 'Bea', ring: 'core', cadence_days: 21, emails: ['shared@x.com'] },
    ] });
    const report = await checkDuplicateTribeIdentifiers();
    const [sql] = query.mock.calls[0];
    expect(sql).toContain('deleted = FALSE');
    expect(report.emails).toEqual([
      { identifier: 'shared@x.com', people: [{ id: 'p1', name: 'Ada' }, { id: 'p2', name: 'Bea' }] },
    ]);
  });
});

it('purges Signal touchpoints by exact source and conversation metadata, including audit snapshots', async () => {
  const transactionQuery = vi.fn()
    .mockResolvedValueOnce({ rows: [{ id: 'example-touchpoint' }] })
    .mockResolvedValueOnce({ rowCount: 2 });
  withTransaction.mockImplementationOnce((work) => work({ query: transactionQuery }));
  emitToOperators.mockClear();
  expect(await deleteAutoTouchpoints({ signalConversationId: 'opaque:%_id:child' })).toEqual({ touchpoints: 1, auditRows: 2 });
  expect(emitToOperators).toHaveBeenCalledTimes(1);
  expect(emitToOperators).toHaveBeenCalledWith('tribe:changed', {});
  expect(transactionQuery).toHaveBeenNthCalledWith(1,
    expect.stringContaining("source = 'signal' AND metadata->>'conversationId' = $1"), ['opaque:%_id:child']);
  expect(transactionQuery).toHaveBeenNthCalledWith(2, expect.stringContaining('DELETE FROM record_audit'), ['opaque:%_id:child', ['example-touchpoint']]);
});

it('scopes calendar subcalendar touchpoint erasure to accountId and source=calendar without widening to the whole account (#18229)', async () => {
  withTransaction.mockReset();
  for (const invalid of [
    { subcalendarIds: ['cal-off'] },
    { calendarEventIds: ['evt-1'] },
    { accountId: 'acct-1', subcalendarIds: [] },
    { accountId: 'acct-1', subcalendarIds: [], calendarEventIds: [] },
  ]) {
    expect(await deleteAutoTouchpoints(invalid)).toEqual({ touchpoints: 0, auditRows: 0 });
  }
  expect(withTransaction).not.toHaveBeenCalled();

  const transactionQuery = vi.fn()
    .mockResolvedValueOnce({ rows: [{ id: 'tp-1' }, { id: 'tp-2' }] })
    .mockResolvedValueOnce({ rowCount: 4 });
  withTransaction.mockImplementationOnce((work) => work({ query: transactionQuery }));

  expect(await deleteAutoTouchpoints({
    accountId: 'acct-1',
    subcalendarIds: ['cal-off'],
    calendarEventIds: ['evt-legacy'],
  })).toEqual({ touchpoints: 2, auditRows: 4 });

  const [sql, params] = transactionQuery.mock.calls[0];
  expect(sql).toContain("source = 'calendar' AND calendar_account_id = $1");
  expect(sql).toContain(
    "(metadata->>'subcalendarId' = ANY($2::text[]) OR (NULLIF(metadata->>'subcalendarId', '') IS NULL AND calendar_event_id = ANY($3::text[])))",
  );
  expect(sql).not.toContain("source = 'message'");
  expect(params).toEqual(['acct-1', ['cal-off'], ['evt-legacy']]);
  expect(transactionQuery).toHaveBeenNthCalledWith(2, expect.stringContaining('DELETE FROM record_audit'), [...params, ['tp-1', 'tp-2']]);
});

describe('tribe service — deleteAutoTouchpoints source + range selection', () => {
  beforeEach(() => {
    withTransaction.mockReset();
  });

  it.each(['calendar', 'imessage', 'signal'])('deletes auto-logged %s touchpoints and audit rows in range while preserving manual rows', async (source) => {
    const transactionQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'tp-auto' }] })
      .mockResolvedValueOnce({ rowCount: 2 });
    withTransaction.mockImplementationOnce((work) => work({ query: transactionQuery }));

    const result = await deleteAutoTouchpoints({
      source,
      from: '2026-07-01T00:00:00Z',
      to: '2026-07-08T00:00:00Z',
    });

    expect(result).toEqual({ touchpoints: 1, auditRows: 2 });
    const [sql, params] = transactionQuery.mock.calls[0];
    expect(sql).toContain("(source = $1 AND dedupe_key IS NOT NULL) AND COALESCE((metadata->>'originalHappenedAt')::timestamptz, happened_at) >= $2");
    expect(params).toEqual([source, '2026-07-01T00:00:00.000Z', '2026-07-08T00:00:00.000Z']);
    expect(transactionQuery).toHaveBeenNthCalledWith(2, expect.stringContaining('DELETE FROM record_audit'), [...params, ['tp-auto']]);
  });

  it.each(['gmail', 'outlook', 'teams'])('scopes %s auto-touchpoint erasure to message sync rows by channel and optional range', async (source) => {
    const transactionQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'tp-msg' }] })
      .mockResolvedValueOnce({ rowCount: 1 });
    withTransaction.mockImplementationOnce((work) => work({ query: transactionQuery }));

    const result = await deleteAutoTouchpoints({ source, from: '2026-07-01T00:00:00Z' });

    expect(result).toEqual({ touchpoints: 1, auditRows: 1 });
    const [sql, params] = transactionQuery.mock.calls[0];
    expect(sql).toContain("(source = 'message' AND dedupe_key LIKE 'msg:%' AND LOWER(channel) = $1) AND COALESCE(");
    expect(params).toEqual([source, '2026-07-01T00:00:00.000Z']);
    expect(transactionQuery).toHaveBeenNthCalledWith(2, expect.stringContaining('DELETE FROM record_audit'), [...params, ['tp-msg']]);
  });

  it('refuses manual/unsupported sources, date-only wipes, and invalid timestamps', async () => {
    for (const selector of [
      { source: 'user' },
      { source: 'location' },
      { source: 'spotify' },
      { from: '2026-07-01T00:00:00Z', to: '2026-07-08T00:00:00Z' },
      { source: 'gmail', from: 'not-a-date' },
      { source: 'calendar', to: 'not-a-date' },
    ]) {
      expect(await deleteAutoTouchpoints(selector)).toEqual({ touchpoints: 0, auditRows: 0 });
    }
    expect(withTransaction).not.toHaveBeenCalled();
  });
});

describe('tribe service — importPersonByIdentifiers change event', () => {
  it('emits tribe:changed once for a created person and not for an existing match', async () => {
    emitToOperators.mockClear();
    withTransaction.mockResolvedValueOnce({ person: { id: 'new-person' }, created: true });
    await importPersonByIdentifiers({ name: 'Example', phones: [], emails: [] });
    expect(emitToOperators).toHaveBeenCalledTimes(1);
    expect(emitToOperators).toHaveBeenCalledWith('tribe:changed', { personId: 'new-person' });

    emitToOperators.mockClear();
    withTransaction.mockResolvedValueOnce({ person: { id: 'old' }, created: false, reason: 'phone-match' });
    await importPersonByIdentifiers({ name: 'Example', phones: [], emails: [] });
    expect(emitToOperators).not.toHaveBeenCalled();
  });
});

describe('tribe service — deleteAutoTouchpoints inside a caller transaction', () => {
  it('emits tribe:changed only after the caller commits', async () => {
    emitToOperators.mockClear();
    const client = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'example-touchpoint' }] })
      .mockResolvedValueOnce({ rowCount: 1 }) };
    expect(await deleteAutoTouchpoints({ signalConversationId: 'example', client })).toEqual({ touchpoints: 1, auditRows: 1 });
    expect(emitToOperators).not.toHaveBeenCalled();
    expect(afterTransactionCommitOnce).toHaveBeenCalledTimes(1);
    expect(afterTransactionCommitOnce.mock.calls[0][0]).toBe(client);
    afterTransactionCommitOnce.mock.calls[0][2]();
    expect(emitToOperators).toHaveBeenCalledTimes(1);
    expect(emitToOperators).toHaveBeenCalledWith('tribe:changed', {});
  });
});
