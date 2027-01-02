import { describe, expect, it } from 'vitest';
import { timelineCutHash } from '../video/timelineRenders.js';
import { filmFinishingFingerprint } from './filmCutStatus.js';
import { filmReleaseRevisionKey, nativeFilmContentHash, nativeFilmRenderMatches } from './filmNativeRenderProof.js';

const active = { id: 'draft', contentHash: 'story', soundtrack: { revision: 'score' }, finishing: { revision: 'grade' } };
const timeline = {
  id: 'portrait-edit', source: { kind: 'film', workId: 'fictional', chapterId: null, draftId: active.id, contentHash: active.contentHash, soundtrackRevision: 'score', finishingRevision: 'grade' },
  canvas: { width: 1920, height: 1080 }, segments: [{ type: 'clip', clipId: 'source-a', inSec: 0, outSec: 2 }, { type: 'clip', clipId: 'source-b', inSec: 0, outSec: 3 }],
  overlays: [], audio: { clipVolume: 0, tracks: [{ assetKind: 'audio', assetFile: 'score.wav', startSec: 0, inSec: 0, outSec: 5, volume: 1 }] },
};
const portrait = { ...timeline, canvas: { width: 1080, height: 1920 }, segments: timeline.segments.map(shot => ({ ...shot, crop: { x: 45, y: 50 } })) };
const expectedContentHash = nativeFilmContentHash(timeline);
const proofOf = (cut, revision = active, overrides = {}) => ({
  timeline: cut, expectedContentHash, activeDraft: revision, expectedWorkId: 'fictional',
  entry: { id: 'render', timelineProjectId: cut.id, width: cut.canvas.width, height: cut.canvas.height, durationSec: 5, fps: 24, timelineCutHash: timelineCutHash(cut), ...overrides },
});

describe('native Film full-cut format proof', () => {
  it('permits a different canvas and shot framing without declaring the current Film stale', () => {
    expect(nativeFilmRenderMatches(proofOf(portrait))).toBe(true);
    expect(nativeFilmRenderMatches(proofOf(timeline))).toBe(true);
  });
  it('does not confuse an arbitrary cut with a complete current revision', () => {
    expect(nativeFilmRenderMatches(proofOf({ ...portrait, segments: portrait.segments.slice(0, 1) }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf({ ...portrait, segments: [...portrait.segments].reverse() }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf({ ...portrait, audio: { ...portrait.audio, tracks: [] } }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf({ ...portrait, source: { ...portrait.source, chapterId: 'part' } }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf({ ...portrait, source: { ...portrait.source, workId: 'other' } }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf({ ...portrait, source: { ...portrait.source, finishingRevision: undefined } }))).toBe(false);
  });
  it('invalidates both formats after a saved Film change and rejects stale media identity', () => {
    for (const draft of [{ ...active, contentHash: 'changed' }, { ...active, soundtrack: { revision: 'new-score' } }, { ...active, finishing: { revision: 'new-grade' } }]) {
      expect(filmReleaseRevisionKey(draft)).not.toBe(filmReleaseRevisionKey(active));
      expect(nativeFilmRenderMatches(proofOf(portrait, draft))).toBe(false);
      expect(nativeFilmRenderMatches(proofOf(timeline, draft))).toBe(false);
    }
    // Finishing that was changed and put back: a new id for the settings that both formats were made with (#28730).
    const graded = { revision: 'grade-3', shots: { a: { mirror: true } } };
    const madeWith = (cut, finishing) => ({ ...cut, source: { ...cut.source, finishingFingerprint: filmFinishingFingerprint(finishing) } });
    expect(nativeFilmRenderMatches(proofOf(madeWith(portrait, graded), { ...active, finishing: graded }))).toBe(true);
    expect(nativeFilmRenderMatches(proofOf(madeWith(portrait, graded), { ...active, finishing: { revision: 'grade-3' } }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf(madeWith(portrait, graded), { ...active, contentHash: 'changed', finishing: graded }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf(portrait, active, { timelineCutHash: 'stale' }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf(portrait, active, { width: 1920, height: 1080 }))).toBe(false);
    expect(nativeFilmRenderMatches(proofOf(portrait, active, { durationSec: 2 }))).toBe(false);
  });
});
