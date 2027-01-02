// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { framingAt } from '../../../server/lib/film/filmFrame.js';
import {
  assetUrl,
  segmentDuration,
  timelineDuration,
  findSegmentAt,
  fadeMultiplier,
  overlayOpacityAt,
  audioTrackStateAt,
  stripKey,
  withKeys,
  timelinePatch,
  clampTrim,
  trimRefusal,
  fitFadePatch,
  segmentVolumeAt,
  firstProjectClipId,
  projectSummary,
  canvasAspectRatio,
  resolvePlaybackLanes,
  historySourceDuration,
  clipSourceTimeAt,
  cutClip,
  timelineFps,
  imageLabel,
  segmentLabel,
  segmentName,
  shortName,
  renderOnlyEffects,
} from './videoTimelineModel';
import { resolveClipSpan } from '../../../server/lib/video/videoTimelineSourceSpans.js';

const clip = (inSec, outSec) => ({ type: 'clip', clipId: 'c', inSec, outSec });
const still = (durationSec) => ({ type: 'still', assetKind: 'images', assetFile: 'a.png', durationSec });

describe('picture and segment names', () => {
  it('names a picture by its prompt, else by when it was made, else by its file', () => {
    expect(imageLabel({ filename: 'x.png', prompt: '  A red kite  ', createdAt: '2026-12-01T10:00:00Z' })).toBe('A red kite');
    expect(imageLabel({ filename: 'x.png', prompt: '  ', createdAt: '2026-12-01T10:00:00Z' })).toMatch(/^Image from .+/);
    expect(imageLabel({ filename: 'x.png' })).toBe('x.png');
    expect(imageLabel({ filename: 'x.png', createdAt: 'not a date' })).toBe('x.png');
    expect(imageLabel(undefined, 'x.png')).toBe('x.png');
  });

  it('keeps the full text for a block and cuts a message at a word, or mid-word when no space fits', () => {
    const prompt = 'A red kite climbs over the harbour at sunset with gulls';
    expect(segmentLabel({ type: 'clip' }, { prompt })).toBe(prompt);
    expect(segmentName({ type: 'clip' }, { prompt })).toBe('A red kite climbs over the harbour at…');
    expect(shortName('short label')).toBe('short label');
    expect(shortName('one two three', 7)).toBe('one two…');
    expect(shortName('x'.repeat(50))).toBe(`${'x'.repeat(40)}…`);
    expect(segmentLabel({ type: 'still', assetFile: 'f.png' }, null, { filename: 'f.png', prompt: 'A still' })).toBe('A still');
    expect(segmentLabel({ type: 'still', assetFile: 'f.png' }, null, undefined)).toBe('f.png');
  });
});

describe('assetUrl', () => {
  it('maps each allowlisted kind to its served directory', () => {
    expect(assetUrl('images', 'plate.png')).toBe('/data/images/plate.png');
    expect(assetUrl('music', 'bed.mp3')).toBe('/data/music/bed.mp3');
    expect(assetUrl('video-thumbnails', 'thumb.jpg')).toBe('/data/video-thumbnails/thumb.jpg');
  });

  it('encodes the filename so a space or hash cannot break the URL', () => {
    expect(assetUrl('images', 'my plate #2.png')).toBe('/data/images/my%20plate%20%232.png');
  });

  it('returns null for an unknown kind or an empty filename', () => {
    expect(assetUrl('videos', 'x.mp4')).toBeNull();
    expect(assetUrl('images', '')).toBeNull();
  });
});

describe('segmentDuration / timelineDuration', () => {
  it('measures a still by its hold and a clip by its trim', () => {
    expect(segmentDuration(still(3))).toBe(3);
    expect(segmentDuration(clip(1, 4))).toBe(3);
  });

  it('counts a clip\'s held last frame after its trim', () => {
    expect(segmentDuration({ ...clip(1, 4), holdSec: 0.5 })).toBe(3.5);
  });

  it('never goes negative on an inverted trim', () => {
    expect(segmentDuration(clip(4, 1))).toBe(0);
  });

  it('sums a heterogeneous lane', () => {
    expect(timelineDuration([clip(0, 2), still(3), clip(1, 2)])).toBe(6);
  });
});

describe('findSegmentAt', () => {
  const lane = [clip(0, 2), still(3), clip(5, 6)];

  it('maps project time into the right segment', () => {
    expect(findSegmentAt(lane, 0.5)).toEqual({ index: 0, within: 0.5, startAtProj: 0 });
    expect(findSegmentAt(lane, 3)).toEqual({ index: 1, within: 1, startAtProj: 2 });
    expect(findSegmentAt(lane, 5.5)).toEqual({ index: 2, within: 0.5, startAtProj: 5 });
  });

  it('falls through an exact seam to the NEXT segment', () => {
    expect(findSegmentAt(lane, 2).index).toBe(1);
    expect(findSegmentAt(lane, 5).index).toBe(2);
  });

  it('clamps past the end to the last segment', () => {
    expect(findSegmentAt(lane, 99).index).toBe(2);
  });
});

