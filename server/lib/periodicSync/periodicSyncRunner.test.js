import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPeriodicSyncRunner } from './periodicSyncRunner.js';

describe('createPeriodicSyncRunner', () => {
  let root;
  let file;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-periodic-sync-'));
    file = join(root, 'sync-state.json');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('coalesces callers and reads the committed cursor on the next pass', async () => {
    const release = Promise.withResolvers();
    const sync = vi.fn(async ({ state, saveResult }) => {
      await release.promise;
      return saveResult({ ok: true, cursorRowid: state.cursorRowid + 1 });
    });
    const runner = createPeriodicSyncRunner({
      statePath: () => file,
      cursorKey: 'cursorRowid',
      sync,
      loadStatus: async () => ({ config: { enabled: true } }),
    });

    const first = runner.runSync();
    const second = runner.runSync();
    release.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, cursorRowid: 1 }, { ok: true, cursorRowid: 1 },
    ]);
    expect(sync).toHaveBeenCalledTimes(1);
    await expect(runner.runSync()).resolves.toEqual({ ok: true, cursorRowid: 2 });
    await expect(runner.getStatus()).resolves.toEqual({
      config: { enabled: true },
      state: { cursorRowid: 2, lastRunAt: expect.any(String), lastResult: { ok: true, cursorRowid: 2 } },
    });
  });

  it('surfaces unreadable cursor state, then recovers on a later call after repair', async () => {
    const sync = vi.fn(({ saveResult }) => saveResult({ ok: false }, { keepLastRunAt: true }));
    const runner = createPeriodicSyncRunner({
      statePath: () => file,
      cursorKey: 'cursorAfter',
      sync,
      loadStatus: async () => ({}),
    });
    await writeFile(file, '{"cursorAfter":');
    await expect(runner.runSync()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
    expect(sync).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('{"cursorAfter":');
    await expect(runner.getStatus()).resolves.toEqual({
      state: { cursorAfter: null, lastRunAt: null, lastResult: null },
      stateError: 'UNREADABLE_STORE',
    });

    const previous = { cursorAfter: 15, lastRunAt: '2026-01-01T00:00:00.000Z' };
    await writeFile(file, JSON.stringify(previous));
    const result = await runner.runSync();
    expect(result).toEqual({ ok: false, failedAt: expect.any(String) });
    await expect(runner.readSyncState()).resolves.toEqual({ ...previous, lastResult: result });
  });

  it('replaces unreadable status-only state after a full sync without storing a cursor', async () => {
    const runner = createPeriodicSyncRunner({
      statePath: () => file,
      sync: ({ saveResult }) => saveResult({ ok: true }),
      loadStatus: async () => ({}),
    });
    await writeFile(file, 'null');
    await expect(runner.getStatus()).resolves.toEqual({
      state: { lastRunAt: null, lastResult: null },
      stateError: 'UNREADABLE_STORE',
    });
    await expect(runner.runSync()).resolves.toEqual({ ok: true });
    await expect(runner.getStatus()).resolves.toEqual({
      state: { lastRunAt: expect.any(String), lastResult: { ok: true } },
    });
  });
});
