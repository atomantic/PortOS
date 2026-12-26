/**
 * The completion-order projection's reason to exist: a page of completed runs
 * must cost the rows it returns, not the size of the day it returns them from
 * (#7968). Every case here counts the actual filesystem work — a regression to
 * "read the whole day, then sort it" shows up as a day scan that a warm index
 * must never perform.
 */
import { afterAll, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ownTestBodies } from '../../lib/mockPathsDataRoot.js';

const owned = ownTestBodies(vitestIt);
const it = owned.it;

const fixture = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return await mkdtemp(joinPath(tmpdir(), 'cos-completion-order-'));
});

// Counts the reads and index.order.json flushes that separate bounded work from
// full scans or per-day writes.
const io = vi.hoisted(() => ({ metadata: 0, dayScans: 0, orderFlushes: 0 }));

vi.mock('./cosState.js', () => ({ AGENTS_DIR: fixture }));
vi.mock('../codexSummaryRepair.js', () => ({ repairCodexTaskSummary: vi.fn(async () => null) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const dateBucket = /[\\/]\d{4}-\d{2}-\d{2}$/;
  return {
    ...actual,
    readFile: async (path, ...rest) => {
      if (String(path).endsWith('metadata.json')) io.metadata += 1;
      return actual.readFile(path, ...rest);
    },
    readdir: async (path, ...rest) => {
      if (dateBucket.test(String(path))) io.dayScans += 1;
      return actual.readdir(path, ...rest);
    },
    rename: async (oldPath, newPath, ...rest) => {
      if (String(newPath).endsWith('index.order.json')) io.orderFlushes += 1;
      return actual.rename(oldPath, newPath, ...rest);
    },
  };
});

import { encodeCompletionOrder } from '../../lib/cos/cosAgentCompletionOrder.js';

// Both modules under test memoize their index for the process, so each case
// re-imports them after vi.resetModules() rather than sharing a warm singleton
// across fixtures.

const DAY = '2026-03-04';
const DAY_SIZE = 10000;
// Only the newest slice is written to disk, so a day scan cannot masquerade as a
// bounded read: the projection alone has to order the other 9,940 runs.
const ON_DISK = 60;

const agentIdAt = (i) => `agent-${String(i).padStart(5, '0')}`;
const completedAtAt = (i) => new Date(Date.parse(`${DAY}T00:00:00.000Z`) + i * 1000).toISOString();
const recordAt = (i) => ({
  id: agentIdAt(i),
  status: 'completed',
  completedAt: completedAtAt(i),
  metadata: { taskType: 'user', taskDescription: `Synthetic run ${i}` },
});

async function writeArchive(record, day = DAY) {
  const dir = join(fixture, day, record.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'metadata.json'), JSON.stringify(record));
}

async function seedBusyDay() {
  await rm(fixture, { recursive: true, force: true });
  await mkdir(join(fixture, DAY), { recursive: true });
  const index = {};
  const projections = new Map();
  for (let i = 0; i < DAY_SIZE; i += 1) {
    index[agentIdAt(i)] = DAY;
    projections.set(agentIdAt(i), { completedAt: completedAtAt(i), completed: true });
  }
  await writeFile(join(fixture, 'index.json'), JSON.stringify(index));
  await writeFile(join(fixture, 'index.order.json'), JSON.stringify(encodeCompletionOrder(projections)));
  for (let i = DAY_SIZE - ON_DISK; i < DAY_SIZE; i += 1) await writeArchive(recordAt(i));
}

beforeEach(async () => {
  // Cancellation/timeouts can settle Vitest's wrapper before the body stops
  // writing. Finish that work before resetting its shared modules and fixture.
  await owned.drain();
  io.metadata = 0;
  io.dayScans = 0;
  io.orderFlushes = 0;
  vi.resetModules();
});

