import { rm, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listSoftwareMaintenanceHistory, recordSoftwareMaintenance, __testing } from './softwareHistory.js';

beforeEach(async () => {
  // A CI checkout has no data/cache. The writer refuses to create a missing
  // data root, so the fixture prepares the cache directory the install already has.
  await mkdir(dirname(__testing.filePath()), { recursive: true });
  await rm(__testing.filePath(), { force: true });
});

afterEach(async () => {
  await rm(__testing.filePath(), { force: true });
});

describe('software maintenance history', () => {
  it('keeps the newest 20 runs and drops a home directory from the error', async () => {
    for (let index = 0; index < __testing.MAX_RUNS + 1; index += 1) {
      await recordSoftwareMaintenance({
        area: 'software', component: 'yt-dlp', kind: 'ytdlp-update', before: '1', after: String(index),
        error: index === __testing.MAX_RUNS ? 'failed at /Users/someone/Library/tool' : null,
      });
    }
    const { runs } = await listSoftwareMaintenanceHistory();
    expect(runs).toHaveLength(20);
    expect(runs[0].after).toBe(String(__testing.MAX_RUNS));
    expect(runs.some((run) => run.error?.includes('/Users/'))).toBe(false);
    expect(runs.find((run) => run.error)?.error).toContain('/<home>/');
  });

  it('treats a corrupt file as no history', async () => {
    await writeFile(__testing.filePath(), '{"nope":true}');
    await expect(listSoftwareMaintenanceHistory()).resolves.toEqual({ runs: [] });
  });
});
