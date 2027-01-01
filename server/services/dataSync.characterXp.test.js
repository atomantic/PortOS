/**
 * Character federation — cumulative XP accounting across independent histories (#9819).
 *
 * `xp` is a cumulative scalar that each grant bumps alongside an identified event. The merge
 * used `Math.max` on the counters while UNIONING the events, so two machines that each took a
 * different grant while disconnected kept both events but only the larger counter — the lesser
 * grant vanished from `xp` for good, with no local write race involved (the sequence is
 * strictly serial, so a write queue would not help).
 *
 * These tests drive the real federation boundary: a peer's record is written to
 * `character.json`, its wire snapshot is read through `getSnapshot('character')`, and a
 * snapshot is delivered with `applyRemote('character')`, so the wire projection, the merge,
 * and the persisted record are all the production code.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup, tempRoot } = mockPathsDataRoot({ prefix: 'portos-datasync-character-xp-' });

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makeProxy(actual);
});

// Derived per-machine stats that the local writers attach to their result; not under test.
vi.mock('./characterSkills.js', () => ({ getCharacterSkills: async () => [] }));
vi.mock('./characterMetrics.js', () => ({ getCharacterMetrics: async () => [] }));

const dataSync = await import('./dataSync.js');
const { createDefaultCharacter, updateCharacterFields, addXP } = await import('./character.js');

const CHARACTER_FILE = join(tempRoot, 'character.json');

afterAll(cleanup);

beforeEach(async () => {
  await mkdir(tempRoot, { recursive: true });
});

let tick = 0;
const nextTimestamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();

// A grant exactly as the writers (addXP/addEvent/…) record it: counter bumped AND an
// identified event carrying the same amount.
const grant = (record, id, amount, extra = {}) => ({
  ...record,
  xp: record.xp + amount,
  events: [...record.events, { id, type: 'xp', description: `grant ${id}`, xp: amount, timestamp: nextTimestamp(), ...extra }],
  updatedAt: nextTimestamp(),
});

const baseRecord = (overrides = {}) => ({
  name: 'Example', class: '', xp: 0, hp: 15, maxHp: 15,
  events: [], syncedJiraTickets: [], syncedTaskIds: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const persist = (record) => writeFile(CHARACTER_FILE, JSON.stringify(record));
const readPersisted = async () => JSON.parse(await readFile(CHARACTER_FILE, 'utf8'));

// One federation hop: `remote`'s wire snapshot lands on a machine whose character.json is `local`.
async function deliver(local, remote) {
  await persist(remote);
  const { data: wire } = await dataSync.getSnapshot('character');
  await persist(local);
  const result = await dataSync.applyRemote('character', wire);
  return { result, persisted: await readPersisted() };
}

describe('dataSync character — cumulative XP across independent grants', () => {
  it('shared base 100 + independent +25 / +50 converges to 175 on both peers and stays there on redelivery', async () => {
    const shared = grant(baseRecord(), 'base', 100);
    const a = grant(shared, 'grant-a', 25);
    const b = grant(shared, 'grant-b', 50);

    const onA = await deliver(a, b);
    const onB = await deliver(b, a);

    expect(onA.persisted.xp).toBe(175);
    expect(onB.persisted.xp).toBe(175);
    expect(onA.persisted.events.map((e) => e.id).sort()).toEqual(['base', 'grant-a', 'grant-b']);

    // Each machine now receives the other's MERGED record, and the same snapshot again.
    const reA = await deliver(onA.persisted, onB.persisted);
    const reB = await deliver(onB.persisted, onA.persisted);
    const again = await deliver(reA.persisted, onB.persisted);
    expect(reA.persisted.xp).toBe(175);
    expect(reB.persisted.xp).toBe(175);
    expect(again.persisted.xp).toBe(175);
    // A redelivered snapshot changes nothing, so it must not rewrite the record.
    expect(again.result.applied).toBe(false);
  });

  it('counts a repeated event ID once, with the existing event LWW picking the winning copy', async () => {
    // The same grant id carries different payloads on each side; the later timestamp wins.
    const older = { id: 'dup', type: 'xp', description: 'old copy', xp: 25, timestamp: '2026-02-01T00:00:00.000Z' };
    const newer = { ...older, description: 'new copy', xp: 40, timestamp: '2026-02-02T00:00:00.000Z' };
    const a = baseRecord({ xp: 25, events: [older] });
    const b = baseRecord({ xp: 40, events: [newer] });

    const { persisted } = await deliver(a, b);

    expect(persisted.events).toHaveLength(1);
    expect(persisted.events[0].description).toBe('new copy');
    expect(persisted.xp).toBe(40);
  });
});

describe('dataSync character — legacy XP the event ledger does not explain', () => {
  it('retains a legacy baseline with no events exactly once (not summed across peers)', async () => {
    const { persisted } = await deliver(baseRecord({ xp: 300 }), baseRecord({ xp: 300 }));
    expect(persisted.xp).toBe(300);
  });

  it('keeps the shared legacy baseline once while counting each side\'s independent grant', async () => {
    const legacy = baseRecord({ xp: 300 });
    const a = grant(legacy, 'grant-a', 25);
    const b = grant(legacy, 'grant-b', 50);

    const onA = await deliver(a, b);
    const onB = await deliver(b, a);

    expect(onA.persisted.xp).toBe(375);
    expect(onB.persisted.xp).toBe(375);
  });

  it('keeps a baseline that only the incomplete-ledger side carries', async () => {
    // A has 100 XP from before events existed; B is a fresh machine with one grant.
    const a = baseRecord({ xp: 100 });
    const b = grant(baseRecord(), 'grant-b', 50);

    expect((await deliver(a, b)).persisted.xp).toBe(150);
    expect((await deliver(b, a)).persisted.xp).toBe(150);
  });

  it('applies a baseline-only increase even when the peer snapshot is older than the local record', async () => {
    // No new events and an older peer updatedAt used to short-circuit the write entirely.
    const local = baseRecord({ xp: 100, updatedAt: '2026-06-01T00:00:00.000Z' });
    const remote = baseRecord({ xp: 150, updatedAt: '2026-03-01T00:00:00.000Z' });

    const { result, persisted } = await deliver(local, remote);

    expect(persisted.xp).toBe(150);
    expect(result.applied).toBe(true);
  });
});

describe('dataSync character — malformed history', () => {
  it('never produces NaN or loses legacy XP from empty, non-XP or malformed events', async () => {
    const local = baseRecord({
      xp: 200,
      events: [
        { id: 'rest-1', type: 'rest', xp: 0, hpRecovered: 4, timestamp: '2026-02-01T00:00:00.000Z' },
        { id: 'bad-string', type: 'xp', xp: '25', timestamp: '2026-02-02T00:00:00.000Z' },
        { id: 'bad-nan', type: 'xp', xp: Number.NaN, timestamp: '2026-02-03T00:00:00.000Z' },
        { id: 'bad-null', type: 'xp', xp: null, timestamp: '2026-02-04T00:00:00.000Z' },
        { id: 'bad-negative', type: 'xp', xp: -50, timestamp: '2026-02-05T00:00:00.000Z' },
        { id: 'no-xp-field', type: 'custom', timestamp: '2026-02-06T00:00:00.000Z' },
        { type: 'xp', xp: 10, timestamp: '2026-02-07T00:00:00.000Z' }, // no id → not a ledger entry
        null,
      ].filter(Boolean),
    });
    const remote = baseRecord({ xp: 'not-a-number', events: [{ id: 'rest-1', type: 'rest', timestamp: '2026-02-01T00:00:00.000Z' }] });

    const { persisted } = await deliver(local, remote);

    expect(Number.isFinite(persisted.xp)).toBe(true);
    // 200 total with no valid ledger entries: the whole amount stays as the unrepresented baseline.
    expect(persisted.xp).toBe(200);
  });

  it('lands a malformed remote xp as a number when there is no local character yet', async () => {
    await persist(baseRecord({ xp: 'garbage', events: [{ id: 'g1', type: 'xp', xp: 30, timestamp: nextTimestamp() }] }));
    const { data: wire } = await dataSync.getSnapshot('character');
    await rm(CHARACTER_FILE, { force: true });

    const result = await dataSync.applyRemote('character', wire);

    expect(result.applied).toBe(true);
    // The grant on the ledger is XP the counter must not read below.
    expect((await readPersisted()).xp).toBe(30);
  });
});

describe('dataSync character — wire projection agrees with persistence', () => {
  it('serves the reconciled xp, with the legacy level derived from it, on the next snapshot', async () => {
    // Pick grants whose SUM crosses a legacy level threshold but whose larger counter alone does not.
    const shared = grant(baseRecord(), 'base', 100);
    const a = grant(shared, 'grant-a', 150);
    const b = grant(shared, 'grant-b', 100);

    const { persisted } = await deliver(a, b);
    expect(persisted.xp).toBe(350);

    const { data: wire } = await dataSync.getSnapshot('character');
    expect(wire.xp).toBe(persisted.xp);
    // Legacy curve: 300 ≤ 350 < 900 ⇒ level 2. Max-only merging would have read 250 ⇒ level 1.
    expect(wire.level).toBe(2);
    expect(persisted.level).toBeUndefined();
  });
});

// The typed identity (name/class/avatarPath) merges by its own edit time, not by `updatedAt`.
describe('dataSync character — typed identity across machines', () => {
  const identityOf = ({ name, class: title, avatarPath, identityUpdatedAt }) => ({ name, class: title, avatarPath, identityUpdatedAt });

  // Run a local writer against `record` and return what it persisted.
  const edit = async (record, write) => {
    await persist(record);
    await write();
    return readPersisted();
  };

  // First sync in both directions, then each merged record redelivered to the other.
  async function syncBoth(a, b, order = 'a-first') {
    let onA = a;
    let onB = b;
    if (order === 'a-first') {
      onA = (await deliver(onA, onB)).persisted;
      onB = (await deliver(onB, onA)).persisted;
    } else {
      onB = (await deliver(onB, onA)).persisted;
      onA = (await deliver(onA, onB)).persisted;
    }
    const againA = await deliver(onA, onB);
    const againB = await deliver(onB, onA);
    expect(againA.result.applied).toBe(false);
    expect(againB.result.applied).toBe(false);
    return [againA.persisted, againB.persisted];
  }

  const checksumOf = async (record) => {
    await persist(record);
    return (await dataSync.getSnapshot('character')).checksum;
  };

  const named = () => edit(baseRecord({ name: '' }), () => updateCharacterFields({ name: 'Sam Example', class: 'Engineer' }));

  it.each(['a-first', 'b-first'])('a newly opened Character page does not blank the name and title (%s)', async (order) => {
    const a = await named();
    const b = createDefaultCharacter();

    for (const record of await syncBoth(a, b, order)) {
      expect(record).toMatchObject({ name: 'Sam Example', class: 'Engineer', identityUpdatedAt: a.identityUpdatedAt });
    }
  });

  it('keeps the name and title when the new machine also earned XP before the first sync', async () => {
    const a = await named();
    const b = await edit(createDefaultCharacter(), () => addXP(25, 'test'));

    for (const record of await syncBoth(a, b)) {
      expect(record).toMatchObject({ name: 'Sam Example', class: 'Engineer', xp: 25 });
    }
  });

  it('carries a name cleared on purpose to the other machine', async () => {
    const shared = await named();
    const cleared = await edit(shared, () => updateCharacterFields({ name: '', class: '' }));
    expect(cleared.identityUpdatedAt > shared.identityUpdatedAt).toBe(true);
    // The other machine has since bumped `updatedAt` without touching the identity.
    const busy = { ...shared, updatedAt: '2999-01-01T00:00:00.000Z' };

    for (const record of await syncBoth(cleared, busy)) {
      expect(record).toMatchObject({ name: '', class: '' });
    }
  });

  it('keeps a rename made here after a sync from a machine whose clock runs ahead', async () => {
    const ahead = '2999-01-01T00:00:00.000Z';
    const shared = { ...await named(), identityUpdatedAt: ahead, updatedAt: ahead };
    const renamed = await edit(shared, () => updateCharacterFields({ name: 'Alex Example' }));

    for (const record of await syncBoth(renamed, shared)) {
      expect(record).toMatchObject({ name: 'Alex Example', class: 'Engineer' });
    }
  });

  it('stamps the identity time only when a typed field really changes', async () => {
    const a = await named();
    const same = await edit(a, () => updateCharacterFields({ name: 'Sam Example' }));
    const granted = await edit(a, () => addXP(5, 'test'));
    const avatar = await edit(a, () => updateCharacterFields({ avatarPath: '/data/images/example.png' }));

    expect(same.identityUpdatedAt).toBe(a.identityUpdatedAt);
    expect(granted.identityUpdatedAt).toBe(a.identityUpdatedAt);
    expect(avatar.identityUpdatedAt > a.identityUpdatedAt).toBe(true);
    expect((await edit(createDefaultCharacter(), () => addXP(5, 'test'))).identityUpdatedAt).toBeUndefined();
  });

  it('dates an unstamped name by `updatedAt`, and a later XP grant does not make it look newer', async () => {
    const legacy = baseRecord({ name: 'Old Name', updatedAt: '2026-03-01T00:00:00.000Z' });
    const renamed = baseRecord({ name: 'New Name', identityUpdatedAt: '2026-04-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z' });
    const busy = await edit(legacy, () => addXP(5, 'test'));

    expect(busy.identityUpdatedAt).toBe(legacy.updatedAt);
    for (const record of await syncBoth(busy, renamed)) expect(record.name).toBe('New Name');
  });

  it('takes the newer of two unstamped names and records its time', async () => {
    const older = baseRecord({ name: 'Older', updatedAt: '2026-03-01T00:00:00.000Z' });
    const newer = baseRecord({ name: 'Newer', updatedAt: '2026-04-01T00:00:00.000Z' });

    for (const record of await syncBoth(older, newer)) {
      expect(record).toMatchObject({ name: 'Newer', identityUpdatedAt: newer.updatedAt });
    }
  });

  it('applies a newer identity from a peer whose record is otherwise older', async () => {
    const local = baseRecord({ name: 'Before', updatedAt: '2026-06-01T00:00:00.000Z', identityUpdatedAt: '2026-02-01T00:00:00.000Z' });
    const remote = baseRecord({ name: 'After', updatedAt: '2026-05-01T00:00:00.000Z', identityUpdatedAt: '2026-03-01T00:00:00.000Z' });

    const { result, persisted } = await deliver(local, remote);

    expect(result.applied).toBe(true);
    expect(identityOf(persisted)).toEqual(identityOf(remote));

    // A newer time with unchanged values is a change too.
    const restamped = await deliver(persisted, { ...remote, identityUpdatedAt: '2026-04-01T00:00:00.000Z' });
    expect(restamped.result.applied).toBe(true);
    expect(restamped.persisted.identityUpdatedAt).toBe('2026-04-01T00:00:00.000Z');
  });

  it('picks the same side on equal identity times and converges to one checksum', async () => {
    const at = { identityUpdatedAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' };
    const a = baseRecord({ name: 'Alpha', ...at });
    const b = baseRecord({ name: 'Beta', avatarPath: '/data/images/example.png', ...at });

    const onA = (await deliver(a, b)).persisted;
    const onB = (await deliver(b, a)).persisted;

    expect(identityOf(onA)).toEqual(identityOf(onB));
    expect(onA.avatarPath).toBe('/data/images/example.png');
    expect(await checksumOf(onA)).toBe(await checksumOf(onB));
    expect((await deliver(onA, onB)).result.applied).toBe(false);
    expect((await deliver(onB, onA)).result.applied).toBe(false);
  });
});