describe('fadeMultiplier', () => {
  it('is 1 with no fades', () => {
    expect(fadeMultiplier(0, 0, 4, 2)).toBe(1);
  });

  it('ramps linearly in and out, matching ffmpeg\'s default tri curve', () => {
    expect(fadeMultiplier(1, 0, 4, 0)).toBe(0);
    expect(fadeMultiplier(1, 0, 4, 0.5)).toBeCloseTo(0.5);
    expect(fadeMultiplier(1, 0, 4, 1)).toBe(1);
    expect(fadeMultiplier(0, 2, 4, 3)).toBeCloseTo(0.5);
    expect(fadeMultiplier(0, 2, 4, 4)).toBe(0);
  });

  it('multiplies where an overlapping pair leaves no full-opacity window', () => {
    // 3s of fade across a 2s segment — the probe-clamped case.
    expect(fadeMultiplier(1.5, 1.5, 2, 1)).toBeCloseTo(1 / 1.5 * (1 / 1.5));
  });

  it('returns 1 rather than dividing by a zero duration', () => {
    expect(fadeMultiplier(1, 1, 0, 0)).toBe(1);
  });
});

describe('overlayOpacityAt', () => {
  const overlay = { startSec: 2, durationSec: 4, opacity: 0.5, fadeInSec: 1, fadeOutSec: 1 };

  it('is fully transparent outside its window', () => {
    expect(overlayOpacityAt(overlay, 1.9)).toBe(0);
    expect(overlayOpacityAt(overlay, 6.1)).toBe(0);
  });

  it('scales its configured opacity by the alpha ramp', () => {
    expect(overlayOpacityAt(overlay, 2)).toBe(0);
    expect(overlayOpacityAt(overlay, 2.5)).toBeCloseTo(0.25);
    expect(overlayOpacityAt(overlay, 4)).toBeCloseTo(0.5);
    expect(overlayOpacityAt(overlay, 5.5)).toBeCloseTo(0.25);
  });

  it('is gone at its end time when it ends mid-cut', () => {
    expect(overlayOpacityAt({ startSec: 1, durationSec: 1 }, 2, 4)).toBe(0);
  });

  it('stays on the last frame when it runs to the end of the cut', () => {
    expect(overlayOpacityAt({ startSec: 1, durationSec: 3 }, 4, 4)).toBe(1);
  });

  it('defaults a missing opacity to fully opaque', () => {
    expect(overlayOpacityAt({ startSec: 0, durationSec: 2 }, 1)).toBe(1);
  });
});

describe('audioTrackStateAt', () => {
  const track = { startSec: 2, offsetSec: 30, durationSec: 4, volume: 0.8, fadeInSec: 1, fadeOutSec: 0 };

  it('is silent and inactive before its start', () => {
    expect(audioTrackStateAt(track, 0)).toMatchObject({ active: false, volume: 0 });
  });

  it('seeks the source at offset + elapsed, not at project time', () => {
    expect(audioTrackStateAt(track, 3).sourceTime).toBe(31);
  });

  it('applies the fade ramp to the configured volume', () => {
    expect(audioTrackStateAt(track, 2.5).volume).toBeCloseTo(0.4);
    expect(audioTrackStateAt(track, 4).volume).toBeCloseTo(0.8);
  });

  it('goes inactive at the exact end so it cannot double up with the next placement', () => {
    expect(audioTrackStateAt(track, 6).active).toBe(false);
  });
});

describe('save helpers', () => {
  it('strips the client-only _key', () => {
    expect(stripKey({ _key: 'k', clipId: 'c', inSec: 0 })).toEqual({ clipId: 'c', inSec: 0 });
  });

  it('gives every loaded lane entry a distinct key', () => {
    const keyed = withKeys([still(1), still(1)], 'seg');
    expect(keyed[0]._key).not.toBe(keyed[1]._key);
    expect(keyed[0]).toMatchObject({ type: 'still', durationSec: 1 });
  });

  it('builds a PATCH body with every lane present and no keys', () => {
    const patch = timelinePatch({
      segments: [{ ...clip(0, 2), _key: 'a' }],
      overlays: [{ assetKind: 'images', assetFile: 'l.png', startSec: 0, durationSec: 1, _key: 'b' }],
      audio: { clipVolume: 0.5, tracks: [{ assetKind: 'music', assetFile: 'b.mp3', startSec: 0, durationSec: 2, _key: 'c' }] },
    });

    expect(JSON.stringify(patch)).not.toContain('_key');
    expect(patch.segments).toHaveLength(1);
    expect(patch.overlays).toHaveLength(1);
    expect(patch.audio).toMatchObject({ clipVolume: 0.5 });
  });

  it('sends every lane even when empty, so clearing one actually persists', () => {
    expect(timelinePatch({})).toEqual({ segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] }, supportsAttachments: true });
  });
});
describe('clampTrim', () => {
  const segment = { inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0 };

  it('clamps out to the source duration', () => {
    expect(clampTrim(segment, { outSec: 99 }, 5, 24)).toMatchObject({ outSec: 5 });
  });

  it('keeps at least one frame between in and out, matching the server guard', () => {
    // 24fps → 1/24s minimum, not the old hardcoded 0.04.
    expect(clampTrim(segment, { inSec: 4 }, 4, 24).outSec - clampTrim(segment, { inSec: 4 }, 4, 24).inSec)
      .toBeCloseTo(1 / 24);
  });

  it('shrinks fades that no longer fit the tightened trim', () => {
    const faded = { inSec: 0, outSec: 4, fadeInSec: 1, fadeOutSec: 1 };
    const patched = clampTrim(faded, { outSec: 1 }, 4, 24);
    expect(patched.fadeInSec + patched.fadeOutSec).toBeCloseTo(1);
  });
});

