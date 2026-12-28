import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatFinderCapacity, parseHealthCapacity, readMacAvailableCapacity, resetMacAvailableCapacityReadings,
} from './volumeCapacity.js';

describe('health volume capacity', () => {
  const stats = { blocks: 4000, bsize: 1, bavail: 24 };
  beforeEach(() => { resetMacAvailableCapacityReadings(); });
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
    resetMacAvailableCapacityReadings();
    run.mockResolvedValueOnce({ code: 0, stdout: '[null, "468"]' });
    expect(await readMacAvailableCapacity(['/', '/external/data'], { platform: 'darwin', run })).toEqual([null, null]);
  });
  describe('macOS capacity reuse', () => {
    let now;
    beforeEach(() => {
      now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
    });
    afterEach(() => { vi.restoreAllMocks(); });
    const darwin = { platform: 'darwin' };

    it('starts one process for repeated reads of the same paths within the reuse period', async () => {
      const run = vi.fn().mockResolvedValue({ code: 0, stdout: '[468,20]' });
      await readMacAvailableCapacity(['/', '/data'], { ...darwin, run });
      now += 14_000;
      expect(await readMacAvailableCapacity(['/', '/data'], { ...darwin, run })).toEqual([468, 20]);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('shares a read still in flight instead of starting another process', async () => {
      let finish;
      const run = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
      const first = readMacAvailableCapacity(['/'], { ...darwin, run });
      const second = readMacAvailableCapacity(['/'], { ...darwin, run });
      finish({ code: 0, stdout: '[300]' });
      expect(await first).toEqual([300]);
      expect(await second).toEqual([300]);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('reads again once the reuse period has passed', async () => {
      const run = vi.fn().mockResolvedValueOnce({ code: 0, stdout: '[100]' }).mockResolvedValueOnce({ code: 0, stdout: '[200]' });
      expect(await readMacAvailableCapacity(['/'], { ...darwin, run })).toEqual([100]);
      now += 15_000;
      expect(await readMacAvailableCapacity(['/'], { ...darwin, run })).toEqual([200]);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('keeps a separate reading for each path set', async () => {
      const run = vi.fn().mockResolvedValue({ code: 0, stdout: '[1]' });
      await readMacAvailableCapacity(['/'], { ...darwin, run });
      await readMacAvailableCapacity(['/', '/data'], { ...darwin, run });
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('keeps an unavailable reading null for the reuse period, never 0', async () => {
      const run = vi.fn().mockResolvedValue({ code: 1, stdout: '' });
      expect(await readMacAvailableCapacity(['/'], { ...darwin, run })).toEqual([null]);
      expect(await readMacAvailableCapacity(['/'], { ...darwin, run })).toEqual([null]);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('does not serve a reading across a reset', async () => {
      const run = vi.fn().mockResolvedValue({ code: 0, stdout: '[5]' });
      await readMacAvailableCapacity(['/'], { ...darwin, run });
      resetMacAvailableCapacityReadings();
      await readMacAvailableCapacity(['/'], { ...darwin, run });
      expect(run).toHaveBeenCalledTimes(2);
    });
  });
});
