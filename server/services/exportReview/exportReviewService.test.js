import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  path: '/videos/export.mp4',
  mediaRevisionOf: null,
  probeExport: null,
  measureReviewItems: null,
  exportReviewSource: null,
  reviews: [],
}));

vi.mock('./exportReviewMedia.js', () => ({
  MAX_MEASURE_SEC: 30,
  resolveExport: async (historyId) => ({
    entry: { id: historyId, filename: `${historyId}.mp4`, exportEditMap: null },
    path: h.path,
  }),
  mediaRevisionOf: (...args) => h.mediaRevisionOf(...args),
  probeExport: (...args) => h.probeExport(...args),
  measureReviewItems: (...args) => h.measureReviewItems(...args),
  exportFileState: async (review) => ({ status: 'current', mediaRevision: review.mediaRevision }),
}));

vi.mock('./exportReviewStore.js', () => ({
  getExportReview: async (id) => h.reviews.find((review) => review.id === id) ?? null,
  listExportReviews: async () => h.reviews,
  listReviewsForExport: async (historyId) => h.reviews.filter((review) => review.historyId === historyId),
  mutateExportReviews: async (fn) => {
    const { reviews, result } = fn(h.reviews);
    h.reviews = reviews;
    return result;
  },
}));

vi.mock('./exportReviewSources.js', () => ({
  exportReviewSource: (...args) => h.exportReviewSource(...args),
}));

vi.mock('../writersRoomEvents.js', () => ({
  writersRoomEvents: { emit: vi.fn() },
}));

const { startExportReview } = await import('./exportReviewService.js');

const VALID_REV = 'a'.repeat(64);
const HISTORY_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_HISTORY_ID = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  h.path = '/videos/export.mp4';
  h.reviews = [];
  h.mediaRevisionOf = async () => VALID_REV;
  h.probeExport = async () => ({ durationSec: 12.5, hasAudio: true });
  h.measureReviewItems = vi.fn(async () => ({ ffmpeg: 'available' }));
  h.exportReviewSource = vi.fn(async () => ({
    subject: { kind: 'film', workId: 'work-1', label: 'Cut' },
    intents: [],
  }));
});

describe('startExportReview', () => {
  it('runs mediaRevisionOf and probeExport concurrently via Promise.all', async () => {
    let releaseRevision;
    const probeStarted = new Promise((resolve) => {
      releaseRevision = resolve;
    });

    h.mediaRevisionOf = vi.fn(async () => {
      // If startExportReview awaited mediaRevisionOf before starting probeExport, probeStarted
      // would never resolve and this timeout would fail the test.
      const raced = await Promise.race([
        probeStarted.then(() => 'concurrent'),
        new Promise((resolve) => setTimeout(() => resolve('sequential'), 250)),
      ]);
      expect(raced).toBe('concurrent');
      return VALID_REV;
    });

    h.probeExport = vi.fn(async () => {
      releaseRevision();
      return { durationSec: 12.5, hasAudio: true };
    });

    const review = await startExportReview(HISTORY_ID);

    expect(h.mediaRevisionOf).toHaveBeenCalledWith('/videos/export.mp4');
    expect(h.probeExport).toHaveBeenCalledWith('/videos/export.mp4');
    expect(review).toMatchObject({
      historyId: HISTORY_ID,
      mediaRevision: VALID_REV,
      durationSec: 12.5,
      hasAudio: true,
      state: 'current',
    });
  });

  it('returns HTTP 409 EXPORT_REVIEW_UNAVAILABLE when mediaRevision is missing', async () => {
    h.mediaRevisionOf = async () => null;
    h.probeExport = async () => ({ durationSec: 12.5, hasAudio: true });

    await expect(startExportReview(HISTORY_ID)).rejects.toMatchObject({
      status: 409,
      code: 'EXPORT_REVIEW_UNAVAILABLE',
    });
  });

  it('returns HTTP 409 EXPORT_REVIEW_UNAVAILABLE when durationSec is missing', async () => {
    h.mediaRevisionOf = async () => VALID_REV;
    h.probeExport = async () => ({ durationSec: null, hasAudio: null });

    await expect(startExportReview(HISTORY_ID)).rejects.toMatchObject({
      status: 409,
      code: 'EXPORT_REVIEW_UNAVAILABLE',
    });
  });

  it('coalesces overlapping same-revision startExportReview requests before measurement', async () => {
    let releaseMeasure;
    const measureGate = new Promise((resolve) => {
      releaseMeasure = resolve;
    });
    h.measureReviewItems = vi.fn(async () => {
      await measureGate;
      return { ffmpeg: 'available' };
    });

    const p1 = startExportReview(HISTORY_ID);
    const p2 = startExportReview(HISTORY_ID);
    const p3 = startExportReview(HISTORY_ID);

    // Let all three reach the coalescing map before releasing measurement.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.measureReviewItems).toHaveBeenCalledTimes(1);
    expect(h.exportReviewSource).toHaveBeenCalledTimes(1);

    releaseMeasure();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(h.measureReviewItems).toHaveBeenCalledTimes(1);
    expect(h.reviews).toHaveLength(1);
    expect(r1.id).toBe(r2.id);
    expect(r2.id).toBe(r3.id);
  });

  it('cleans up coalesced start state on rejection so subsequent retries succeed', async () => {
    let rejectFirst;
    const firstAttempt = new Promise((_, reject) => {
      rejectFirst = reject;
    });
    let calls = 0;
    h.measureReviewItems = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return firstAttempt;
      return { ffmpeg: 'available' };
    });

    const p1 = startExportReview(HISTORY_ID);
    const p2 = startExportReview(HISTORY_ID);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.measureReviewItems).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('transient measurement error'));
    await expect(p1).rejects.toThrow('transient measurement error');
    await expect(p2).rejects.toThrow('transient measurement error');

    const retried = await startExportReview(HISTORY_ID);
    expect(h.measureReviewItems).toHaveBeenCalledTimes(2);
    expect(retried).toMatchObject({ historyId: HISTORY_ID, mediaRevision: VALID_REV, state: 'current' });
  });

  it('does not coalesce overlapping requests for different exports', async () => {
    let releaseBoth;
    const gate = new Promise((resolve) => {
      releaseBoth = resolve;
    });
    h.measureReviewItems = vi.fn(async () => {
      await gate;
      return { ffmpeg: 'available' };
    });

    const p1 = startExportReview(HISTORY_ID);
    const p2 = startExportReview(OTHER_HISTORY_ID);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.measureReviewItems).toHaveBeenCalledTimes(2);

    releaseBoth();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.historyId).toBe(HISTORY_ID);
    expect(r2.historyId).toBe(OTHER_HISTORY_ID);
    expect(r1.id).not.toBe(r2.id);
  });
});
