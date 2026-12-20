// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { lastFailureStands, parseSceneFilter, sceneAttention, sceneMatchesFilter, sceneMediaKind, selectedFrameReadiness } from './musicVideoSceneAttention.js';

import { isLayeredComposition, sceneRenderReady } from './musicVideoLayers.js';

const ready = { sceneId: 's', order: 0, referenceImageId: 'f.png', videoHistoryId: 'v1', startSec: 0, endSec: 4, takes: [] };

describe('sceneAttention', () => {
  it('is empty for a shot with its frame and clip', () => {
    expect(sceneAttention(ready)).toEqual([]);
  });

  it('flags missing frame and clip, but not a clip in a footage-optional mode', () => {
    expect(sceneAttention({ sceneId: 's' })).toEqual(['missing-frame', 'missing-clip']);
    expect(sceneAttention({ sceneId: 's', referenceImageId: 'f.png' }, { footageOptional: true })).toEqual([]);
  });

  it('flags a still or card with no span only in a layered composition', () => {
    const still = { ...ready, visualLayer: 'still', startSec: null, endSec: null };
    expect(sceneAttention(still, { layered: true })).toEqual(['no-span']);
    expect(sceneAttention(still, { layered: false })).toEqual([]);
    expect(sceneAttention({ sceneId: 's', visualLayer: 'card', startSec: 1, endSec: 3 }, { layered: true })).toEqual([]);
  });

  it('never asks a code shot for a frame or clip (#10297)', () => {
    expect(sceneAttention({ sceneId: 's', visualLayer: 'code', startSec: 1, endSec: 3 }, { layered: true })).toEqual([]);
    expect(sceneAttention({ sceneId: 's', visualLayer: 'code' }, { layered: true })).toEqual(['no-span']);
  });

  it('reads a mirrored Blender shot as code without missing media, while retaining timing checks (#15785)', () => {
    const shot = { sceneId: 'film-shot', visualLayer: 'code', startSec: 0, endSec: 4, beatAligned: true };
    const ctx = { layered: isLayeredComposition({ composition: { mode: 'blender' } }), footageOptional: true };
    const codes = sceneAttention(shot, ctx);
    expect(codes).toEqual([]);
    expect(sceneMatchesFilter(codes, 'missing')).toBe(false);
    expect(sceneMediaKind(shot, ctx)).toBe('code');
    expect(sceneRenderReady(shot, ctx)).toBe(true);
    expect(sceneAttention({ ...shot, endSec: null }, ctx)).toEqual(['no-span']);
  });

  it('flags a non-looping beat-aligned shot longer than its measured clip', () => {
    const shot = { ...ready, loop: false, beatAligned: true, endSec: 10 };
    expect(sceneAttention(shot, { clipSec: 5 })).toEqual(['under-covered']);
    expect(sceneAttention(shot, { clipSec: 9.9 })).toEqual([]);
    expect(sceneAttention(shot)).toEqual([]);
    expect(sceneAttention({ ...shot, loop: true }, { clipSec: 5 })).toEqual([]);
    expect(sceneAttention({ ...shot, holdLastFrame: true }, { clipSec: 5 })).toEqual([]);
    expect(sceneAttention({ ...shot, reverse: true, holdLastFrame: true }, { clipSec: 5 })).toEqual([]);
  });

  it('flags a blocked performance, pending candidates, failures and an unverified plate', () => {
    const performance = { ...ready, shotMode: 'performance' };
    expect(sceneAttention(performance, { lipSyncBackend: 'grok' })).toContain('perf-blocked');
    expect(sceneAttention({ ...ready, takes: [{ takeId: 't1', kind: 'image', assetId: 'g.png', status: 'candidate' }] })).toEqual(['candidates-pending']);
    expect(sceneAttention(ready, { failed: { video: { s: true } } })).toEqual(['last-failure']);
    const withIntent = { ...ready, direction: { actionContract: { purpose: 'Singer turns toward the door' } },
      takes: [{ takeId: 't1', kind: 'image', assetId: 'f.png', status: 'selected' }] };
    expect(sceneAttention(withIntent)).toContain('plate-unverified');
  });

  it('flags a saved render failure until its lane is rendering again', () => {
    const failed = { ...ready, lastFailure: { lane: 'video', error: 'boom' } };
    expect(sceneAttention(failed, { failed: {} })).toEqual(['last-failure']);
    expect(sceneAttention(failed, { inFlight: { video: { s: true } } })).toEqual([]);
    expect(sceneAttention(failed, { inFlight: { frame: { s: true } } })).toEqual(['last-failure']);
    const frameFailed = { ...ready, lastFailure: { lane: 'image', error: 'boom' } };
    expect(sceneAttention(frameFailed)).toEqual(['last-failure']);
    expect(sceneAttention(frameFailed, { inFlight: { frame: { s: true } } })).toEqual([]);
  });

  // Uniquely catches a frame failure being cleared (or kept) by the other frame slot's render (#24704).
  it('clears a frame failure only while its own slot renders', () => {
    const endFailed = { ...ready, lastFailure: { lane: 'image', slot: 'end', error: 'boom' } };
    const startFailed = { ...ready, lastFailure: { lane: 'image', error: 'boom' } };
    const flight = (key) => ({ inFlight: { [key]: { s: true } } });
    expect(sceneAttention(endFailed, flight('frame'))).toEqual(['last-failure']);
    expect(sceneAttention(endFailed, flight('endFrame'))).toEqual([]);
    expect(sceneAttention(startFailed, flight('endFrame'))).toEqual(['last-failure']);
    expect(sceneAttention(startFailed, flight('frame'))).toEqual([]);
    expect(lastFailureStands({ lane: 'image', slot: 'end' }, { frame: true })).toBe(true);
    expect(lastFailureStands({ lane: 'image', slot: 'end' }, { endFrame: true })).toBe(false);
  });

  // Uniquely catches a still or image-effect shot waiting on clip takes it no longer uses.
  it('only reviews the takes a still shot uses', () => {
    const still = { ...ready, videoHistoryId: null, visualLayer: 'still', imageEffect: 'flash-develop',
      takes: [{ takeId: 'v2', kind: 'video', assetId: 'old', status: 'candidate' }, { takeId: 'e1', kind: 'endImage', assetId: 'e.png', status: 'candidate' }] };
    expect(sceneAttention(still, { layered: true })).toEqual([]);
    expect(sceneAttention({ ...still, imageEffect: 'end-fade' }, { layered: true })).toEqual(['candidates-pending']);
    expect(sceneAttention({ ...still, imageEffect: 'end-fade', endFrameOff: true }, { layered: true })).toEqual([]);
    expect(sceneAttention({ ...still, takes: [...still.takes, { takeId: 'i2', kind: 'image', assetId: 'g.png', status: 'candidate' }] }, { layered: true }))
      .toEqual(['candidates-pending']);
  });

  it('counts a source-take return as having the source frame and clip', () => {
    const source = { sceneId: 'src', startSec: 0, endSec: 6, referenceImageId: 'frame.png', videoHistoryId: 'vh-a' };
    const back = { sceneId: 'back', startSec: 8, endSec: 8.8, sourceTake: { sceneId: 'src', offsetSec: 4 } };
    const scenes = [source, back];
    expect(sceneAttention(back, { scenes })).toEqual([]);
    expect(sceneMediaKind(back, { scenes })).toBe('clip');
    source.takes = [{ kind: 'image', assetId: 'frame.png', dependencyState: { status: 'stale', reasons: ['Camera changed'] } }];
    expect(sceneAttention(back, { scenes })).toEqual(['frame-stale']);
    source.takes = [];
    source.videoHistoryId = null;
    expect(sceneAttention(back, { scenes })).toEqual(['missing-clip']);
    expect(sceneMediaKind(back, { scenes })).toBe('image');
  });

  it('ignores a stale end frame while its visual effect is unused or disabled', () => {
    const end = { ...ready, visualLayer: 'still', endImageId: 'end.png', imageEffect: 'end-fade',
      takes: [{ kind: 'endImage', assetId: 'end.png', dependencyState: { status: 'stale', reasons: ['End prompt changed'] } }] };
    expect(sceneAttention(end, { layered: true })).toContain('frame-stale');
    expect(sceneAttention({ ...end, endFrameOff: true }, { layered: true })).not.toContain('frame-stale');
    expect(sceneAttention({ ...end, imageEffect: 'hold' }, { layered: true })).not.toContain('frame-stale');
    expect(sceneAttention({ ...end, visualLayer: 'card' }, { layered: true })).not.toContain('frame-stale');
  });

  it('flags bad assets actually played by a source-take return', () => {
    const source = { ...ready, sceneId: 'src' };
    const back = { sceneId: 'back', startSec: 8, endSec: 9, sourceTake: { sceneId: 'src', offsetSec: 2 } };
    expect(sceneAttention(back, { scenes: [source, back], assetMarks: { 'video:v1': 'bad' } })).toContain('bad-take');
    expect(sceneAttention(back, { scenes: [{ ...source, selectedTakeMarkedBad: true }, back] })).not.toContain('bad-take');
    expect(sceneAttention({ ...back, referenceImageId: 'unused.png' }, { scenes: [source, back], assetMarks: { 'image:unused.png': 'bad' } })).not.toContain('bad-take');
  });

  it('flags a shot whose selected take is marked bad', () => {
    expect(sceneAttention({ ...ready, selectedTakeMarkedBad: true })).not.toContain('bad-take');
    expect(sceneAttention(ready, { assetMarks: { 'image:f.png': 'bad' } })).toContain('bad-take');
    expect(sceneAttention(ready, { assetMarks: { 'video:v1': 'bad' } })).toContain('bad-take');
    expect(sceneAttention(ready, { assetMarks: { 'image:other.png': 'bad' } })).not.toContain('bad-take');
  });
  it('does not mark a still bad because a saved clip came from a different frame', () => {
    const shot = { ...ready, visualLayer: 'still', selectedTakeMarkedBad: true,
      takes: [{ kind: 'video', assetId: 'v1', sourceImageId: 'old.png' }] };
    expect(selectedFrameReadiness(shot).text).toBe('frame ready');
    expect(sceneAttention(shot, { layered: true, assetMarks: { 'image:old.png': 'bad' } })).toEqual([]);
    expect(sceneRenderReady(shot, { layered: true })).toBe(true);
    expect(sceneAttention({ ...shot, visualLayer: 'footage' }, { layered: true })).toEqual(['clip-frame-mismatch']);
  });

  it('names the actual bad frame and ignores a marked end frame while its slot is disabled', () => {
    const shot = { ...ready, endImageId: 'end.png', endFrameOff: true, selectedTakeMarkedBad: true };
    const assetMarks = { 'image:end.png': 'bad' };
    expect(selectedFrameReadiness(shot, { assetMarks }).text).toBe('frame ready');
    expect(sceneAttention(shot, { assetMarks })).toEqual([]);
    expect(sceneRenderReady(shot, { assetMarks })).toBe(true);
    const enabled = { ...shot, endFrameOff: false };
    expect(selectedFrameReadiness(enabled, { assetMarks }).text).toBe('end frame marked bad');
    expect(sceneAttention(enabled, { assetMarks })).toEqual(['bad-take']);
    expect(sceneRenderReady(enabled, { assetMarks })).toBe(false);
    expect(selectedFrameReadiness(ready, { assetMarks: { 'video:v1': 'bad' } }).text).toBe('frame ready');
  });

});

