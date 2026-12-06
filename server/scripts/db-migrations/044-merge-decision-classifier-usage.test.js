import { beforeEach, expect, it, vi } from 'vitest';
import { up } from './044-merge-decision-classifier-usage.js';

const query = vi.fn();
const client = { query };

beforeEach(() => {
  query.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

it('moves both retired areas onto the merged area in one statement and reports the days moved', async () => {
  query.mockResolvedValueOnce({ rows: [{ present: true }] }).mockResolvedValueOnce({ rowCount: 3 });
  await expect(up(client)).resolves.toEqual({ days: 3 });
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls[1][1]).toEqual([['jev', 'laya-mlx'], 'decision-classifiers']);
});

it('is a no-op when feature_usage_days does not exist yet', async () => {
  query.mockResolvedValueOnce({ rows: [{ present: false }] });
  await expect(up(client)).resolves.toEqual({ days: 0 });
  expect(query).toHaveBeenCalledTimes(1);
});

it('propagates any database failure so the migration rolls back and stays pending', async () => {
  query.mockRejectedValue(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
  await expect(up(client)).rejects.toThrow('connection refused');
});
