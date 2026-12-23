import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import migration from './516-archive-legacy-recovery-threads.js';

const CREATED = '2026-01-01T00:00:00.000Z';
const thread = (overrides = {}) => ({
  title: '[Recovery] Finish incomplete cleanup for branch claim/example',
  source: 'cos', status: 'open', priority: 'high', createdAt: CREATED, updatedAt: CREATED,
  originInstanceId: 'example-instance', refs: [{ kind: 'cos.task', id: 'task-1' }], ...overrides,
});

let rootDir;
const path = (id) => join(rootDir, 'data', 'brain', 'threads', id, 'index.json');
const read = async (id) => JSON.parse(await readFile(path(id), 'utf8'));
const seed = async (id, record) => {
  await mkdir(join(rootDir, 'data', 'brain', 'threads', id), { recursive: true });
  await writeFile(path(id), JSON.stringify(record));
};

beforeEach(async () => { rootDir = await mkdtemp(join(tmpdir(), 'mig-516-')); });
afterEach(async () => { await rm(rootDir, { recursive: true, force: true }); });

describe('516 archive legacy recovery threads', () => {
  it('archives only untouched cleanup threads, once', async () => {
    const kept = {
      edited: thread({ updatedAt: '2026-01-02T00:00:00.000Z' }),
      pinned: thread({ pinned: true }),
      tagged: thread({ tags: ['mine'] }),
      archived: thread({ status: 'archived' }),
      manual: thread({ source: null }),
      titled: thread({ title: 'My own thread' }),
      linked: thread({ refs: [...thread().refs, { kind: 'brain.idea', id: 'idea-1' }] }),
    };
    for (const [id, record] of Object.entries(kept)) await seed(id, record);
    await seed('stale', thread());

    expect(await migration.up({ rootDir })).toEqual({ archived: 1 });
    const archived = await read('stale');
    expect(archived).toMatchObject({ status: 'archived', originInstanceId: 'example-instance', createdAt: CREATED });
    expect(archived.closedAt).toBe(archived.updatedAt);
    expect(Date.parse(archived.updatedAt)).toBeGreaterThan(Date.parse(CREATED));
    for (const [id, record] of Object.entries(kept)) expect(await read(id)).toEqual(record);

    expect(await migration.up({ rootDir })).toEqual({ archived: 0 });
    expect(await read('stale')).toEqual(archived);
  });

  it('does nothing on an install with no threads', async () => {
    expect(await migration.up({ rootDir })).toEqual({ archived: 0 });
  });
});
