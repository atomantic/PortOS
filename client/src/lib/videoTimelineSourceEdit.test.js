import { describe, expect, it } from 'vitest';
import fixture from '../../../server/lib/video/fixtures/timelineSourceEdits.json' with { type: 'json' };
import { framingAt } from '../../../server/lib/film/filmFrame.js';
import { MAX_SEGMENTS } from '../../../server/lib/video/videoTimelineConstraints.js';
import { pictureAt } from './videoTimelineSource.js';
import { insertSyncImpact, planSourceEdit, sameSourceEdit } from './videoTimelineSourceEdit.js';
import { stripKey, timelineDuration } from './videoTimelineModel.js';

const takes = {
  a: { id: 'a', filename: 'a.mp4', fps: 24, numFrames: 240 },
  b: { id: 'b', filename: 'b.mp4', fps: 24, numFrames: 240 },
  n: { id: 'n', filename: 'n.mp4', fps: 24, numFrames: 288 },
};
const metaFor = (id) => takes[id];
const clip = (clipId, inSec, outSec, over = {}) => ({ _key: `${clipId}${inSec}`, type: 'clip', clipId, inSec, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...over });
const still = (durationSec, over = {}) => ({ _key: 'still', type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec, fadeInSec: 0, fadeOutSec: 0, ...over });
const plan = (mode, segments, playheadSec, source = {}) => planSourceEdit({
  mode, segments, metaFor, playheadSec, source: { clip: takes.n, inSec: 2, outSec: 5, ...source },
});
const spans = ({ segments }) => segments.map((s) => (s.type === 'still' ? ['still', s.durationSec] : [s.clipId, s.inSec, s.outSec]));

describe('insert', () => {
  it('splits the clip at the playhead and adds the length of the range', () => {
    const edit = plan('insert', [clip('a', 0, 10, { fadeInSec: 0.5, fadeOutSec: 0.5 })], 4);
    expect(spans(edit)).toEqual([['a', 0, 4], ['n', 2, 5], ['a', 4, 10]]);
    expect(edit).toMatchObject({ startSec: 4, endSec: 7, totalSec: 10, durationChange: 3, undoKey: 'a0', replaced: [], shortened: false });
    expect(edit.split.clipId).toBe('a');
    expect(edit.segments[1]).toMatchObject({ _key: edit.key, volume: 1 });
    expect(edit.segments[0]).toMatchObject({ _key: 'a0', fadeInSec: 0.5, fadeOutSec: 0 });
    expect(edit.segments[2]).toMatchObject({ fadeInSec: 0, fadeOutSec: 0.5 });
    // The pictures at each cut: the last one before it and the first one after it.
    const at = (pairs) => pairs.map((pair) => pair.map((p) => p && [p.segment.clipId, Math.round(p.sourceSec * 24)]));
    expect(at(edit.edges.before)).toEqual([[['a', 95], ['a', 96]]]);
    expect(at(edit.edges.after)).toEqual([[['a', 95], ['n', 48]], [['n', 119], ['a', 96]]]);
  });

  it('goes between two clips at a cut, before the first and after the last, and leaves them as they are', () => {
    const lane = [clip('a', 0, 4), clip('b', 0, 4)];
    for (const [playhead, index] of [[0, 0], [0.02, 0], [4, 1], [4 - 1e-9, 1], [8, 2], [99, 2]]) {
      const edit = plan('insert', lane, playhead);
      expect(edit.segments.findIndex((s) => s._key === edit.key)).toBe(index);
      expect(edit.segments.filter((s) => s._key !== edit.key)).toEqual(lane);
      expect(edit.segments).toContain(lane[0]);
      expect(edit.split).toBeNull();
    }
    expect(plan('insert', [], 0)).toMatchObject({ startSec: 0, durationChange: 3, edges: { before: [[null, null]] } });
  });

  it('moves timed text and effects with their piece of the split clip', () => {
    const wipeIn = { style: 'iris' };
    const wipeOut = { style: 'sync-roll' };
    const edit = plan('insert', [clip('a', 0, 10, { mirror: true, wipeIn, wipeOut, textEffect: { text: 'Later', startSec: 6 } })], 4);
    expect(edit.segments[0]).toMatchObject({ mirror: true, wipeIn });
    expect(edit.segments[2]).toMatchObject({ mirror: true, wipeOut, textEffect: { text: 'Later', startSec: 2 } });
    for (const gone of [edit.segments[0].wipeOut, edit.segments[0].textEffect, edit.segments[2].wipeIn]) expect(gone).toBeUndefined();
  });

  it('mutes the placed clip for Picture only', () => {
    const edit = plan('insert', [clip('a', 0, 10)], 4, { pictureOnly: true });
    expect(edit.segments.map((s) => s.volume)).toEqual([1, 0, 1]);
  });

  it('refuses the held last frame, a full lane and a range that is not usable', () => {
    expect(plan('insert', [clip('a', 0, 4, { holdSec: 2 })], 5).reason).toMatch(/held last frame/);
    const full = Array.from({ length: MAX_SEGMENTS - 1 }, (_, i) => clip('a', 0, 1, { _key: `k${i}` }));
    expect(plan('insert', full, 1).segments).toHaveLength(MAX_SEGMENTS);
    expect(plan('insert', full, 0.5).reason).toMatch(/needs 201 clips, and the video lane holds 200/);
    expect(plan('insert', [clip('a', 0, 10)], 4, { clip: { id: 'n', filename: 'n.mp4' } }).reason).toMatch(/not known/);
    // One frame of a 60 fps take is less than a frame of this cut, and a whole one when the cut stores 60 fps.
    const frame = { clip: { ...takes.n, fps: 60 }, inSec: 1, outSec: 1 + 1 / 60 };
    expect(plan('insert', [clip('a', 0, 10)], 4, frame).reason).toMatch(/shorter than one frame of the cut/);
    expect(planSourceEdit({ mode: 'insert', segments: [clip('a', 0, 10)], metaFor, storedFps: 60, playheadSec: 4, source: frame }).segments).toHaveLength(3);
  });
});