describe('trimRefusal', () => {
  const segment = { inSec: 6, outSec: 8, fadeInSec: 0, fadeOutSec: 0 };

  it('refuses an Out at or before In, naming In at two decimals', () => {
    expect(trimRefusal(segment, { outSec: 2 }, 24)).toBe('Out must be after In, 6.00');
    expect(trimRefusal(segment, { outSec: 6 }, 24)).toBe('Out must be after In, 6.00');
  });

  it('refuses an In at or after Out, naming Out', () => {
    expect(trimRefusal(segment, { inSec: 9 }, 24)).toBe('In must be before Out, 8.00');
    expect(trimRefusal(segment, { inSec: 8 }, 24)).toBe('In must be before Out, 8.00');
  });

  it('refuses a value closer than one frame to the other end', () => {
    expect(trimRefusal(segment, { outSec: 6 + 1 / 48 }, 24)).not.toBeNull();
    expect(trimRefusal(segment, { inSec: 8 - 1 / 48 }, 24)).not.toBeNull();
  });

  it('accepts exactly one frame from the other end', () => {
    expect(trimRefusal(segment, { outSec: 6 + 1 / 24 }, 24)).toBeNull();
    expect(trimRefusal(segment, { inSec: 8 - 1 / 24 }, 24)).toBeNull();
  });

  it('accepts ordinary trims and leaves past-source values to clampTrim', () => {
    expect(trimRefusal(segment, { outSec: 7 }, 24)).toBeNull();
    expect(trimRefusal(segment, { inSec: 1 }, 24)).toBeNull();
    expect(trimRefusal(segment, { outSec: 99 }, 24)).toBeNull();
  });
});

describe('fitFadePatch', () => {
  it('leaves a fitting fade pair untouched', () => {
    expect(fitFadePatch({ fadeInSec: 0.5, fadeOutSec: 0.5 }, { fadeInSec: 1 }, 4)).toEqual({ fadeInSec: 1 });
  });

  it('scales an over-long pair down proportionally rather than dropping one', () => {
    const patched = fitFadePatch({ fadeInSec: 1, fadeOutSec: 3 }, { fadeInSec: 1 }, 2);
    expect(patched.fadeInSec).toBeCloseTo(0.5);
    expect(patched.fadeOutSec).toBeCloseTo(1.5);
  });

  it('zeroes both fades when the duration collapses', () => {
    const patched = fitFadePatch({ fadeInSec: 1, fadeOutSec: 1 }, { durationSec: 0 }, 0);
    expect(patched).toMatchObject({ fadeInSec: 0, fadeOutSec: 0 });
  });
});

describe('segmentVolumeAt — preview must audition what the export mixes', () => {
  const seg = { type: 'clip', clipId: 'c', inSec: 0, outSec: 4, volume: 0.5, fadeInSec: 1, fadeOutSec: 0 };

  it('multiplies the project clip volume by the segment volume, exactly as the export chain does', () => {
    // Export builds `volume=${clipVolume * seg.volume}` ahead of the afade.
    expect(segmentVolumeAt(seg, 0.4, 2)).toBeCloseTo(0.2);
  });

  it('applies the segment fade on top of that product', () => {
    expect(segmentVolumeAt(seg, 1, 0.5)).toBeCloseTo(0.25);
    expect(segmentVolumeAt(seg, 1, 1)).toBeCloseTo(0.5);
  });

  it('defaults a missing clipVolume/volume to unity', () => {
    expect(segmentVolumeAt({ type: 'clip', inSec: 0, outSec: 2 }, null, 1)).toBe(1);
  });

  it('caps at 1 — a >1x multiplier cannot be honoured by a media element', () => {
    expect(segmentVolumeAt({ type: 'clip', inSec: 0, outSec: 2, volume: 4 }, 2, 1)).toBe(1);
  });

  it('is silent for a still — it carries no audio track', () => {
    expect(segmentVolumeAt({ type: 'still', durationSec: 3 }, 1, 1)).toBe(0);
  });
});

