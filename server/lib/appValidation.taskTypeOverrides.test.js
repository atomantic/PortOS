import { describe, it, expect } from 'vitest';
import { appUpdateSchema } from './appValidation.js';

const parse = (override) => appUpdateSchema.safeParse({ taskTypeOverrides: { 'feature-ideas': override } });

describe('appUpdateSchema taskTypeOverrides', () => {
  it('rejects bare cron, unknown cadence names and out-of-range crons', () => {
    for (const interval of ['cron', 'bogus-cadence', '99 9 * * *']) {
      expect(parse({ interval }).success, interval).toBe(false);
    }
  });

  it('rejects taskMetadata that sanitizes to nothing', () => {
    expect(parse({ taskMetadata: { unknownKey: true } }).success).toBe(false);
  });

  it('normalizes the interval and sanitizes taskMetadata', () => {
    const r = parse({ interval: ' 0 */6 * * * ', taskMetadata: { useWorktree: true, junk: 1 } });
    expect(r.success).toBe(true);
    const o = r.data.taskTypeOverrides['feature-ideas'];
    expect(o.interval).toBe('0 */6 * * *');
    expect({ ...o.taskMetadata }).toEqual({ useWorktree: true });
    expect(parse({ interval: 'weekly' }).data.taskTypeOverrides['feature-ideas'].interval).toBe('0 7 * * 1');
    expect(parse({ interval: null, taskMetadata: null }).success).toBe(true);
  });
});