describe('scene filters', () => {
  it('parses unknown values as all and splits missing from other attention', () => {
    expect(parseSceneFilter('nope')).toBe('all');
    expect(parseSceneFilter('missing')).toBe('missing');
    expect(parseSceneFilter('stale-frame')).toBe('stale-frame');
    const stale = { ...ready, takes: [{ kind: 'image', assetId: 'f.png', dependencyState: { status: 'stale', reasons: ['Frame prompt changed'] } }] };
    expect(sceneAttention(stale)).toEqual(['frame-stale']);
    expect(sceneMatchesFilter(['frame-stale'], 'stale-frame')).toBe(true);
    expect(sceneMatchesFilter(['frame-stale'], 'missing')).toBe(false);
    expect(sceneMatchesFilter(['frame-stale'], 'attention')).toBe(true);
    expect(selectedFrameReadiness(stale)).toEqual({ text: 'frame out of date', reasons: ['Frame prompt changed'] });
    expect(selectedFrameReadiness({ ...ready, takes: [{ kind: 'image', assetId: 'f.png', dependencyState: { status: 'current', reasons: [] } }, { kind: 'endImage', assetId: 'e.png', dependencyState: { status: 'stale', reasons: ['Camera changed'] } }], endImageId: 'e.png' }).text).toBe('end frame out of date');
    expect(selectedFrameReadiness({ ...ready, takes: [{ kind: 'image', assetId: 'f.png', dependencyState: { status: 'unknown', reasons: ['Frame evidence was not recorded; review again'] } }] }).text).toBe('frame not checked');
    expect(selectedFrameReadiness(ready).text).toBe('frame ready');
    expect(sceneAttention(ready)).toEqual([]);
    expect(sceneMatchesFilter(['last-failure'], 'attention')).toBe(true);
    expect(sceneMatchesFilter(['last-failure'], 'missing')).toBe(false);
    expect(sceneMatchesFilter(['missing-clip'], 'missing')).toBe(true);
    expect(sceneMatchesFilter(['bad-take'], 'bad-take')).toBe(true);
    expect(sceneMatchesFilter(['bad-take'], 'attention')).toBe(true);
    expect(sceneMatchesFilter(['bad-take'], 'missing')).toBe(false);
    expect(selectedFrameReadiness({ ...ready, selectedTakeMarkedBad: true }).text).toBe('frame ready');
    expect(selectedFrameReadiness(ready, { assetMarks: { 'image:f.png': 'bad' } })).toEqual({ text: 'start frame marked bad', reasons: ['Selected start frame marked bad'] });
    expect(sceneMatchesFilter([], 'attention')).toBe(false);
    expect(sceneMatchesFilter([], 'all')).toBe(true);
  });
});
