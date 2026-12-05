import { beforeEach, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../server/lib/db.js', () => ({ query }));
import migration from './483-merge-decision-classifier-usage.js';

beforeEach(() => {
  query.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

it('moves both retired areas onto the merged area in one statement and reports the days moved', async () => {
  query.mockResolvedValue({ rowCount: 3 });
  await expect(migration.up()).resolves.toEqual({ days: 3 });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][1]).toEqual([['jev', 'laya-mlx'], 'decision-classifiers']);
  expect(migration.requiresPostgres).toBe(true);
});

it('is a no-op on a fresh install whose usage table does not exist yet', async () => {
  query.mockRejectedValue(Object.assign(new Error('relation "feature_usage_days" does not exist'), { code: '42P01' }));
  await expect(migration.up()).resolves.toEqual({ days: 0 });
});

it('propagates any other database failure so the migration stays pending', async () => {
  query.mockRejectedValue(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
  await expect(migration.up()).rejects.toThrow('connection refused');
});
