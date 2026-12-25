import { describe, expect, it, vi } from 'vitest';
import { formatFinderCapacity, parseHealthCapacity, readMacAvailableCapacity } from './volumeCapacity.js';

describe('health volume capacity', () => {
  const stats = { blocks: 4000, bsize: 1, bavail: 24 };
  it('uses decimal units like Finder', () => {
    expect(formatFinderCapacity(467869797741)).toBe('467.9 GB');
    expect(formatFinderCapacity(23696326656)).toBe('23.7 GB');
    expect(formatFinderCapacity(0)).toBe('0 B');
  });
  it('reports reclaimable capacity for the health gauge, while retaining immediate free blocks', () => {
    expect(parseHealthCapacity(stats, 468)).toMatchObject({
      total: 4000, used: 3532, free: 468, usagePercent: 88, immediateFree: 24, immediateUsagePercent: 99, capacityKind: 'macos-important',
    });
    expect(parseHealthCapacity(stats, null)).toMatchObject({ free: 24, usagePercent: 99 });
    expect(parseHealthCapacity(null, 468)).toBeNull();
  });
  it('queries each actual path, with bounded argv and safe fallback', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: '[468,null]' });
    expect(await readMacAvailableCapacity(['/', '/external/data'], { platform: 'darwin', run })).toEqual([468, null]);
    expect(run.mock.calls[0][1].slice(-2)).toEqual(['/', '/external/data']);
    expect(await readMacAvailableCapacity(['/', '/external/data'], { platform: 'linux', run })).toEqual([null, null]);
    expect(run).toHaveBeenCalledTimes(1);
    run.mockResolvedValueOnce({ code: -1, stdout: '' });
    expect(await readMacAvailableCapacity(['/'], { platform: 'darwin', run })).toEqual([null]);
    run.mockResolvedValueOnce({ code: 0, stdout: '[null, "468"]' });
    expect(await readMacAvailableCapacity(['/', '/external/data'], { platform: 'darwin', run })).toEqual([null, null]);
  });
});
