import { expect, it } from 'vitest';
import fixture from '../../../server/lib/video/fixtures/timelineAttachedEntries.json' with { type: 'json' };
import { resolveAttachments } from '../../../server/lib/video/videoTimelineAttachments.js';
import { audioTrackStateAt, overlayOpacityAt, timelineDuration } from './videoTimelineModel.js';

// The preview half of the parity fixture. server/services/videoTimeline/local.attachments.test.js renders the same lanes.
it('plays an attached overlay and sound in the seconds the export renders them', () => {
  const [a, b] = fixture.before.map((segment) => ({ ...segment, placementId: segment.clipId }));
  const entry = (placementId) => ({ ...fixture.entry, placementId, attachment: { parentId: b.placementId, offsetSec: 1 } });
  const before = { segments: [a, b], overlays: [entry('title')], audio: { tracks: [entry('tone')] } };
  const { trimInSec, totalSec, spanSec } = fixture.moved;
  const { lanes, unresolved, refused } = resolveAttachments(before, { ...before, segments: [{ ...b, inSec: trimInSec }, a] }, {
    newId: () => 'new', sourceDurationFor: (clipId) => fixture.takes[clipId] / fixture.fps,
  });
  expect([unresolved, refused]).toEqual([[], []]);
  expect(timelineDuration(lanes.segments)).toBe(totalSec);
  const span = (on) => {
    const hits = Array.from({ length: totalSec * fixture.fps }, (_, frame) => (frame + 0.5) / fixture.fps).filter(on);
    return [hits[0] - 0.5 / fixture.fps, hits.at(-1) + 0.5 / fixture.fps].map((sec) => Math.round(sec * 1e6) / 1e6);
  };
  expect(span((sec) => overlayOpacityAt(lanes.overlays[0], sec, totalSec) > 0.5)).toEqual(spanSec);
  expect(span((sec) => audioTrackStateAt(lanes.audio.tracks[0], sec).active)).toEqual(spanSec);
});