describe('projectSummary — the index must count the lane, not the mirror', () => {
  const thumbFor = (id) => (id === 'c1' ? 'c1.jpg' : null);

  it('counts stills, which the derived clips mirror deliberately omits', () => {
    const summary = projectSummary({
      segments: [
        { type: 'clip', clipId: 'c1', inSec: 0, outSec: 2 },
        { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3 },
      ],
      // A layered project's mirror carries only its clip segments; reading it
      // here would under-report the timeline the editor actually plays.
      clips: [{ clipId: 'c1', inSec: 0, outSec: 2 }],
    }, thumbFor);

    expect(summary).toMatchObject({ blockCount: 2, totalSec: 5 });
  });

  it('counts the source-clamped trim when history durations are supplied, like the export', () => {
    const project = {
      segments: [
        { type: 'clip', clipId: 'c1', inSec: 0, outSec: 8 },
        { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3 },
      ],
    };
    expect(projectSummary(project, thumbFor, () => 1)).toMatchObject({ totalSec: 4 });
    // An unknown source length keeps the authored trim.
    expect(projectSummary(project, thumbFor, () => null)).toMatchObject({ totalSec: 11 });
    expect(projectSummary(project, thumbFor)).toMatchObject({ totalSec: 11 });
  });

  it('does not report a stills-only project as empty', () => {
    const summary = projectSummary({
      segments: [{ type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 4 }],
      clips: [],
    }, thumbFor);

    expect(summary).toMatchObject({ blockCount: 1, totalSec: 4, firstThumb: '/data/images/plate.png' });
  });

  it('falls back to clips for a v1 project, where the mirror IS the lane', () => {
    expect(projectSummary({ clips: [{ clipId: 'c1', inSec: 1, outSec: 4 }] }, thumbFor))
      .toMatchObject({ blockCount: 1, totalSec: 3, firstThumb: '/data/video-thumbnails/c1.jpg' });
  });

  it('takes the first block\'s thumbnail, still or clip', () => {
    expect(projectSummary({
      segments: [
        { type: 'still', assetKind: 'images', assetFile: 'first.png', durationSec: 1 },
        { type: 'clip', clipId: 'c1', inSec: 0, outSec: 1 },
      ],
    }, thumbFor).firstThumb).toBe('/data/images/first.png');
  });

  it('reports an empty project as empty rather than throwing', () => {
    expect(projectSummary({}, thumbFor)).toEqual({ totalSec: 0, blockCount: 0, firstThumb: null });
  });

  it('reads pre-computed summary rows for clip, stills-only, still-first, and empty projects', () => {
    const clipRow = { id: 'p1', name: 'Clip Cut', blockCount: 2, totalSec: 7.5, firstClipId: 'c1', firstStill: null };
    expect(firstProjectClipId(clipRow)).toBe('c1');
    expect(projectSummary(clipRow, thumbFor)).toEqual({
      totalSec: 7.5,
      blockCount: 2,
      firstThumb: '/data/video-thumbnails/c1.jpg',
    });

    const stillOnlyRow = {
      id: 'p2', name: 'Stills', blockCount: 1, totalSec: 4,
      firstClipId: null, firstStill: { assetKind: 'images', assetFile: 'plate.png' },
    };
    expect(firstProjectClipId(stillOnlyRow)).toBeNull();
    expect(projectSummary(stillOnlyRow, thumbFor)).toEqual({
      totalSec: 4,
      blockCount: 1,
      firstThumb: '/data/images/plate.png',
    });

    const stillFirstRow = {
      id: 'p3', name: 'Still First', blockCount: 3, totalSec: 9,
      firstClipId: null, firstStill: { assetKind: 'images', assetFile: 'cover.png' },
    };
    expect(firstProjectClipId(stillFirstRow)).toBeNull();
    expect(projectSummary(stillFirstRow, thumbFor)).toEqual({
      totalSec: 9,
      blockCount: 3,
      firstThumb: '/data/images/cover.png',
    });

    const emptyRow = { id: 'p4', name: 'Empty', blockCount: 0, totalSec: 0, firstClipId: null, firstStill: null };
    expect(firstProjectClipId(emptyRow)).toBeNull();
    expect(projectSummary(emptyRow, thumbFor)).toEqual({ totalSec: 0, blockCount: 0, firstThumb: null });
  });

  it('prefers firstClipId thumbnail when present and falls back to firstStill when missing', () => {
    const clipThenStillRow = {
      id: 'p5', name: 'Clip Then Still', blockCount: 2, totalSec: 7,
      firstClipId: 'c1', firstStill: { assetKind: 'images', assetFile: 'cover.jpg' },
    };
    expect(firstProjectClipId(clipThenStillRow)).toBe('c1');
    // When clip thumbnail exists, clip wins (clip preceded still).
    expect(projectSummary(clipThenStillRow, thumbFor)).toEqual({
      totalSec: 7,
      blockCount: 2,
      firstThumb: '/data/video-thumbnails/c1.jpg',
    });
    // When clip thumbnail is missing, falls back to cover.jpg matching full projectSummary.
    const fullProject = {
      segments: [
        { type: 'clip', clipId: 'missing', inSec: 0, outSec: 4 },
        { type: 'still', assetKind: 'images', assetFile: 'cover.jpg', durationSec: 3 },
      ],
    };
    const missingClipSummaryRow = { ...clipThenStillRow, firstClipId: 'missing' };
    expect(projectSummary(missingClipSummaryRow, thumbFor)).toEqual(projectSummary(fullProject, thumbFor));
    expect(projectSummary(missingClipSummaryRow, thumbFor).firstThumb).toBe('/data/images/cover.jpg');
  });
});