afterAll(async () => {
  try {
    await owned.drain();
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

describe('bounded paging over a busy archive day (#7968)', () => {
  it('reads one metadata record per returned row and never scans the day', async () => {
    await seedBusyDay();
    const index = await import('./cosAgentIndex.js');

    const first = await index.getCompletedAgentPage({ limit: 25 });
    expect(first.items.map((agent) => agent.id))
      .toEqual(Array.from({ length: 25 }, (_, n) => agentIdAt(DAY_SIZE - 1 - n)));
    expect(first.total).toBe(DAY_SIZE);
    // limit + 1: the extra row is what proves another page exists.
    expect(io.metadata).toBeLessThanOrEqual(26);
    expect(io.dayScans).toBe(0);

    io.metadata = 0;
    const second = await index.getCompletedAgentPage({ limit: 25, cursor: first.nextCursor });
    expect(second.items.map((agent) => agent.id))
      .toEqual(Array.from({ length: 25 }, (_, n) => agentIdAt(DAY_SIZE - 26 - n)));
    expect(io.metadata).toBeLessThanOrEqual(26);
    expect(io.dayScans).toBe(0);
  });

  it('finds archived matches older than the first page and counts them across the search cursor', async () => {
    await seedBusyDay();
    const older = recordAt(DAY_SIZE - 55);
    older.metadata.taskDescription = 'x'.repeat(2200) + ' Unique target';
    await writeArchive(older);
    const legacy = recordAt(DAY_SIZE - 51);
    delete legacy.status;
    legacy.metadata.providerId = 'unique-target';
    legacy.metadata.model = 'Unique target';
    await writeArchive(legacy);
    const index = await import('./cosAgentIndex.js');

    const normal = await index.getCompletedAgentPage();
    expect(normal.items.map(agent => agent.id)).not.toContain(older.id);
    const liveAgents = [{ ...legacy, status: 'completed' }];
    const first = await index.getCompletedAgentPage({ q: ' UNIQUE TARGET ', limit: 1, liveAgents });
    expect(first).toMatchObject({ items: [{ id: legacy.id }], total: 2, nextCursor: expect.any(String) });
    const next = await index.getCompletedAgentPage({ q: 'unique target', limit: 1, liveAgents, cursor: first.nextCursor });
    expect(next).toMatchObject({ items: [{ id: older.id }], total: 2, nextCursor: null });
    expect(await index.getCompletedAgentPage({ q: 'unique-target' }))
      .toMatchObject({ items: [{ id: legacy.id }], total: 1, nextCursor: null });
  });

  it('refills a page past an archive that went missing, without skipping or duplicating a row', async () => {
    await seedBusyDay();
    // Erase two records inside the first page's window — the projection still
    // orders them, so the page must fall through to the next ordered rows.
    await rm(join(fixture, DAY, agentIdAt(DAY_SIZE - 5)), { recursive: true, force: true });
    await rm(join(fixture, DAY, agentIdAt(DAY_SIZE - 6)), { recursive: true, force: true });
    const index = await import('./cosAgentIndex.js');

    const page = await index.getCompletedAgentPage({ limit: 25 });
    const ids = page.items.map((agent) => agent.id);
    expect(new Set(ids).size).toBe(25);
    expect(ids).not.toContain(agentIdAt(DAY_SIZE - 5));
    expect(ids).not.toContain(agentIdAt(DAY_SIZE - 6));
    expect(ids.at(-1)).toBe(agentIdAt(DAY_SIZE - 27));
    expect(io.dayScans).toBe(0);
  });
});

describe('projection maintenance', () => {
  it('reads a federation-imported day once, then answers from the projection it learned', async () => {
    await rm(fixture, { recursive: true, force: true });
    await mkdir(fixture, { recursive: true });
    await writeFile(join(fixture, 'index.json'), '{}');
    for (let i = 0; i < 3; i += 1) await writeArchive(recordAt(i), '2026-03-05');
    const index = await import('./cosAgentIndex.js');
    // The peer receiver unions ids into the legacy map and knows nothing about
    // completion order — the imported day must still be listed, not skipped.
    await index.addAgentArchivesToIndex(
      Array.from({ length: 3 }, (_, i) => ({ agentId: agentIdAt(i), date: '2026-03-05' })),
    );

    const first = await index.getCompletedAgentPage({ limit: 25 });
    expect(first.items.map((agent) => agent.id)).toEqual([agentIdAt(2), agentIdAt(1), agentIdAt(0)]);
    expect(io.dayScans).toBe(1);

    io.dayScans = 0;
    const again = await index.getCompletedAgentPage({ limit: 25 });
    expect(again.items.map((agent) => agent.id)).toEqual(first.items.map((agent) => agent.id));
    expect(io.dayScans).toBe(0);
  });

  it('drops a projection whose id the archive index no longer owns', async () => {
    await rm(fixture, { recursive: true, force: true });
    await mkdir(fixture, { recursive: true });
    await writeFile(join(fixture, 'index.json'), '{}');
    for (let i = 0; i < 2; i += 1) await writeArchive(recordAt(i), '2026-03-06');
    const index = await import('./cosAgentIndex.js');
    const order = await import('./cosAgentCompletionIndex.js');
    await index.addAgentArchivesToIndex(
      Array.from({ length: 2 }, (_, i) => ({ agentId: agentIdAt(i), date: '2026-03-06' })),
    );
    await index.getCompletedAgentPage({ limit: 25 });
    expect([...(await order.loadCompletionOrderIndex()).keys()].sort()).toEqual([agentIdAt(0), agentIdAt(1)]);

    // Every delete / retention prune / clear-completed path ends in saveAgentIndex.
    (await index.loadAgentIndex()).delete(agentIdAt(0));
    await index.saveAgentIndex();

    expect([...(await order.loadCompletionOrderIndex()).keys()]).toEqual([agentIdAt(1)]);
    expect((await index.getCompletedAgentPage({ limit: 25 })).items.map((agent) => agent.id))
      .toEqual([agentIdAt(1)]);
  });
});

describe('selectArchivedCompletions (#17309)', () => {
  const DAYS = ['2026-03-07', '2026-03-08'];
  const appRecord = (i, app, taskId) => ({
    ...recordAt(i), taskId, startedAt: completedAtAt(i), metadata: { taskType: 'user', app },
  });

  async function seedTwoDays({ version1 = false } = {}) {
    await rm(fixture, { recursive: true, force: true });
    await mkdir(fixture, { recursive: true });
    const records = [appRecord(0, 'app-a', 'task-0'), appRecord(1, 'app-b', 'task-1'), appRecord(2, 'app-a', 'task-2')];
    const days = [DAYS[0], DAYS[0], DAYS[1]];
    await writeFile(join(fixture, 'index.json'), JSON.stringify(Object.fromEntries(records.map((r, n) => [r.id, days[n]]))));
    for (const [n, record] of records.entries()) await writeArchive(record, days[n]);
    if (version1) {
      await writeFile(join(fixture, 'index.order.json'), JSON.stringify({
        version: 1, entries: Object.fromEntries(records.map(r => [r.id, [r.completedAt, 3]])),
      }));
    }
  }

  it('backfills an unprojected day once, then selects by app and task id without reading metadata', async () => {
    await seedTwoDays({ version1: true }); // a version-1 sidecar decodes empty
    const index = await import('./cosAgentIndex.js');

    const forApp = await index.selectArchivedCompletions({ dates: DAYS, app: 'app-a' });
    expect(forApp.map(row => row.id)).toEqual([agentIdAt(2), agentIdAt(0)]);
    expect(io.dayScans).toBe(2);

    io.metadata = 0;
    io.dayScans = 0;
    const forTask = await index.selectArchivedCompletions({ taskIds: ['task-1'] });
    expect(forTask.map(row => row.id)).toEqual([agentIdAt(1)]);
    expect(io.metadata).toBe(0);
    expect(io.dayScans).toBe(0);
  });

  it('backfills multiple unprojected days concurrently and flushes index.order.json once', async () => {
    await rm(fixture, { recursive: true, force: true });
    await mkdir(fixture, { recursive: true });
    const dayCount = 12;
    const baseMs = Date.parse('2026-03-01T00:00:00.000Z');
    const legacyIndex = {};
    const expectedAppA = [];
    const expectedAppB = [];

    for (let d = 0; d < dayCount; d += 1) {
      const day = new Date(baseMs + d * 86400_000).toISOString().slice(0, 10);
      for (const [slot, app] of [[0, 'app-a'], [1, 'app-b']]) {
        const id = `agent-${day}-${slot}`;
        const completedAt = new Date(baseMs + d * 86400_000 + (slot + 1) * 60_000).toISOString();
        legacyIndex[id] = day;
        if (app === 'app-a') expectedAppA.push(id);
        else expectedAppB.push(id);
        await writeArchive({
          id,
          status: 'completed',
          taskId: `task-${day}-${slot}`,
          startedAt: completedAt,
          completedAt,
          metadata: { taskType: 'user', app },
        }, day);
      }
    }
    await writeFile(join(fixture, 'index.json'), JSON.stringify(legacyIndex));

    const index = await import('./cosAgentIndex.js');
    const forAppA = await index.selectArchivedCompletions({ app: 'app-a' });
    expect(forAppA.map(row => row.id)).toEqual(expectedAppA.reverse());
    expect(io.dayScans).toBe(dayCount);
    expect(io.orderFlushes).toBe(1);

    io.metadata = 0;
    io.dayScans = 0;
    io.orderFlushes = 0;
    const forAppB = await index.selectArchivedCompletions({ app: 'app-b' });
    expect(forAppB.map(row => row.id)).toEqual(expectedAppB.reverse());
    expect(io.metadata).toBe(0);
    expect(io.dayScans).toBe(0);
    expect(io.orderFlushes).toBe(0);
  });
});

describe('bounded concurrent search and cursor pagination', () => {
  async function seedArchiveDays(dayCount, agentsPerDay, matchingPerDay) {
    await rm(fixture, { recursive: true, force: true });
    await mkdir(fixture, { recursive: true });
    const baseMs = Date.parse('2026-02-01T00:00:00.000Z');
    const legacyIndex = {};
    const days = [];
    const matchingRecords = [];

    for (let d = 0; d < dayCount; d += 1) {
      const day = new Date(baseMs + d * 86400_000).toISOString().slice(0, 10);
      days.push(day);
      for (let a = 0; a < agentsPerDay; a += 1) {
        const id = `agent-${day}-${String(a).padStart(2, '0')}`;
        const completedAt = new Date(baseMs + d * 86400_000 + a * 60_000).toISOString();
        const isMatch = a < matchingPerDay;
        const record = {
          id,
          status: 'completed',
          completedAt,
          metadata: {
            taskType: 'user',
            providerId: isMatch ? 'target-provider' : 'other-provider',
            taskDescription: isMatch ? `Target task ${day}-${a}` : `Other task ${day}-${a}`,
          },
        };
        legacyIndex[id] = day;
        await writeArchive(record, day);
        if (isMatch) matchingRecords.push({ day, record });
      }
    }
    await writeFile(join(fixture, 'index.json'), JSON.stringify(legacyIndex));
    return { days, matchingRecords };
  }

  it('stops scanning after filling a 25-row search page within a bounded day window', async () => {
    const { matchingRecords } = await seedArchiveDays(32, 4, 3);
    const index = await import('./cosAgentIndex.js');

    const page = await index.getCompletedAgentPage({ q: 'target-provider', limit: 25 });
    const expectedNewest25 = [...matchingRecords]
      .sort((a, b) => `${b.day}|${b.record.completedAt}|${b.record.id}`
        .localeCompare(`${a.day}|${a.record.completedAt}|${a.record.id}`))
      .slice(0, 25)
      .map(entry => entry.record.id);

    expect(page.items.map(agent => agent.id)).toEqual(expectedNewest25);
    expect(page.total).toBeNull();
    expect(page.nextCursor).toMatch(/^\d{4}-\d{2}-\d{2}\|[^|]*\|[^|]+$/);
    // 25 rows at 3/day fills on day 9 (2nd window of 8 days); must not scan all 32 days.
    expect(io.dayScans).toBeLessThanOrEqual(16);
    expect(io.dayScans).toBeLessThan(32);
  });

  it('pages across cursor boundaries in descending completionKey order, skipping newer days and preferring live records', async () => {
    const { days, matchingRecords } = await seedArchiveDays(12, 3, 2);
    const index = await import('./cosAgentIndex.js');

    const overridden = matchingRecords.find(entry => entry.day === '2026-02-10').record;
    const liveOverride = {
      ...overridden,
      metadata: { ...overridden.metadata, taskSummary: 'Live override summary' },
    };
    const liveNewer = {
      id: 'agent-live-newer',
      status: 'completed',
      completedAt: '2026-02-15T12:00:00.000Z',
      metadata: { taskType: 'user', providerId: 'target-provider', taskDescription: 'Live newer day' },
    };
    const liveMiddle = {
      id: 'agent-live-middle',
      status: 'completed',
      completedAt: '2026-02-05T12:00:00.000Z',
      metadata: { taskType: 'user', providerId: 'target-provider', taskDescription: 'Live middle day' },
    };
    const liveRunning = {
      id: 'agent-live-running',
      status: 'running',
      completedAt: '2026-02-16T12:00:00.000Z',
      metadata: { taskType: 'user', providerId: 'target-provider', taskDescription: 'Still running' },
    };
    const liveAgents = [liveOverride, liveNewer, liveMiddle, liveRunning];

    const page1 = await index.getCompletedAgentPage({ q: 'target-provider', limit: 10, liveAgents });
    expect(page1.items).toHaveLength(10);
    expect(page1.total).toBeNull();
    expect(page1.nextCursor).toEqual(expect.any(String));

    io.dayScans = 0;
    const cursor1Day = page1.nextCursor.slice(0, 10);
    const archiveDaysAtOrBeforeCursor1 = days.filter(day => day <= cursor1Day).length;
    const page2 = await index.getCompletedAgentPage({
      q: 'target-provider',
      limit: 10,
      liveAgents,
      cursor: page1.nextCursor,
    });
    expect(page2.items).toHaveLength(10);
    expect(page2.total).toBeNull();
    expect(page2.nextCursor).toEqual(expect.any(String));
    expect(io.dayScans).toBeLessThanOrEqual(archiveDaysAtOrBeforeCursor1);

    io.dayScans = 0;
    const cursor2Day = page2.nextCursor.slice(0, 10);
    const archiveDaysAtOrBeforeCursor2 = days.filter(day => day <= cursor2Day).length;
    const page3 = await index.getCompletedAgentPage({
      q: 'target-provider',
      limit: 10,
      liveAgents,
      cursor: page2.nextCursor,
    });
    expect(page3.items).toHaveLength(6);
    expect(page3.total).toBeNull();
    expect(page3.nextCursor).toBeNull();
    expect(io.dayScans).toBe(archiveDaysAtOrBeforeCursor2);

    const allItems = [...page1.items, ...page2.items, ...page3.items];
    const allIds = allItems.map(agent => agent.id);
    expect(allIds).toHaveLength(26);
    expect(new Set(allIds).size).toBe(26);
    expect(allIds[0]).toBe(liveNewer.id);
    expect(allIds).toContain(liveMiddle.id);
    expect(allIds).not.toContain(liveRunning.id);
    expect(allItems.find(agent => agent.id === overridden.id)?.metadata.taskSummary)
      .toBe('Live override summary');

    // Verify strict descending completionKey order across all pages.
    const keys = allItems.map(agent => `${agent.completedAt.slice(0, 10)}|${agent.completedAt}|${agent.id}`);
    const sortedKeys = [...keys].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    expect(keys).toEqual(sortedKeys);
  });
});
