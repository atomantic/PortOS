import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  path: '/videos/export.mp4',
  mediaRevisionOf: null,
  probeExport: null,
  reviews: [],
}));

vi.mock('./exportReviewMedia.js', () => ({
  MAX_MEASURE_SEC: 30,
  resolveExport: async (historyId) => ({
    entry: { id: historyId, filename: 'export.mp4', exportEditMap: null },
    path: h.path,
  }),
  mediaRevisionOf: (...args) => h.mediaRevisionOf(...args),
  probeExport: (...args) => h.probeExport(...args),
  measureReviewItems: async () => ({ ffmpeg: 'available' }),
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
  exportReviewSource: async () => ({
    subject: { kind: 'film', workId: 'work-1', label: 'Cut' },
    intents: [],
  }),
}));

vi.mock('../writersRoomEvents.js', () => ({
  writersRoomEvents: { emit: vi.fn() },
}));

const { startExportReview } = await import('./exportReviewService.js');

const VALID_REV = 'a'.repeat(64);
const HISTORY_ID = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  h.path = '/videos/export.mp4';
  h.reviews = [];
  h.mediaRevisionOf = async () => VALID_REV;
  h.probeExport = async () => ({ durationSec: 12.5, hasAudio: true });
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
});