describe('overlayOpacityAt — clamped to the timeline length like the export', () => {
  const overlay = { startSec: 4, durationSec: 6, opacity: 1, fadeInSec: 0, fadeOutSec: 2 };

  it('pulls the fade-out earlier when the overlay outruns the video lane', () => {
    // The export clamps the overlay's end to the timeline length, so its
    // 2s fade-out lands at 6s–8s, not 8s–10s.
    expect(overlayOpacityAt(overlay, 7, 8)).toBeCloseTo(0.5);
    expect(overlayOpacityAt(overlay, 8, 8)).toBe(0);
  });

  it('uses the configured window when the overlay fits', () => {
    expect(overlayOpacityAt(overlay, 7, 30)).toBe(1);
    expect(overlayOpacityAt(overlay, 9, 30)).toBeCloseTo(0.5);
  });

  it('is fully transparent once the limit cuts the window to nothing', () => {
    expect(overlayOpacityAt(overlay, 4, 4)).toBe(0);
  });
});

describe('canvasAspectRatio — the preview must match the export canvas', () => {
  const dims = { c1: { width: 1080, height: 1920 }, c2: { width: 1920, height: 1080 } };
  const dimsFor = (id) => dims[id];

  it('takes the FIRST clip segment, mirroring resolveTimeline', () => {
    expect(canvasAspectRatio([
      { type: 'still', assetKind: 'images', assetFile: 'a.png', durationSec: 2 },
      { type: 'clip', clipId: 'c1' },
      { type: 'clip', clipId: 'c2' },
    ], dimsFor)).toBeCloseTo(1080 / 1920);
  });

  it('takes a film cut\'s own frame over its clips, and ignores one the server would ignore', () => {
    const segments = [{ type: 'clip', clipId: 'c2' }];
    expect(canvasAspectRatio(segments, dimsFor, { width: 1080, height: 1920 })).toBeCloseTo(1080 / 1920);
    expect(canvasAspectRatio(segments, dimsFor, { width: 0, height: 1920 })).toBeCloseTo(1920 / 1080);
  });

  it('falls back to the server default for a stills-only project', () => {
    expect(canvasAspectRatio([{ type: 'still', assetKind: 'images', assetFile: 'a.png', durationSec: 2 }], dimsFor))
      .toBeCloseTo(1280 / 720);
  });

  it('skips a clip whose dimensions are unknown rather than dividing by zero', () => {
    expect(canvasAspectRatio([{ type: 'clip', clipId: 'gone' }, { type: 'clip', clipId: 'c2' }], dimsFor))
      .toBeCloseTo(1920 / 1080);
  });
});

describe('overlay fade parity when the timeline clamps the window', () => {
  // 5s timeline, overlay starting at 4.5s with a 3s body and a 2s fade-out:
  // the window is cut to 0.5s, so the 2s fade cannot run as authored. Preview
  // and export must compress it identically or the render pops off on the
  // last frame while the editor showed it already gone.
  const overlay = { startSec: 4.5, durationSec: 3, opacity: 1, fadeInSec: 0, fadeOutSec: 2 };

  it('compresses the fade into the visible window, reaching zero exactly at the end', () => {
    expect(overlayOpacityAt(overlay, 4.5, 5)).toBe(1);
    expect(overlayOpacityAt(overlay, 4.75, 5)).toBeCloseTo(0.5);
    expect(overlayOpacityAt(overlay, 5, 5)).toBe(0);
  });

  it('leaves an unclamped overlay on its authored ramp', () => {
    // Window [4.5, 7.5]; the 2s ramp therefore runs 5.5s → 7.5s.
    expect(overlayOpacityAt(overlay, 5.5, 30)).toBe(1);
    expect(overlayOpacityAt(overlay, 6.5, 30)).toBeCloseTo(0.5);
    expect(overlayOpacityAt(overlay, 7.5, 30)).toBe(0);
  });
});

describe('resolvePlaybackLanes — the preview plays what the export renders', () => {
  const lanes = {
    segments: [
      { _key: 's0', type: 'clip', clipId: 'c1', inSec: 0, outSec: 8, fadeInSec: 3, fadeOutSec: 3, volume: 1 },
      { _key: 's1', type: 'clip', clipId: 'c2', inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, volume: 1 },
    ],
    audio: {
      clipVolume: 1,
      tracks: [{ _key: 'b0', assetKind: 'music', assetFile: 'bed.mp3', startSec: 0, offsetSec: 0, durationSec: 10, volume: 1, fadeInSec: 4, fadeOutSec: 4 }],
    },
  };
  const resolve = (sources = {}, beds = {}) => resolvePlaybackLanes(lanes, {
    sourceDurationFor: (id) => sources[id] ?? null,
    bedDurationFor: (track) => beds[track.assetFile] ?? null,
  });

  it('matches the export for a clip shorter than its trim (resolveTimeline: 1s, fades 0.5s/0.5s)', () => {
    const { segments } = resolve({ c1: 1 });
    expect(timelineDuration(segments)).toBe(5);
    // The second cut starts at 1s, not 8s.
    expect(findSegmentAt(segments, 1.2)).toMatchObject({ index: 1, startAtProj: 1 });
    expect(segments[0]).toMatchObject({ outSec: 1, fadeInSec: 0.5, fadeOutSec: 0.5, _key: 's0' });
    expect(segmentVolumeAt(segments[0], 1, 0.5)).toBe(1);
  });

  it('matches the export for a short bed file (resolveTimeline: 2s, fades 1s/1s)', () => {
    const [track] = resolve({}, { 'bed.mp3': 2 }).audio.tracks;
    expect(track).toMatchObject({ offsetSec: 0, durationSec: 2, fadeInSec: 1, fadeOutSec: 1, _key: 'b0' });
    expect(audioTrackStateAt(track, 0.5).volume).toBeCloseTo(0.5);
    expect(audioTrackStateAt(track, 2).active).toBe(false);
  });

  it('keeps the authored spans, by identity, when no source length is known', () => {
    const resolved = resolve();
    expect(resolved.segments[1]).toBe(lanes.segments[1]);
    // Fades already fit the authored span, so nothing moves.
    expect(resolved.segments[0]).toMatchObject({ outSec: 8, fadeInSec: 3, fadeOutSec: 3 });
    expect(resolved.audio.tracks[0]).toBe(lanes.audio.tracks[0]);
  });
});

