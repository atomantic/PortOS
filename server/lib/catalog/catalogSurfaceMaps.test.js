import { describe, expect, it } from 'vitest';
import { mapCandidates, mapTypeOfRole, normalizeMapInfo, normalizeView, staleMaps, viewImages } from './catalogSurfaceMaps.js';
import { normalizeLibrary } from './catalogMediaLibrary.js';

const view = (mediaKey, slot, extra = {}) => ({ mediaKey, kind: 'reference', library: { view: { slot } }, ...extra });
const map = (mediaKey, type, source, ok) => ({ mediaKey, kind: 'reference', role: `map:${type}`,
  library: { derivedFrom: { mediaKey: source, kind: 'reference' }, map: { type, source: { mode: 'codex' }, ...(ok === undefined ? {} : { check: { ok, reasons: [] } }) } } });

describe('catalog surface maps', () => {
  it('keeps only valid view slots and camera values', () => {
    expect(normalizeView({ slot: 'side', cameraHeightM: 1.6, fovDeg: 50 })).toEqual({ slot: 'side', cameraHeightM: 1.6, fovDeg: 50 });
    expect(normalizeView({ slot: 'side', cameraHeightM: -1, fovDeg: 200 })).toEqual({ slot: 'side' });
    expect(normalizeView({ slot: 'top' })).toBeUndefined();
    expect(normalizeLibrary({ view: { slot: 'front' }, map: { type: 'normals', source: { mode: 'codex', model: 'm' }, check: { ok: false, reasons: ['x', 3] } } }))
      .toMatchObject({ view: { slot: 'front' }, map: { type: 'normals', source: { mode: 'codex', model: 'm' }, check: { ok: false, reasons: ['x'] } } });
    expect(normalizeMapInfo({ type: 'albedo' })).toBeUndefined();
    expect(mapTypeOfRole('map:mask')).toBe('mask');
    expect(mapTypeOfRole('map:albedo')).toBeNull();
  });

  it('finds the view images, never a map or a deleted row', () => {
    const media = [view('old.png', 'front', { deleted: true }), view('front.png', 'front'), { ...map('m.png', 'depth', 'front.png'), library: { ...map('m.png', 'depth', 'front.png').library, view: { slot: 'side' } } }];
    expect(viewImages(media)).toEqual({ front: media[1], side: null, back: null });
  });

  it('lists every candidate for a view, passing ones first, and flags maps of a replaced image as out of date', () => {
    const media = [view('front.png', 'front'), map('a.png', 'depth', 'front.png', false), map('b.png', 'depth', 'front.png', true),
      map('c.png', 'depth', 'front.png'), map('n.png', 'normals', 'front.png', true), map('old.png', 'depth', 'replaced.png', true)];
    expect(mapCandidates(media, 'front.png', 'depth').map((m) => m.mediaKey)).toEqual(['b.png', 'a.png', 'c.png']);
    expect(staleMaps(media).map((m) => m.mediaKey)).toEqual(['old.png']);
  });
});
