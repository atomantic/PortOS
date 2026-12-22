import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './506-peer-task-execution-grant.js';

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('peer task execution grant migration', () => {
  it('grants existing full-mirror peers only, and a second run grants nothing', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'peer-task-grant-'));
    roots.push(rootDir);
    await mkdir(join(rootDir, 'data'), { recursive: true });
    const path = join(rootDir, 'data', 'instances.json');
    const read = async () => JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ self: { instanceId: 's' }, peers: [
      { id: 'mirrored', fullSync: true },
      { id: 'refused', fullSync: true, runsPeerTasks: false },
      { id: 'categories', fullSync: false },
      { id: 'legacy' },
    ] }));

    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
    const after = await read();
    expect(after.self).toEqual({ instanceId: 's' });
    expect(after.peers.map(p => p.runsPeerTasks)).toEqual([true, false, undefined, undefined]);

    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(await read()).toEqual(after);
  });

  it('leaves a missing store untouched', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'peer-task-grant-'));
    roots.push(rootDir);
    expect(await migration.up({ rootDir })).toMatchObject({ updated: 0 });
  });
});
