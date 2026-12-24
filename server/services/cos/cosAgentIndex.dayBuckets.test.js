import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fixture = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return mkdtemp(joinPath(tmpdir(), 'cos-day-buckets-'));
});

vi.mock('./cosState.js', () => ({ AGENTS_DIR: fixture }));
vi.mock('../codexSummaryRepair.js', () => ({ repairCodexTaskSummary: vi.fn(async () => null) }));

import { encodeCompletionOrder } from '../../lib/cos/cosAgentCompletionOrder.js';

const dayStr = (offsetDays) => {
  const d = new Date(Date.UTC(2026, 0, 1 + offsetDays));
  return d.toISOString().slice(0, 10);
};

async function writeArchive(record, day) {
  const dir = join(fixture, day, record.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'metadata.json'), JSON.stringify(record));
}

beforeEach(async () => {
  vi.resetModules();
  await rm(fixture, { recursive: true, force: true });
  await mkdir(fixture, { recursive: true });
});

afterAll(async () => {
  await rm(fixture, { recursive: true, force: true });
});

describe('agentIndex day-bucket synchronization', () => {
  it('keeps primary map, day buckets, and sorted day cache synchronized across set, move, delete, and clear', async () => {
    await writeFile(join(fixture, 'index.json'), JSON.stringify({
      'agent-1': '2026-01-01',
      'agent-2': '2026-01-03',
    }));
    const { loadAgentIndex, getAgentDates } = await import('./cosAgentIndex.js');
    const idx = await loadAgentIndex();

    expect(idx instanceof Map).toBe(true);
    expect(idx.getSortedDaysDesc()).toEqual(['2026-01-03', '2026-01-01']);
    expect([...idx.getDayBucket('2026-01-01')]).toEqual(['agent-1']);
    expect([...idx.getDayBucket('2026-01-03')]).toEqual(['agent-2']);

    // Same-day set is a no-op and preserves the cached descending day list reference.
    const cachedRef = idx.getSortedDaysDesc();
    idx.set('agent-1', '2026-01-01');
    expect(idx.getSortedDaysDesc()).toBe(cachedRef);

    // Adding an entry to an existing day does not invalidate the sorted day list.
    idx.set('agent-3', '2026-01-03');
    expect(idx.getSortedDaysDesc()).toBe(cachedRef);
    expect(idx.getDayBucket('2026-01-03').size).toBe(2);

    // Moving an ID to a new day updates both buckets and drops the emptied old bucket.
    idx.set('agent-1', '2026-01-02');
    expect(idx.get('agent-1')).toBe('2026-01-02');
    expect(idx.getDayBucket('2026-01-01')).toBeUndefined();
    expect([...idx.getDayBucket('2026-01-02')]).toEqual(['agent-1']);
    expect(idx.getSortedDaysDesc()).toEqual(['2026-01-03', '2026-01-02']);
    expect(await getAgentDates()).toEqual([
      { date: '2026-01-03', count: 2 },
      { date: '2026-01-02', count: 1 },
    ]);

    // Deleting an absent ID is a no-op.
    const refBeforeNoop = idx.getSortedDaysDesc();
    expect(idx.delete('agent-missing')).toBe(false);
    expect(idx.getSortedDaysDesc()).toBe(refBeforeNoop);

    // Deleting the sole ID in a bucket removes the bucket and invalidates cache.
    expect(idx.delete('agent-1')).toBe(true);
    expect(idx.has('agent-1')).toBe(false);
    expect(idx.getDayBucket('2026-01-02')).toBeUndefined();
    expect(idx.getSortedDaysDesc()).toEqual(['2026-01-03']);

    // clear() empties both primary and secondary indexes.
    idx.clear();
    expect(idx.size).toBe(0);
    expect(idx.getDayBucket('2026-01-03')).toBeUndefined();
    expect(idx.getSortedDaysDesc()).toEqual([]);
    expect(await getAgentDates()).toEqual([]);
  });
});

