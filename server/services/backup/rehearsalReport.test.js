import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readRehearsalReport } from './rehearsalReport.js';

const id = '2026-01-01T00-00-00';
let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rehearsal-report-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('saved rehearsal reports', () => {
  it('still loads a report saved with the retired docker_image_missing code', async () => {
    await writeFile(join(dir, 'restore-rehearsal.json'), JSON.stringify({
      snapshotId: id,
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:01:00.000Z',
      status: 'failed',
      checks: { manifest: 'passed', dbReplay: 'failed', schemaSmoke: 'skipped', assetSample: 'passed', rsyncDryRun: 'passed' },
      sampledCount: 1,
      totalManifestFiles: 1,
      excludedDirs: [],
      customExcludeCount: null,
      cleanupStatus: 'cleaned',
      rowCounts: null,
      errors: ['docker_image_missing'],
      warnings: [],
    }));
    const report = await readRehearsalReport(dir, id);
    expect(report).toMatchObject({ status: 'failed', errors: [{ code: 'docker_image_missing', message: expect.any(String) }] });
  });
});