describe('a held last frame in the preview model', () => {
  it('keeps the hold and lets a fade run across it when the source is shorter than the trim', () => {
    const held = { ...clip(0, 4), holdSec: 1, fadeOutSec: 2 };
    const { segments } = resolvePlaybackLanes({ segments: [held], audio: { tracks: [] } }, { sourceDurationFor: () => 3, bedDurationFor: () => null });
    expect(segments[0]).toMatchObject({ outSec: 3, holdSec: 1, fadeOutSec: 2 });
    expect(segmentDuration(segments[0])).toBe(4);
  });

  it('sizes a trim edit\'s fades against the held span', () => {
    // 3 s trim + 2 s hold fits a 5 s fade, so the patch leaves it alone; without the hold it must shrink.
    expect(clampTrim({ ...clip(0, 4), holdSec: 2, fadeOutSec: 5 }, { outSec: 3 }, 10, 24)).toEqual({ inSec: 0, outSec: 3 });
    expect(clampTrim({ ...clip(0, 4), fadeOutSec: 5 }, { outSec: 3 }, 10, 24).fadeOutSec).toBeLessThan(5);
  });
});

describe('historySourceDuration for uploads', () => {
  it('falls back to the stored durationSec and keeps frame-based length for generated clips', () => {
    expect(historySourceDuration({ durationSec: 3 })).toBe(3);
    expect(historySourceDuration({ numFrames: 48, fps: 24, durationSec: 9 })).toBe(2);
    expect(historySourceDuration({})).toBeNull();
    expect(historySourceDuration({ durationSec: 0 })).toBeNull();
    // An 8 s upload resolves to an 8 s span, not a made-up 4 s.
    expect(resolveClipSpan({ inSec: 0, outSec: 8 }, historySourceDuration({ durationSec: 8 })).duration).toBe(8);
  });
});

describe('retimed and reversed clips', () => {
  const doubled = { ...clip(1, 7), speedFps: 24 };

  it('plays 6 s of source at 2x for 3 s, with trims and fades fitting that length', () => {
    expect(segmentDuration(doubled)).toBe(3);
    expect(segmentDuration({ ...doubled, holdSec: 1 })).toBe(4);
    const trimmed = clampTrim({ ...doubled, fadeInSec: 2, fadeOutSec: 2 }, { outSec: 7 }, 10, 24);
    expect(trimmed.fadeInSec + trimmed.fadeOutSec).toBeCloseTo(3);
    // A source shorter than the stored trim refits fades on the retimed length too.
    const resolved = resolveClipSpan({ ...doubled, fadeInSec: 2, fadeOutSec: 2 }, 5);
    expect(resolved.duration).toBe(4);
    expect(resolved.fadeInSec + resolved.fadeOutSec).toBeCloseTo(2);
  });

  it('shows the source time the export plays at that project time', () => {
    expect(clipSourceTimeAt(doubled, 1)).toBe(3);
    // A held tail rests on the last frame before Out: the export never plays the one at Out.
    expect(Math.floor(clipSourceTimeAt({ ...doubled, holdSec: 1 }, 3.5) * 24)).toBe(7 * 24 - 1);
    const reversed = { ...doubled, reverse: true };
    // Output frame k of a 24 fps export reads source frame (out*24 - 1 - 2k).
    expect(Math.floor(clipSourceTimeAt(reversed, 1) * 24)).toBe(7 * 24 - 1 - 48);
    expect(clipSourceTimeAt({ ...reversed, holdSec: 1 }, 3.5)).toBe(1);
  });
});