describe('day-bucket pruning regressions', () => {
  it('getCompletedAgentPage and selectArchivedCompletions (7d) do not iterate older day buckets', async () => {
    const totalDays = 60;
    const perDay = 20;
    const indexObj = {};
    const projections = new Map();

    for (let d = 0; d < totalDays; d += 1) {
      const day = dayStr(d);
      for (let i = 0; i < perDay; i += 1) {
        const id = `agent-d${String(d).padStart(2, '0')}-${String(i).padStart(2, '0')}`;
        const completedAt = `${day}T${String(i).padStart(2, '0')}:00:00.000Z`;
        indexObj[id] = day;
        projections.set(id, { completedAt, completed: true, app: i % 2 === 0 ? 'app-a' : 'app-b', taskId: `t-${d}-${i}` });
        if (d >= totalDays - 3) {
          await writeArchive({ id, status: 'completed', completedAt, metadata: { app: i % 2 === 0 ? 'app-a' : 'app-b' } }, day);
        }
      }
    }

    await writeFile(join(fixture, 'index.json'), JSON.stringify(indexObj));
    await writeFile(join(fixture, 'index.order.json'), JSON.stringify(encodeCompletionOrder(projections)));

    const { loadAgentIndex, getCompletedAgentPage, selectArchivedCompletions } = await import('./cosAgentIndex.js');
    const idx = await loadAgentIndex();

    const fullIterSpy = vi.spyOn(idx, Symbol.iterator);
    const keysSpy = vi.spyOn(idx, 'keys');
    const bucketSpy = vi.spyOn(idx, 'getDayBucket');

    // Page 1 (limit 25 across 20-per-day buckets) should only touch the newest 2 days.
    const page1 = await getCompletedAgentPage({ limit: 25 });
    expect(page1.items).toHaveLength(25);
    expect(page1.total).toBe(totalDays * perDay);
    expect(fullIterSpy).not.toHaveBeenCalled();
    expect(keysSpy).not.toHaveBeenCalled();
    const touchedPage1Days = new Set(bucketSpy.mock.calls.map(([d]) => d));
    expect(touchedPage1Days).toEqual(new Set([dayStr(totalDays - 1), dayStr(totalDays - 2)]));

    // Page 2 with cursor should start at cursorDay and not revisit day totalDays - 1 or older buckets.
    bucketSpy.mockClear();
    const page2 = await getCompletedAgentPage({ limit: 25, cursor: page1.nextCursor });
    expect(page2.items).toHaveLength(25);
    expect(fullIterSpy).not.toHaveBeenCalled();
    const touchedPage2Days = new Set(bucketSpy.mock.calls.map(([d]) => d));
    expect(touchedPage2Days).toEqual(new Set([dayStr(totalDays - 2), dayStr(totalDays - 3)]));

    // selectArchivedCompletions with a 7-day filter should touch ONLY those 7 day buckets.
    bucketSpy.mockClear();
    const last7Days = Array.from({ length: 7 }, (_, i) => dayStr(totalDays - 1 - i));
    const selected = await selectArchivedCompletions({ dates: last7Days, app: 'app-a' });
    expect(selected).toHaveLength(7 * (perDay / 2));
    expect(fullIterSpy).not.toHaveBeenCalled();
    const touchedSelectDays = new Set(bucketSpy.mock.calls.map(([d]) => d));
    expect(touchedSelectDays).toEqual(new Set(last7Days));
  });

  it('handles live overlap, live-only days, and unprojected days identically to full scan', async () => {
    const dayOld = '2026-02-01';
    const dayMid = '2026-02-02';
    const dayNew = '2026-02-03';
    await writeFile(join(fixture, 'index.json'), JSON.stringify({
      'agent-old': dayOld,
      'agent-mid-1': dayMid,
      'agent-mid-2': dayMid,
    }));
    // Leave dayMid unprojected; project only dayOld.
    await writeFile(join(fixture, 'index.order.json'), JSON.stringify(encodeCompletionOrder(new Map([
      ['agent-old', { completedAt: `${dayOld}T10:00:00.000Z`, completed: true }],
    ]))));
    await writeArchive({ id: 'agent-old', status: 'completed', completedAt: `${dayOld}T10:00:00.000Z`, metadata: {} }, dayOld);
    await writeArchive({ id: 'agent-mid-1', status: 'completed', completedAt: `${dayMid}T09:00:00.000Z`, metadata: {} }, dayMid);
    await writeArchive({ id: 'agent-mid-2', status: 'completed', completedAt: `${dayMid}T11:00:00.000Z`, metadata: {} }, dayMid);

    const { getCompletedAgentPage } = await import('./cosAgentIndex.js');
    const liveAgents = [
      // Live-only agent on a newer day not yet in idx.
      { id: 'agent-live-new', status: 'completed', completedAt: `${dayNew}T08:00:00.000Z`, metadata: { tag: 'live-new' } },
      // Overlapping agent already in idx (must deduplicate total and prefer live metadata).
      { id: 'agent-mid-2', status: 'completed', completedAt: `${dayMid}T11:00:00.000Z`, metadata: { tag: 'live-fresh' } },
      // Running agent must be ignored.
      { id: 'agent-running', status: 'running', startedAt: `${dayNew}T09:00:00.000Z` },
    ];

    const page1 = await getCompletedAgentPage({ liveAgents, limit: 2 });
    expect(page1.total).toBe(4);
    expect(page1.items.map(a => a.id)).toEqual(['agent-live-new', 'agent-mid-2']);
    expect(page1.items[1].metadata.tag).toBe('live-fresh');
    expect(page1.nextCursor).toBe(`${dayMid}|${dayMid}T11:00:00.000Z|agent-mid-2`);

    const page2 = await getCompletedAgentPage({ liveAgents, limit: 2, cursor: page1.nextCursor });
    expect(page2.total).toBe(4);
    expect(page2.items.map(a => a.id)).toEqual(['agent-mid-1', 'agent-old']);
    expect(page2.nextCursor).toBeNull();
  });
});
