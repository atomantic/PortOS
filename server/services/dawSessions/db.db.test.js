import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { create, get, list, listSummaries, remove, update } from './db.js';
import { sessionSummary } from './logic.js';

const health = await checkHealth();
const run = requireDbOrSkip('dawSessions/db.db.test', health.connected, health.error);
const createdIds = [];

describe.skipIf(!run)('PostgreSQL DAW sessions', () => {
  beforeAll(async () => {
    expect((await query('SELECT current_database() AS name')).rows[0].name).toBe('portos_test');
    await ensureSchema();
  });

  afterAll(async () => {
    try {
      for (const sessionId of createdIds) {
        await query('DELETE FROM daw_sessions WHERE id = $1', [sessionId]);
        await query("DELETE FROM record_audit WHERE table_name = 'daw_sessions' AND record_id = $1", [sessionId]);
      }
    } finally {
      await close();
    }
  });

  it('preserves concurrent changes and hides its durable tombstone', async () => {
    const created = await create({ title: 'Example session' });
    const id = created.id;
    createdIds.push(id);
    await Promise.all([update(id, { title: 'Example edit' }), update(id, { bpm: 143 })]);
    expect(await get(id)).toMatchObject({ id, title: 'Example edit', bpm: 143, createdAt: created.createdAt, deleted: false });
    expect((await list()).some((session) => session.id === id)).toBe(true);
    await expect(update(id, { bpm: 999 })).rejects.toMatchObject({ status: 400 });
    await remove(id);
    expect(await get(id)).toBeNull();
    expect(await get(id, { includeDeleted: true })).toMatchObject({ deleted: true, deletedAt: expect.any(String) });
    const { rows } = await query("SELECT action FROM record_audit WHERE table_name = 'daw_sessions' AND record_id = $1", [id]);
    expect(rows).toEqual([{ action: 'tombstone' }]);
  });

  it('projects byte-equivalent summaries in SQL across edge cases and exposes tombstones via single-snapshot listSummaries({ includeDeleted: true })', async () => {
    const largeSource = `// ${'x'.repeat(128 * 1024)}\nPbind(\\degree, 0)`;
    const zeroLanes = await create({ title: 'Zero lanes', bpm: 127.5 });
    const repeatedKinds = await create({
      title: 'Repeated kinds',
      trackId: null,
      bpm: 98.25,
      bars: 16,
      timeSignature: [6, 8],
      lanes: [
        { id: 'lane-1', name: 'Synth lead', kind: 'synth', synthSource: '// synth' },
        { id: 'lane-2', name: 'SC pad', kind: 'supercollider', scSource: largeSource },
        { id: 'lane-3', name: 'Synth bass', kind: 'synth' },
        { id: 'lane-4', name: 'Drums', kind: 'audio' },
        { id: 'lane-5', name: 'SC fx', kind: 'supercollider' },
      ],
    });
    const linked = await create({
      title: 'Linked session',
      trackId: 'track-summary-test',
      bpm: 110,
      lanes: [{ id: 'lane-a', name: 'MIDI', kind: 'midi' }],
    });
    const tombstoned = await create({
      title: 'Deleted heavy session',
      lanes: [{ id: 'lane-del', name: 'Heavy', kind: 'supercollider', scSource: largeSource }],
    });
    createdIds.push(zeroLanes.id, repeatedKinds.id, linked.id, tombstoned.id);
    await remove(tombstoned.id);

    const [summaries, allSummaries, fullList] = await Promise.all([
      listSummaries(),
      listSummaries({ includeDeleted: true }),
      list(),
    ]);

    const testIds = new Set([zeroLanes.id, repeatedKinds.id, linked.id]);
    const projected = summaries.filter((row) => testIds.has(row.id));
    const expected = fullList.filter((row) => testIds.has(row.id)).map(sessionSummary);

    expect(projected).toEqual(expected);
    expect(JSON.stringify(projected)).toBe(JSON.stringify(expected));

    expect(projected.find((row) => row.id === zeroLanes.id)).toMatchObject({
      title: 'Zero lanes', bpm: 127.5, laneCount: 0, kinds: [],
    });
    expect(projected.find((row) => row.id === zeroLanes.id).trackId).toBeUndefined();
    expect(projected.find((row) => row.id === repeatedKinds.id)).toMatchObject({
      title: 'Repeated kinds', trackId: null, bpm: 98.25, bars: 16, timeSignature: [6, 8],
      laneCount: 5, kinds: ['synth', 'supercollider', 'audio'],
    });
    expect(projected.find((row) => row.id === linked.id)).toMatchObject({
      title: 'Linked session', trackId: 'track-summary-test', laneCount: 1, kinds: ['midi'],
    });
    expect(summaries.some((row) => row.id === tombstoned.id)).toBe(false);

    const projectedAllLive = allSummaries
      .filter((row) => testIds.has(row.id))
      .map(({ deleted, ...summary }) => {
        expect(deleted).toBe(false);
        return summary;
      });
    expect(projectedAllLive).toEqual(expected);
    expect(allSummaries.find((row) => row.id === tombstoned.id)).toEqual({ id: tombstoned.id, deleted: true });
  });

  it('observes a single coherent MVCC snapshot across concurrent conversion and deletion', async () => {
    const existing = await create({ title: 'To be deleted', trackId: 'track-pg-del' });
    createdIds.push(existing.id);

    let notifyMutated;
    const mutated = new Promise((resolve) => { notifyMutated = resolve; });
    let releaseCommit;
    const allowCommit = new Promise((resolve) => { releaseCommit = resolve; });

    let convertedId = null;
    const writer = withTransaction(async (client) => {
      const converted = await create({ title: 'Converted in tx', trackId: 'track-pg-convert' }, { client });
      convertedId = converted.id;
      createdIds.push(convertedId);
      await remove(existing.id, { client });
      notifyMutated();
      await allowCommit;
    });

    await mutated;
    // Before commit: single snapshot sees neither the uncommitted conversion nor the uncommitted deletion.
    const preCommit = await listSummaries({ includeDeleted: true });
    expect(preCommit.some((row) => row.id === convertedId)).toBe(false);
    expect(preCommit.find((row) => row.id === existing.id)).toMatchObject({ id: existing.id, deleted: false });

    releaseCommit();
    await writer;

    // After commit: single snapshot sees both atomically.
    const postCommit = await listSummaries({ includeDeleted: true });
    expect(postCommit.find((row) => row.id === convertedId)).toMatchObject({
      id: convertedId, title: 'Converted in tx', trackId: 'track-pg-convert', deleted: false,
    });
    expect(postCommit.find((row) => row.id === existing.id)).toEqual({ id: existing.id, deleted: true });
  });
});
