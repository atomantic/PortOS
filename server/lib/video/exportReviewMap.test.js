import { describe, expect, it } from 'vitest';
import { editHolds, editQuietRanges, mapSourceSpan, musicVideoEditMap, videoTimelineEditMap } from './exportReviewMap.js';

// A Music Video cut's section plan (render/renderFfmpegArgs.js `planMusicVideoSections`): song-time
// sections, each a clip with its playback window on its own (possibly retimed) stream.
const section = (c, startSec, endSec) => ({ c, startSec, endSec });

// A resolved Video Timeline segment (videoTimeline/local.js): `duration` is the output length.
const clip = (index, name, extra) => ({ type: 'clip', index, clipId: name, videoPath: `/v/${name}.mp4`, hasAudio: true, ...extra });

describe('videoTimelineEditMap', () => {
  it('maps retimed segments by their speed and reports a reversed one ambiguous', () => {
    const map = videoTimelineEditMap({ segments: [
      clip(0, 'slow', { speedFps: -12, inSec: 0, outSec: 2, duration: 4 }),
      clip(1, 'fast', { speedFps: 24, inSec: 0, outSec: 8, duration: 4 }),
      clip(2, 'back', { reverse: true, inSec: 0, outSec: 2, duration: 2 }),
    ] });
    // Half speed fills its 4 s from 2 s of take: no held frame and no silence.
    expect(editHolds(map)).toEqual([]);
    expect(editQuietRanges(map)).toEqual([]);
    expect(mapSourceSpan(map, { takeFile: 'fast.mp4', startSec: 3, endSec: 4 }).ranges[0]).toMatchObject({ startSec: 5.5, endSec: 6 });
    expect(mapSourceSpan(map, { takeFile: 'back.mp4', startSec: 0, endSec: 1 }).status).toBe('ambiguous');
  });
});

describe('videoTimelineEditMap rounding', () => {
  // At quarter speed the 1 ms rounding of a source point is 4 ms of output.
  const slow = (inSec, outSec) => videoTimelineEditMap({ segments: [
    clip(0, 'slow', { speedFps: -18, inSec, outSec, duration: (outSec - inSec) * 4 }),
  ] });

  it('invents no hold and maps nothing past the end of the export', () => {
    expect(editHolds(slow(0, 26 / 24))).toEqual([]);
    const map = slow(2 / 24, 25 / 24);
    expect(mapSourceSpan(map, { takeFile: 'slow.mp4', startSec: 0, endSec: 2 }).ranges[0].endSec).toBe(map.durationSec);
  });
});

describe('musicVideoEditMap', () => {
  it('reports only a real hold when frame boundaries and source times round separately', () => {
    const take = { videoPath: '/v/a.mp4', inSec: 0, sourceSec: 2, loop: false };
    const map = musicVideoEditMap([
      section(take, 2 / 24, 31 / 24),
      section({ ...take, sourceSec: 29 / 24 }, 31 / 24, 61 / 24),
    ]);
    expect(editHolds(map)).toEqual([{ segmentIndex: 1, startSec: 2.5, endSec: 2.542 }]);
  });

  it('does not magnify source rounding into a hold at quarter speed', () => {
    const map = musicVideoEditMap([section({ inSec: 0, sourceSec: 1, rate: 0.25, loop: false }, 0, 13 / 24)]);
    expect(editHolds(map)).toEqual([]);
  });

  it('applies the millisecond tolerance consistently to older maps without hold durations', () => {
    const segment = { index: 0, kind: 'clip', rate: 1, outStartSec: 0.083, outEndSec: 1.292, sourceInSec: 0, sourceOutSec: 1.208 };
    expect(editHolds({ segments: [segment] })).toEqual([]);
  });

  it('maps a retimed, trimmed clip after a cold open and in a changed order', () => {
    const map = musicVideoEditMap([
      // Shot b plays first: 2x speed from source 2 s, so its 4 s of song cover source 2–10 s.
      section({ sceneId: 'b', videoPath: '/v/take-b.mp4', rate: 2, inSec: 1, outSec: 5, sourceSec: 6 }, 0, 4),
      // Shot a plays second at normal speed from source 0.5 s.
      section({ sceneId: 'a', videoPath: '/v/take-a.mp4', inSec: 0.5, outSec: 3.5, sourceSec: 5.5 }, 4, 7),
    ], { leadSec: 1.5, sceneTakes: new Map([['b', 'hist-b']]) });
    expect(map.segments[0]).toMatchObject({ shotId: 'b', takeFile: 'take-b.mp4', takeHistoryId: 'hist-b', rate: 2, sourceInSec: 2, sourceOutSec: 10, outStartSec: 1.5, outEndSec: 5.5 });
    // An action at source 6–8 s of take b lands 2 s into its shot (retimed by half), plus the cold open.
    expect(mapSourceSpan(map, { takeFile: 'take-b.mp4', startSec: 6, endSec: 8 })).toEqual({
      status: 'mapped', ranges: [{ segmentIndex: 0, startSec: 3.5, endSec: 4.5, sourceStartSec: 6, sourceEndSec: 8 }],
    });
    // Take a's first half second was trimmed: an action at 0–1 s keeps only 0.5–1 s.
    expect(mapSourceSpan(map, { takeFile: 'take-a.mp4', startSec: 0, endSec: 1 })).toMatchObject({ status: 'partial', ranges: [{ startSec: 5.5, endSec: 6 }] });
    expect(mapSourceSpan(map, { takeFile: 'take-a.mp4', startSec: 4, endSec: 5 })).toEqual({ status: 'trimmed-out', ranges: [] });
    expect(mapSourceSpan(map, { takeFile: 'take-z.mp4', startSec: 0, endSec: 1 })).toEqual({ status: 'not-in-edit', ranges: [] });
    expect(mapSourceSpan(null, { takeFile: 'take-a.mp4', startSec: 0, endSec: 1 })).toEqual({ status: 'unmapped', ranges: [] });
  });

  it('marks a looping or reversed clip ambiguous instead of guessing a placement', () => {
    const map = musicVideoEditMap([
      section({ sceneId: 'a', videoPath: '/v/take-a.mp4', inSec: 0, outSec: 8, sourceSec: 3 }, 0, 8),
      section({ sceneId: 'b', videoPath: '/v/take-b.mp4', inSec: 0, outSec: 2, sourceSec: 2, reverse: true }, 8, 10),
    ]);
    expect(map.segments[0].loop).toBe(true);
    expect(mapSourceSpan(map, { takeFile: 'take-a.mp4', startSec: 1, endSec: 2 }).status).toBe('ambiguous');
    expect(mapSourceSpan(map, { takeFile: 'take-b.mp4', startSec: 0, endSec: 1 }).status).toBe('ambiguous');
  });
});