describe('overwrite', () => {
  it('replaces the range across two clips and keeps both ends and the length', () => {
    const lane = [clip('a', 0, 4, { filmLook: { warmth: 1 }, fadeInSec: 0.5 }), clip('b', 1, 5, { volume: 0.4, fadeOutSec: 0.5 }), still(2)];
    const edit = plan('overwrite', lane, 2);
    expect(spans(edit)).toEqual([['a', 0, 2], ['n', 2, 5], ['b', 2, 5], ['still', 2]]);
    expect(edit).toMatchObject({ startSec: 2, endSec: 5, durationChange: 0, split: null });
    expect(edit.segments[0]).toMatchObject({ filmLook: { warmth: 1 }, fadeInSec: 0.5 });
    expect(edit.segments[2]).toMatchObject({ volume: 0.4, fadeOutSec: 0.5 });
    expect(edit.segments[3]).toBe(lane[2]);
    expect(edit.replaced.map(({ segment, sec }) => [segment.clipId, sec])).toEqual([['a', 2], ['b', 1]]);
  });

  it('covers whole clips, ends exactly at a cut and at the end of the cut', () => {
    const lane = [clip('a', 0, 2), still(1), clip('b', 0, 2)];
    expect(spans(plan('overwrite', lane, 0))).toEqual([['n', 2, 5], ['b', 0, 2]]);
    expect(spans(plan('overwrite', lane, 2))).toEqual([['a', 0, 2], ['n', 2, 5]]);
    expect(spans(plan('overwrite', lane, 1))).toEqual([['a', 0, 1], ['n', 2, 5], ['b', 1, 2]]);
  });

  it('refuses a range that runs past the end of the cut, also on an empty one', () => {
    const lane = [clip('a', 0, 4)];
    expect(plan('overwrite', lane, 2).reason).toBe('The range is 3.00s, and the cut has 2.00s after the playhead. Shorten the range, move the playhead back or insert instead.');
    expect(plan('overwrite', lane, 4).reason).toMatch(/has 0\.00s after/);
    expect(plan('overwrite', [], 0).reason).toMatch(/has 0\.00s after/);
  });

  it('needs room for two more clips inside one, and none when it covers clips in a full lane', () => {
    const full = Array.from({ length: MAX_SEGMENTS }, (_, i) => clip('a', 0, 5, { _key: `k${i}` }));
    expect(plan('overwrite', full, 1).reason).toMatch(/needs 202 clips/);
    expect(plan('overwrite', full, 0, { outSec: 7 }).segments).toHaveLength(MAX_SEGMENTS);
  });

  it('shortens a held tail it starts in, and refuses to end in one', () => {
    const lane = [clip('a', 0, 2, { holdSec: 2, fadeInSec: 0.5, fadeOutSec: 1 }), clip('b', 0, 4)];
    const edit = plan('overwrite', lane, 3);
    expect(edit.segments[0]).toMatchObject({ inSec: 0, outSec: 2, holdSec: 1, fadeInSec: 0.5, fadeOutSec: 0 });
    expect(timelineDuration(edit.segments)).toBeCloseTo(8, 9);
    // A moving crop stops where it was, and the pictures at the cuts say how far into their clip they are.
    const crop = { x: 50, y: 50, to: { x: 20, y: 50, zoom: 2 } };
    const moved = plan('overwrite', [{ ...lane[0], crop }, lane[1]], 3);
    expect(framingAt(moved.segments[0].crop, 1).zoom).toBeCloseTo(framingAt(crop, 0.75).zoom, 5);
    expect(moved.edges.after[0].map((picture) => picture.progress)).toEqual([expect.closeTo(1, 1), expect.closeTo(0, 1)]);
    // At the start of the hold nothing is held any more.
    expect(plan('overwrite', lane, 2).segments[0].holdSec).toBeUndefined();
    expect(plan('overwrite', lane, 0).reason).toMatch(/end in the held last frame/);
  });

  it('leaves no piece under a frame: the end moves back and the length of the cut stays', () => {
    for (const second of [5 - 0.01, 5 + 0.01]) {
      const lane = [clip('a', 0, second), clip('b', 0, 4)];
      const edit = plan('overwrite', lane, 2);
      expect(edit.shortened).toBe(true);
      expect(edit.endSec).toBeLessThan(5);
      expect(edit.endSec).toBeGreaterThan(5 - 1 / 24 - 1e-6);
      expect(edit.durationChange).toBe(0);
      expect(timelineDuration(edit.segments)).toBeCloseTo(second + 4, 9);
      for (const segment of edit.segments) expect(timelineDuration([segment])).toBeGreaterThan(1 / 24 - 1e-6);
    }
  });

  it('keeps the length when the take and the cut have different frame rates', () => {
    const ntsc = { ...takes.n, fps: 30000 / 1001, numFrames: 360 };
    const edit = plan('overwrite', [clip('a', 0, 4), clip('b', 0, 4)], 1.5, { clip: ntsc, inSec: 1, outSec: 1 + 1.7 });
    expect(edit.segments[1].outSec * ntsc.fps).toBeCloseTo(Math.round(2.7 * ntsc.fps), 6);
    expect(timelineDuration(edit.segments)).toBeCloseTo(8, 9);
  });

  it('measures a placed clip by its real source, not by a trim that outruns it', () => {
    // Clip a has 10 s of source, so its 12 s trim plays 10.
    const edit = plan('overwrite', [clip('a', 0, 12), clip('b', 0, 4)], 9);
    expect(spans(edit)).toEqual([['a', 0, 9], ['n', 2, 5], ['b', 2, 4]]);
    expect(edit.totalSec).toBe(14);
  });
});

