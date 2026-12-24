/**
 * Postgres-backed proof for #8451: `tribe_people.last_contact_on` (a `DATE`)
 * must not drift by a day depending on the server process's UTC offset.
 *
 * Before the fix, node-pg had no type parser registered for `DATE` (OID 1082),
 * so it returned `last_contact_on` as a JS `Date` at LOCAL midnight. Every
 * read-modify-write of a person (`getPerson` → `updatePerson`) then re-derived
 * the date with `toISOString().slice(0, 10)`, which is the PREVIOUS calendar
 * day on any server east of UTC (e.g. Europe/Berlin) — so saving a person's
 * notes silently aged their last-contact date by one day, every time.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`
 * (registered in vitest.config.db.js). Every assertion is scoped to this run's
 * own ids so concurrent suites sharing the test DB are unaffected. Fixtures use
 * placeholder names and handles only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import * as tribe from './tribe.js';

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
const runDb = requireDbOrSkip('services/tribe.db.test', dbReady, skipReason);

const nonce = `tribedate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const createdPersonIds = [];

afterAll(async () => {
  if (!dbReady) return;
  if (createdPersonIds.length) {
    await query('DELETE FROM tribe_people WHERE id = ANY($1::uuid[])', [createdPersonIds]).catch(() => {});
  }
  await close();
});

// Force the process onto a UTC+ timezone (matching the acceptance criterion) so
// this test reproduces the drift the un-registered DATE type parser caused,
// regardless of the machine actually running the suite.
let originalTZ;
beforeAll(() => {
  originalTZ = process.env.TZ;
  process.env.TZ = 'Europe/Berlin';
});
afterAll(() => {
  if (originalTZ === undefined) delete process.env.TZ;
  else process.env.TZ = originalTZ;
});

describe.skipIf(!runDb)('tribe last_contact_on — UTC-offset round-trip (#8451)', () => {
  it('leaves last_contact_on unchanged across a read-modify-write that never touches it', async () => {
    const person = await tribe.createPerson({ name: `Example Person ${nonce}` });
    createdPersonIds.push(person.id);
    await tribe.createTouchpoint(person.id, { happenedAt: '2026-06-15T12:00:00.000Z', channel: 'call' });

    const before = await tribe.getPerson(person.id);
    expect(before.lastContact).toBe('2026-06-15');

    // A save that never mentions lastContact must not perturb it — this is
    // exactly the updatePerson(id, { notes }) path #8451 flagged.
    const updated = await tribe.updatePerson(person.id, { notes: 'updated notes' });
    expect(updated.lastContact).toBe('2026-06-15');

    const after = await tribe.getPerson(person.id);
    expect(after.lastContact).toBe('2026-06-15');
  });

  it('stores the raw YYYY-MM-DD DATE value as a string, not a JS Date at local midnight', async () => {
    const person = await tribe.createPerson({ name: `Example Person ${nonce}-raw` });
    createdPersonIds.push(person.id);
    await tribe.createTouchpoint(person.id, { happenedAt: '2026-03-01T08:00:00.000Z', channel: 'call' });

    const { rows } = await query('SELECT last_contact_on FROM tribe_people WHERE id = $1', [person.id]);
    expect(typeof rows[0].last_contact_on).toBe('string');
    expect(rows[0].last_contact_on).toBe('2026-03-01');
  });

  it('does not roll back a last_contact_on advance committed while updatePerson is in flight (#15356)', async () => {
    const person = await tribe.createPerson({ name: `Example Person ${nonce}-race`, lastContact: '2026-01-01' });
    createdPersonIds.push(person.id);

    let pending;
    await withTransaction(async (client) => {
      await client.query('SELECT 1 FROM tribe_people WHERE id = $1 FOR UPDATE', [person.id]);
      pending = tribe.updatePerson(person.id, { notes: 'edited notes' });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await client.query("UPDATE tribe_people SET last_contact_on = '2026-06-15' WHERE id = $1", [person.id]);
    });
    const updated = await pending;

    expect(updated.notes).toBe('edited notes');
    expect(updated.lastContact).toBe('2026-06-15');
  });

  it('still applies an explicit earlier lastContact correction (#15356)', async () => {
    const person = await tribe.createPerson({ name: `Example Person ${nonce}-fix`, lastContact: '2026-06-15' });
    createdPersonIds.push(person.id);
    const updated = await tribe.updatePerson(person.id, { lastContact: '2026-05-01' });
    expect(updated.lastContact).toBe('2026-05-01');
  });
});

describe.skipIf(!runDb)('tribe batch auto-logging', () => {
  it('keeps the first occurrence per person and advances contact dates only for inserted rows', async () => {
    const primaryEmail = `primary-${nonce}@example.com`;
    const secondaryEmail = `secondary-${nonce}@example.com`;
    const primary = await tribe.createPerson({
      name: 'Example Primary', emails: [primaryEmail], channel: 'call', lastContact: '2026-09-01',
    });
    createdPersonIds.push(primary.id);
    const secondary = await tribe.createPerson({
      name: 'Example Secondary', emails: [secondaryEmail], channel: 'email', lastContact: '2026-09-15',
    });
    createdPersonIds.push(secondary.id);
    await tribe.autoLogTouchpoints([{ identities: [primaryEmail], happenedAt: '2026-09-01', dedupeKey: 'existing', source: 'message' }]);

    const shared = {
      identities: [primaryEmail, secondaryEmail],
      happenedAt: '2026-09-02',
      dedupeKey: 'shared',
      source: 'calendar',
      channel: 'video',
      summary: 'Example event',
      calendarAccountId: 'example-account',
      calendarEventId: 'example-event',
      metadata: { subcalendarId: 'example-subcalendar', labels: ['group', 'weekly'] },
    };
    const candidates = [
      shared,
      { ...shared, happenedAt: '2026-09-08', summary: 'Duplicate event' },
      { identities: [primaryEmail], happenedAt: '2026-10-01', dedupeKey: 'existing' },
      { identities: [primaryEmail], happenedAt: '2026-09-03', dedupeKey: 'later', source: 'message' },
    ];

    expect(await tribe.autoLogTouchpoints(candidates)).toEqual({ created: 3, matched: 6 });
    expect(await tribe.autoLogTouchpoints(candidates)).toEqual({ created: 0, matched: 6 });
    expect(await tribe.getPerson(primary.id)).toMatchObject({ lastContact: '2026-09-03', channel: 'call' });
    expect(await tribe.getPerson(secondary.id)).toMatchObject({ lastContact: '2026-09-15', channel: 'email' });
    const secondaryTouchpoints = await tribe.listTouchpoints(secondary.id);
    expect(secondaryTouchpoints).toMatchObject([{
      source: shared.source,
      channel: shared.channel,
      summary: shared.summary,
      calendarAccountId: shared.calendarAccountId,
      calendarEventId: shared.calendarEventId,
      metadata: { ...shared.metadata, contactDay: expect.any(String) },
    }]);
    expect(await tribe.listTouchpoints(primary.id)).toHaveLength(3);
  });
});


describe.skipIf(!runDb)('tribe touchpoint edit and delete (#25516)', () => {
  const make = async (label, extra = {}) => {
    const person = await tribe.createPerson({ name: `Example ${label} ${nonce}`, ...extra });
    createdPersonIds.push(person.id);
    return person;
  };
  const log = (personId, day) => tribe.createTouchpoint(personId, { happenedAt: `${day}T12:00:00.000Z`, localDate: day, summary: 'Example note' });
  const lastContact = async (id) => (await tribe.getPerson(id)).lastContact;

  it('restores the hand-set date, then an earlier touchpoint, as newer ones are deleted', async () => {
    const person = await make('delete', { lastContact: '2026-03-01' });
    const older = await log(person.id, '2026-04-01');
    const newest = await log(person.id, '2026-05-01');

    expect(await tribe.deleteTouchpoint(person.id, newest.id)).toBe(true);
    expect(await lastContact(person.id)).toBe('2026-04-01');
    expect(await tribe.deleteTouchpoint(person.id, older.id)).toBe(true);
    expect(await lastContact(person.id)).toBe('2026-03-01');
    expect(await tribe.deleteTouchpoint(person.id, older.id)).toBe(false);
  });

  it('keeps a date written before the hand-set column existed', async () => {
    const person = await make('legacy', { lastContact: '2026-03-01' });
    await query('UPDATE tribe_people SET last_contact_manual_on = NULL WHERE id = $1', [person.id]);
    const touch = await log(person.id, '2026-05-01');
    await tribe.deleteTouchpoint(person.id, touch.id);
    expect(await lastContact(person.id)).toBe('2026-03-01');
  });

  it('saves a backdated note and moves the date when an edit re-dates the newest touchpoint', async () => {
    const person = await make('edit');
    const first = await log(person.id, '2026-04-01');
    const backdated = await log(person.id, '2026-02-01');
    expect(await lastContact(person.id)).toBe('2026-04-01');

    const edited = await tribe.updateTouchpoint(person.id, first.id, { happenedAt: '2026-01-15T12:00:00.000Z', localDate: '2026-01-15', summary: 'Edited note' });
    expect(edited.summary).toBe('Edited note');
    expect(await lastContact(person.id)).toBe('2026-02-01');
    await tribe.updateTouchpoint(person.id, backdated.id, { happenedAt: '2026-06-01T12:00:00.000Z', localDate: '2026-06-01' });
    expect(await lastContact(person.id)).toBe('2026-06-01');
  });

  // A person as an install from before this change holds them: touchpoints with no
  // contact day and nothing saying which date was set by hand.
  const legacy = async (label, lastContactOn, instants) => {
    const person = await make(label);
    const ids = [];
    for (const happenedAt of instants) {
      const { rows: [row] } = await query(
        `INSERT INTO tribe_touchpoints (person_id, happened_at, source, summary) VALUES ($1, $2, 'user', 'Example note') RETURNING id`,
        [person.id, happenedAt],
      );
      ids.push(row.id);
    }
    await query('UPDATE tribe_people SET last_contact_on = $2 WHERE id = $1', [person.id, lastContactOn]);
    return { person, ids };
  };

  it('keeps a pre-upgrade hand-set date that is earlier than the misclick it corrected', async () => {
    const { person, ids } = await legacy('legacy-earlier', '2026-04-15', ['2026-04-01T12:00:00Z', '2026-05-01T12:00:00Z']);
    await tribe.deleteTouchpoint(person.id, ids[1]);
    expect(await lastContact(person.id)).toBe('2026-04-15');
  });

  it('moves a pre-upgrade date back when the misclick was logged in another timezone', async () => {
    // 20:00 UTC on 05-01 is already 05-02 for a browser east of UTC, which is what was stored.
    const { person, ids } = await legacy('legacy-zone', '2026-05-02', ['2026-04-01T12:00:00Z', '2026-05-01T20:00:00Z']);
    await tribe.deleteTouchpoint(person.id, ids[1]);
    expect(await lastContact(person.id)).toBe('2026-04-01');
  });

  it('moves a pre-upgrade date back when the timezone changed under an auto-logged event', async () => {
    // 22:30 on 05-01 in Los Angeles, stored as 05-01; any zone from New York east computes 05-02.
    const { person, ids } = await legacy('legacy-synced', '2026-05-01', ['2026-04-01T12:00:00Z', '2026-05-02T05:30:00Z']);
    await query(`UPDATE tribe_touchpoints SET source = 'calendar', dedupe_key = $2 WHERE id = $1`, [ids[1], `cal:${nonce}:legacy`]);
    await tribe.deleteTouchpoint(person.id, ids[1]);
    expect(await lastContact(person.id)).toBe('2026-04-01');
  });

  it('returns to a hand-set date that is earlier than an existing touchpoint', async () => {
    const person = await make('correction');
    await log(person.id, '2026-05-01');
    await tribe.updatePerson(person.id, { lastContact: '2026-04-15' });
    const later = await log(person.id, '2026-05-10');
    expect(await lastContact(person.id)).toBe('2026-05-10');
    await tribe.deleteTouchpoint(person.id, later.id);
    expect(await lastContact(person.id)).toBe('2026-04-15');
  });

  it('does not jump forward past a hand-set date when a newer touchpoint is deleted', async () => {
    const person = await make('no-jump');
    await log(person.id, '2026-05-01');
    const newest = await log(person.id, '2026-05-10');
    await tribe.updatePerson(person.id, { lastContact: '2026-04-15' });
    await tribe.deleteTouchpoint(person.id, newest.id);
    expect(await lastContact(person.id)).toBe('2026-04-15');
  });

  const snapshotCount = async (id) => Number((await query(
    `SELECT COUNT(*) FROM record_audit WHERE table_name = 'tribe_touchpoints' AND record_id = $1`, [id],
  )).rows[0].count);

  // Dated in 1999 so the unscoped range erase can only reach this suite's rows.
  const synced = async (label) => {
    const email = `${label}-${nonce}@example.com`;
    const person = await make(label, { emails: [email] });
    await tribe.autoLogTouchpoints([{ identities: [email], happenedAt: '1999-05-05T12:00:00.000Z', dedupeKey: `imsg:${label}-${nonce}:1`, source: 'imessage', summary: 'Example subject' }]);
    const [row] = await tribe.listTouchpoints(person.id);
    return { person, row };
  };

  it('erases the snapshot of a touchpoint deleted before its source was erased', async () => {
    const { person, row } = await synced('erase-deleted');
    await tribe.deleteTouchpoint(person.id, row.id);
    expect(await snapshotCount(row.id)).toBe(1);
    await tribe.deleteAutoTouchpoints({ dedupePrefix: `imsg:erase-deleted-${nonce}:` });
    expect(await snapshotCount(row.id)).toBe(0);
  });

  it('erases a re-dated auto-logged touchpoint by the date its source gave it', async () => {
    const { person, row } = await synced('erase-redated');
    await tribe.updateTouchpoint(person.id, row.id, { happenedAt: '1998-01-10T12:00:00.000Z', localDate: '1998-01-10' });
    await tribe.deleteAutoTouchpoints({ source: 'imessage', from: '1999-05-01', to: '1999-06-01' });
    expect(await tribe.listTouchpoints(person.id)).toEqual([]);
    expect(await snapshotCount(row.id)).toBe(0);
  });

  it('refuses another person\'s touchpoint and keeps overlapping writes consistent', async () => {
    const owner = await make('owner');
    const other = await make('other');
    const touch = await log(owner.id, '2026-04-01');
    expect(await tribe.updateTouchpoint(other.id, touch.id, { summary: 'x' })).toBeNull();
    expect(await tribe.deleteTouchpoint(other.id, touch.id)).toBe(false);
    expect((await tribe.listTouchpoints(owner.id))[0].summary).toBe('Example note');

    await Promise.all([tribe.deleteTouchpoint(owner.id, touch.id), log(owner.id, '2026-03-01'), log(owner.id, '2026-02-01')]);
    expect(await lastContact(owner.id)).toBe('2026-03-01');
    expect(await tribe.listTouchpoints(owner.id)).toHaveLength(2);
  });

  it('pages through touchpoints that share an instant without skipping or repeating', async () => {
    const person = await make('paging');
    for (const day of ['2026-03-01', '2026-03-02', '2026-03-02', '2026-03-03']) await log(person.id, day);
    const seen = [];
    for (let before = null, page; (page = await tribe.listTouchpoints(person.id, 1, before)).length; before = page[0]) {
      seen.push(page[0].id);
    }
    expect(new Set(seen).size).toBe(4);
  });

  it('does not let a re-sync bring back a deleted auto-logged touchpoint', async () => {
    const email = `suppressed-${nonce}@example.com`;
    const person = await make('suppressed', { emails: [email] });
    const candidate = { identities: [email], happenedAt: '2026-05-01T12:00:00.000Z', dedupeKey: `cal:example:${nonce}`, source: 'calendar' };
    await tribe.autoLogTouchpoints([candidate]);
    const [logged] = await tribe.listTouchpoints(person.id);
    await tribe.deleteTouchpoint(person.id, logged.id);

    expect(await tribe.autoLogTouchpoints([candidate])).toEqual({ created: 0, matched: 1 });
    expect(await tribe.listTouchpoints(person.id)).toEqual([]);
    expect(await lastContact(person.id)).toBeNull();
  });
});

describe.skipIf(!runDb)('tribe memory link note (#26540)', () => {
  it('keeps the stored note when the same memory is linked again without one, and replaces it when a note is typed', async () => {
    const person = await tribe.createPerson({ name: `Example Person ${nonce}-link` });
    createdPersonIds.push(person.id);
    const { rows } = await query(
      "INSERT INTO memories (type, content) VALUES ('fact', 'Example memory for link note') RETURNING id",
    );
    const memoryId = rows[0].id;

    await tribe.linkMemory(person.id, memoryId, 'Met at the summer picnic');

    await tribe.linkMemory(person.id, memoryId);
    let stored = await query('SELECT note FROM tribe_memory_links WHERE person_id = $1 AND memory_id = $2', [person.id, memoryId]);
    expect(stored.rows[0].note).toBe('Met at the summer picnic');

    await tribe.linkMemory(person.id, memoryId, '   ');
    stored = await query('SELECT note FROM tribe_memory_links WHERE person_id = $1 AND memory_id = $2', [person.id, memoryId]);
    expect(stored.rows[0].note).toBe('Met at the summer picnic');

    await tribe.linkMemory(person.id, memoryId, 'Birthday context');
    stored = await query('SELECT note FROM tribe_memory_links WHERE person_id = $1 AND memory_id = $2', [person.id, memoryId]);
    expect(stored.rows[0].note).toBe('Birthday context');

    await query('DELETE FROM memories WHERE id = $1', [memoryId]).catch(() => {});
  });
});

describe.skipIf(!runDb)('Tribe palette search', () => {
  it('matches literal fields, projects safe display data and skips deleted contacts', async () => {
    const marker = `${nonce}%_`;
    const matching = await tribe.createPerson({ name: 'Example match', notes: marker, emails: ['test@example.com'] });
    createdPersonIds.push(matching.id);
    const similar = await tribe.createPerson({ name: 'Example nonmatch', notes: `${nonce}ab` });
    createdPersonIds.push(similar.id);
    const deleted = await tribe.createPerson({ name: 'Example deleted', relationship: marker });
    createdPersonIds.push(deleted.id);
    await tribe.deletePerson(deleted.id);
    expect(await tribe.searchPeople(marker, 5)).toEqual([
      { id: matching.id, name: 'Example match', relationship: '', notes: marker },
    ]);
  });
});