describe('cutClip', () => {
  const source = { fps: 24, sourceDur: 10, sourceFps: 24 };
  const full = {
    ...clip(1, 5), _key: 'a', fadeInSec: 0.5, fadeOutSec: 0.5, volume: 0.4, mirror: true, filmLook: { preset: 'x' },
  };
  const cut = (segment, within, edit, options = source) => cutClip(segment, within, edit, options).clips;
  const reason = (segment, within, edit, options = source) => cutClip(segment, within, edit, options).reason;

  it('splits at the start of the picture: the first part keeps the fade in, the second the fade out', () => {
    const [first, second] = cut(full, 1.51, 'split'); // frame 36 of the clip
    expect(first).toMatchObject({ _key: 'a', inSec: 1, outSec: 2.5, fadeInSec: 0.5, fadeOutSec: 0 });
    expect(second).toMatchObject({ inSec: 2.5, outSec: 5, fadeInSec: 0, fadeOutSec: 0.5 });
    expect(second._key).not.toBe('a');
    for (const part of [first, second]) expect(part).toMatchObject({ volume: 0.4, mirror: true, filmLook: { preset: 'x' } });
    expect(segmentDuration(first) + segmentDuration(second)).toBeCloseTo(4, 9);
  });

  it('keeps a moving crop where it was on every picture that stays, also over a held tail', () => {
    const crop = { x: 50, y: 50, to: { x: 20, y: 50, zoom: 2 } };
    for (const base of [{ ...clip(1, 4), holdSec: 1, crop }, { type: 'still', durationSec: 4, crop }]) {
      const [first, second] = cut(base, 1, 'split');
      const [kept] = cut(base, 1, 'start');
      const [ended] = cut(base, 1 - 1 / 24, 'end');
      for (const sec of [0, 0.5, 1]) expect(framingAt(first.crop, sec).zoom).toBeCloseTo(framingAt(crop, sec / 4).zoom, 5);
      for (const sec of [0, 1.5, 3]) expect(framingAt(second.crop, sec / 3).x).toBeCloseTo(framingAt(crop, (1 + sec) / 4).x, 4);
      expect([ended.crop, kept.crop]).toEqual([first.crop, second.crop]);
    }
    expect(cut({ ...full, crop: { x: 10, y: 50 } }, 1, 'split').map((part) => part.crop)).toEqual([{ x: 10, y: 50 }, { x: 10, y: 50 }]);
    expect(cut(full, 1, 'split')[0]).not.toHaveProperty('crop');
  });

  const effects = {
    transitionIn: 'fade-black', transitionOut: 'fade-black', cutEffect: { style: 'fade-black' },
    glitches: [{ atSec: 0.5, kind: 'a' }, { atSec: 2.75, kind: 'b' }],
  };
  it.each([
    ['a clip', clip(1, 5)],
    ['a reversed clip', { ...clip(1, 5), reverse: true }],
    ['a still', { type: 'still', durationSec: 4 }],
  ])('gives each effect of %s to one part, at the same time of the film', (_name, base) => {
    const [first, second] = cut({ ...base, ...effects, textEffect: { text: 'Early', startSec: 0.5, endSec: 2.5 } }, 1.5, 'split');
    expect(first).toMatchObject({ transitionIn: 'fade-black', glitches: [{ atSec: 0.5, kind: 'a' }], textEffect: { text: 'Early', startSec: 0.5, endSec: 2.5 } });
    for (const key of ['transitionOut', 'cutEffect']) expect(first[key]).toBeUndefined();
    expect(second).toMatchObject({ transitionOut: 'fade-black', cutEffect: { style: 'fade-black' }, glitches: [{ atSec: 1.25, kind: 'b' }] });
    for (const key of ['transitionIn', 'textEffect']) expect(second[key]).toBeUndefined();

    const [before, after] = cut({ ...base, textEffect: { text: 'Late', startSec: 2, endSec: 3 } }, 1.5, 'split');
    expect(before.textEffect).toBeUndefined();
    expect(after.textEffect).toEqual({ text: 'Late', startSec: 0.5, endSec: 1.5 });
  });

  it('begins or ends the clip with the picture on screen', () => {
    expect(cut(full, 1.51, 'start')[0]).toMatchObject({ inSec: 2.5, outSec: 5, fadeInSec: 0.5, fadeOutSec: 0.5 });
    expect(cut(full, 1.51, 'end')[0].outSec).toBeCloseTo(1 + 37 / 24, 9);
  });

  it('keeps a wipe on each outer cut when splitting a shot, leaving the new join clean', () => {
    const wipeIn = { style: 'sync-roll', lengthSec: 0.5 };
    const wipeOut = { style: 'iris' };
    const [first, second] = cut({ ...full, wipeIn, wipeOut }, 1.5, 'split');
    expect(first.wipeIn).toEqual(wipeIn);
    expect(second.wipeOut).toEqual(wipeOut);
    expect(renderOnlyEffects([first, second])).toEqual([]);
    expect(renderOnlyEffects([still(1), first])).toEqual(['wipes']);
    expect(renderOnlyEffects([second, still(1)])).toEqual(['wipes']);
    expect(renderOnlyEffects([{ ...still(1), transitionOut: 'vhs-tear' }, first])).toEqual(['glitches']);
    expect(renderOnlyEffects([{ ...second, cutEffect: { style: 'fade-black' } }, first])).toEqual(['transitions']);
  });

  it('shrinks a fade that no longer fits the shortened clip', () => {
    const faded = { ...clip(0, 4), fadeInSec: 1, fadeOutSec: 2 };
    const [ended] = cut(faded, 1.5 - 1 / 24, 'end');
    expect(ended.fadeInSec + ended.fadeOutSec).toBeCloseTo(1.5, 9);
    expect(cut(faded, 0.5, 'split')[0].fadeInSec).toBeCloseTo(0.5, 9);
  });

  it.each([
    ['2x speed', { speedFps: 24 }],
    ['slowed', { speedFps: -18 }],
    ['odd speed', { speedFps: 5 }],
    ['reversed', { reverse: true }],
    ['reversed at another speed', { reverse: true, speedFps: 7 }],
    ['held', { holdSec: 1 }],
  ])('neither adds nor loses a frame at the join of a %s clip', (_, extra) => {
    const segment = { ...clip(1, 5), ...extra };
    const [first, second] = cut(segment, 1.01, 'split');
    expect(segmentDuration(first) * 24).toBeCloseTo(24, 6);
    expect(segmentDuration(first) + segmentDuration(second)).toBeCloseTo(segmentDuration(segment), 9);
    // The picture on screen starts the second part, and the source runs on across the join.
    expect(clipSourceTimeAt(second, 0)).toBeCloseTo(clipSourceTimeAt(segment, 1), 9);
    expect(segment.reverse ? second.outSec : second.inSec).toBe(segment.reverse ? first.inSec : first.outSec);
    expect(first.holdSec).toBeUndefined();
    expect(second.holdSec).toBe(extra.holdSec);
    expect(segmentDuration(cut(segment, 1.01, 'start')[0])).toBeCloseTo(segmentDuration(second), 9);
    expect(segmentDuration(cut(segment, 1.01, 'end')[0]) * 24).toBeCloseTo(25, 6);
  });

  it('splits between two frames of the cut only when asked to, so an overwrite keeps its length', () => {
    const at = 1.51;
    expect(segmentDuration(cut(full, at, 'split', { ...source, exact: true })[0])).toBeCloseTo(at, 9);
    expect(segmentDuration(cut(full, at, 'split')[0])).toBeCloseTo(1.5, 9);
  });

  it('changes Out with "start" and In with "end" on a reversed clip', () => {
    const back = { ...clip(1, 5), reverse: true };
    expect(cut(back, 1, 'start')[0]).toMatchObject({ inSec: 1, outSec: 4 });
    const [ended] = cut(back, 1, 'end');
    expect(ended.outSec).toBe(5);
    expect(ended.inSec).toBeCloseTo(4 - 1 / 24, 9);
  });

  it('cuts the length of a still', () => {
    const picture = { ...still(3), fadeInSec: 0.5, fadeOutSec: 0.5 };
    expect(cut(picture, 1, 'split').map((part) => [part.durationSec, part.fadeInSec, part.fadeOutSec])).toEqual([[1, 0.5, 0], [2, 0, 0.5]]);
    expect(cut(picture, 1, 'start')[0].durationSec).toBe(2);
    expect(cut(picture, 1, 'end')[0].durationSec).toBeCloseTo(25 / 24, 9);
  });

  it('refuses a playhead within one frame of an edge or in the held frame, and says why', () => {
    for (const edit of ['start', 'split', 'end']) {
      expect(reason(full, 0.03, edit)).toMatch(/past the start/);
      expect(reason(full, 3.97, edit)).toMatch(/before the end/);
      expect(reason(still(3), 3, edit)).toMatch(/before the end/);
      expect(reason({ ...full, holdSec: 1 }, 4, edit)).toMatch(/held last frame/);
    }
    // The last picture: nothing to end, unless a held tail follows it.
    expect(reason(full, 4 - 1 / 24, 'end')).toBe('The clip already ends at this picture.');
    const [ended] = cut({ ...full, holdSec: 1 }, 4 - 1 / 24, 'end');
    expect(ended).toMatchObject({ inSec: 1, outSec: 5 });
    expect(ended.holdSec).toBeUndefined();
    // At quarter speed one frame of the cut is a quarter of a source frame: a part needs four.
    const slow = { ...clip(0, 1), speedFps: -18 };
    expect(reason(slow, 1 / 24, 'split')).toBe('Too close to the start of the clip.');
    expect(reason(slow, 4 - 2 / 24, 'split')).toBe('Too close to the end of the clip.');
    expect(cut(slow, 4 / 24, 'split')).toHaveLength(2);
  });

  it('counts frames at the rate stored with the cut, else that of the first clip that reports one, else 24', () => {
    const metaFor = () => ({ fps: 30 });
    expect(timelineFps([clip(0, 1)], metaFor, 50)).toBe(50);
    expect(timelineFps([still(1), clip(0, 1)], metaFor)).toBe(30);
    expect(timelineFps([still(1)], metaFor)).toBe(24);
  });
});

describe('renderOnlyEffects — shot text', () => {
  it('names shot text for a cut whose only render-only addition is a text effect', () => {
    expect(renderOnlyEffects([{ ...clip(0, 2), textEffect: { text: 'Chapter One' } }])).toEqual(['shot text']);
    expect(renderOnlyEffects([clip(0, 2), still(1)])).toEqual([]);
  });
});
