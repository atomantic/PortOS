import { describe, it, expect, vi } from 'vitest';

const failedList = () => Promise.reject(new Error('fixture database unavailable'));
vi.mock('./issues.js', () => ({ listIssues: failedList, TEXT_STAGE_IDS: [] }));
vi.mock('./series.js', () => ({ listSeries: failedList }));

const { recoverStuckAutoRuns, recoverStuckAutopilots } = await import('./recovery.js');

describe('boot recovery with an unreadable store', () => {
  // The boot caller logs a rejection; an empty list would report nothing to recover.
  it.each([
    ['series', recoverStuckAutopilots],
    ['issue', recoverStuckAutoRuns],
  ])('rejects when the %s list fails', async (_name, recover) => {
    await expect(recover()).rejects.toThrow('fixture database unavailable');
  });
});