it('tells the same edit from another one, whatever the new keys are', () => {
  const lane = [clip('a', 0, 10)];
  expect(sameSourceEdit(plan('insert', lane, 4), plan('insert', lane, 4.01))).toBe(true);
  expect(sameSourceEdit(plan('insert', lane, 4), plan('insert', lane, 5))).toBe(false);
  expect(sameSourceEdit(plan('insert', lane, 4), plan('overwrite', lane, 4))).toBe(false);
  expect(sameSourceEdit(plan('insert', lane, 4), plan('insert', lane, 4, { pictureOnly: true }))).toBe(false);
});

it('counts the overlays and audio tracks that play on after an insert', () => {
  const at = (startSec, durationSec) => ({ startSec, durationSec });
  expect(insertSyncImpact({ overlays: [at(0, 4), at(5, 1)], audio: { tracks: [at(0, 9), at(1, 3), at(4, 1)] } }, 4)).toEqual({ overlays: 1, tracks: 2 });
  expect(insertSyncImpact({}, 4)).toEqual({ overlays: 0, tracks: 0 });
  // An attached entry moves with its clip, so it is not one that stays behind.
  expect(insertSyncImpact({ overlays: [{ ...at(5, 1), attachment: { parentId: 'a', offsetSec: 5 } }, at(5, 1)] }, 4)).toEqual({ overlays: 1, tracks: 0 });
});

// The preview half of the parity fixture. server/services/videoTimeline/local.sourceEdit.test.js renders the same lanes.
describe('the preview plays the frames the export renders', () => {
  const record = (id) => ({ id, filename: `${id}.mp4`, fps: fixture.fps, ...fixture.takes[id] });
  it.each(fixture.cases)('$name', ({ edit, before, after, frames }) => {
    const { mode, playheadSec, clipId, inSec, outSec } = edit;
    const planned = planSourceEdit({
      mode, playheadSec, metaFor: record, segments: before.map((segment, i) => ({ ...segment, _key: `s${i}` })), source: { clip: record(clipId), inSec, outSec },
    });
    expect(JSON.parse(JSON.stringify(planned.segments.map(stripKey)))).toEqual(after.map((segment) => expect.objectContaining(segment)));
    const expected = frames.flatMap((run) => Array.from({ length: run.count }, (_, i) => [run.clipId, run.from + i * run.step]));
    expect(timelineDuration(planned.segments) * fixture.fps).toBeCloseTo(expected.length, 6);
    const shown = expected.map((_, i) => {
      const { segment, sourceSec } = pictureAt(planned.segments, (i + 0.01) / fixture.fps, record);
      return [segment.clipId, Math.round(sourceSec * fixture.fps)];
    });
    expect(shown).toEqual(expected);
  });
});
