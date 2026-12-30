/**
 * Concurrency regression tests for Share Bucket record loading (`importerRecords.js`).
 * Verifies that bucket record reads are capped at RECORD_READ_CONCURRENCY (8)
 * while preserving output order, missing-record tracking, and importDraft stripping.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const readTracker = vi.hoisted(() => ({
  inFlight: 0,
  maxInFlight: 0,
  calls: 0,
  delayMs: 15,
  reset() {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.calls = 0;
  },
}));

vi.mock('./bucketRead.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readBucketJson: vi.fn(async (...args) => {
      readTracker.calls += 1;
      readTracker.inFlight += 1;
      readTracker.maxInFlight = Math.max(readTracker.maxInFlight, readTracker.inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, readTracker.delayMs));
        return await actual.readBucketJson(...args);
      } finally {
        readTracker.inFlight -= 1;
      }
    }),
  };
});

const importArchivedJobs = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../mediaJobQueue/index.js', () => ({
  importArchivedJobs,
}));

const {
  mergeMediaJobRecords,
  missingDeclaredReviews,
  missingDeclaredOutlines,
  readReferencedRecords,
} = await import('./importerRecords.js');

const writeJson = (filePath, data) => {
  writeFileSync(filePath, JSON.stringify(data));
};

describe('importerRecords bounded concurrency', () => {
  let bucketPath;

  beforeEach(() => {
    bucketPath = mkdtempSync(join(tmpdir(), 'portos-importer-records-concurrency-'));
    readTracker.reset();
    importArchivedJobs.mockClear();
  });

  afterEach(() => {
    rmSync(bucketPath, { recursive: true, force: true });
  });

  it('bounds mergeMediaJobRecords concurrency to 8, preserves order, and skips missing/invalid/unsafe records', async () => {
    const mediaDir = join(bucketPath, 'records', 'media');
    mkdirSync(mediaDir, { recursive: true });

    const validIds = Array.from({ length: 16 }, (_, i) => `job-${String(i).padStart(2, '0')}`);
    for (const id of validIds) {
      writeJson(join(mediaDir, `${id}.json`), {
        id,
        kind: 'image',
        owner: 'owner-1',
        status: 'completed',
        completedAt: '2026-01-01T00:00:00.000Z',
        params: { prompt: `prompt-${id}` },
        result: { filename: `${id}.png` },
      });
    }
    // Non-completed record must be ignored by importableMediaJob.
    writeJson(join(mediaDir, 'job-queued.json'), {
      id: 'job-queued',
      kind: 'image',
      status: 'queued',
      params: {},
    });

    const inputIds = [
      ...validIds.slice(0, 8),
      'job-missing-1',
      '../escape',
      'job-queued',
      ...validIds.slice(8),
      'job-missing-2',
    ];

    await mergeMediaJobRecords(bucketPath, inputIds);

    expect(readTracker.maxInFlight).toBeGreaterThan(1);
    expect(readTracker.maxInFlight).toBeLessThanOrEqual(8);
    expect(importArchivedJobs).toHaveBeenCalledTimes(1);
    const imported = importArchivedJobs.mock.calls[0][0];
    expect(imported.map((r) => r.id)).toEqual(validIds);
  });

  it('returns cleanly in mergeMediaJobRecords when media dir is absent or recordIds is empty', async () => {
    await mergeMediaJobRecords(bucketPath, ['job-01', 'job-02']);
    expect(readTracker.calls).toBe(0);
    expect(importArchivedJobs).not.toHaveBeenCalled();

    mkdirSync(join(bucketPath, 'records', 'media'), { recursive: true });
    await mergeMediaJobRecords(bucketPath, []);
    await mergeMediaJobRecords(bucketPath, null);
    expect(readTracker.calls).toBe(0);
    expect(importArchivedJobs).not.toHaveBeenCalled();
  });

  it('bounds missingDeclaredReviews concurrency to 8 and preserves missing order', async () => {
    const reviewsDir = join(bucketPath, 'records', 'reviews');
    mkdirSync(reviewsDir, { recursive: true });

    const allRefs = Array.from({ length: 20 }, (_, i) => `ser-${String(i).padStart(2, '0')}`);
    const expectedMissing = [];
    for (let i = 0; i < allRefs.length; i++) {
      if (i % 3 === 0) {
        expectedMissing.push(allRefs[i]);
      } else {
        writeJson(join(reviewsDir, `${allRefs[i]}.json`), { seriesId: allRefs[i], comments: [{ id: 'c1' }] });
      }
    }

    const missing = await missingDeclaredReviews(bucketPath, { reviewRefs: [...allRefs, '../bad'] });
    expect(readTracker.maxInFlight).toBeGreaterThan(1);
    expect(readTracker.maxInFlight).toBeLessThanOrEqual(8);
    expect(missing).toEqual(expectedMissing);

    expect(await missingDeclaredReviews(bucketPath, { reviewRefs: [] })).toEqual([]);
    expect(await missingDeclaredReviews(bucketPath, {})).toEqual([]);
  });

  it('bounds missingDeclaredOutlines concurrency to 8 and preserves missing order', async () => {
    const outlinesDir = join(bucketPath, 'records', 'outlines');
    mkdirSync(outlinesDir, { recursive: true });

    const allRefs = Array.from({ length: 20 }, (_, i) => `ser-${String(i).padStart(2, '0')}`);
    const expectedMissing = [];
    for (let i = 0; i < allRefs.length; i++) {
      if (i % 4 === 1) {
        expectedMissing.push(allRefs[i]);
      } else {
        writeJson(join(outlinesDir, `${allRefs[i]}.json`), { seriesId: allRefs[i], status: 'complete' });
      }
    }

    const missing = await missingDeclaredOutlines(bucketPath, { outlineRefs: [...allRefs, '../bad'] });
    expect(readTracker.maxInFlight).toBeGreaterThan(1);
    expect(readTracker.maxInFlight).toBeLessThanOrEqual(8);
    expect(missing).toEqual(expectedMissing);

    expect(await missingDeclaredOutlines(bucketPath, { outlineRefs: [] })).toEqual([]);
    expect(await missingDeclaredOutlines(bucketPath, {})).toEqual([]);
  });

  it('bounds readReferencedRecords concurrency to 8, preserves order, tracks missing, and strips importDraft', async () => {
    for (const sub of ['series', 'issues', 'universes', 'media']) {
      mkdirSync(join(bucketPath, 'records', sub), { recursive: true });
    }

    const seriesIds = Array.from({ length: 6 }, (_, i) => `ser-${String(i).padStart(2, '0')}`);
    const issueIds = Array.from({ length: 6 }, (_, i) => `iss-${String(i).padStart(2, '0')}`);
    const universeIds = Array.from({ length: 5 }, (_, i) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
    const mediaIds = Array.from({ length: 5 }, (_, i) => `11111111-1111-4000-8000-0000000000${String(i).padStart(2, '0')}`);

    for (const id of seriesIds) {
      writeJson(join(bucketPath, 'records', 'series', `${id}.json`), { id, title: id, importDraft: true });
    }
    for (const id of issueIds) {
      writeJson(join(bucketPath, 'records', 'issues', `${id}.json`), { id, title: id });
    }
    for (const id of universeIds) {
      writeJson(join(bucketPath, 'records', 'universes', `${id}.json`), { id, name: id, importDraft: true });
    }
    for (const id of mediaIds) {
      writeJson(join(bucketPath, 'records', 'media', `${id}.json`), { id, kind: 'image', status: 'completed' });
    }

    const recordIds = [
      ...seriesIds.slice(0, 3),
      'ser-missing',
      'chr-bible-skip',
      'set-bible-skip',
      'obj-bible-skip',
      ...issueIds.slice(0, 3),
      'iss-missing',
      ...universeIds,
      ...mediaIds,
      '22222222-2222-4000-8000-000000000099',
      '../unsafe-id',
      ...seriesIds.slice(3),
      ...issueIds.slice(3),
    ];

    const { records, missing } = await readReferencedRecords(bucketPath, { recordIds });

    expect(readTracker.maxInFlight).toBeGreaterThan(1);
    expect(readTracker.maxInFlight).toBeLessThanOrEqual(8);
    expect(records.series.map((r) => r.id)).toEqual(seriesIds);
    expect(records.issues.map((r) => r.id)).toEqual(issueIds);
    expect(records.universes.map((r) => r.id)).toEqual(universeIds);
    expect(records.media.map((r) => r.id)).toEqual(mediaIds);
    expect(missing).toEqual([
      'ser-missing',
      'iss-missing',
      '22222222-2222-4000-8000-000000000099',
      '../unsafe-id',
    ]);
    for (const s of records.series) expect('importDraft' in s).toBe(false);
    for (const u of records.universes) expect('importDraft' in u).toBe(false);

    expect(await readReferencedRecords(bucketPath, { recordIds: [] })).toEqual({
      records: { series: [], issues: [], universes: [], media: [] },
      missing: [],
    });
  });
});
