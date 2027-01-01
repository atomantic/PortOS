import { describe, expect, it } from 'vitest';
import { isModelStale, isGeometryMapCandidate, surfaceMapRegistrationStatus, mapCandidates, mapTypeOfRole, modelMedia, normalizeDimensions, normalizeMapInfo, normalizeView, staleMaps, viewImages } from './catalogSurfaceMaps.js';
import { sanitizeCharacter, sanitizeObject, sanitizePlace } from '../story/storyBibleSanitizers.js';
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
    const media = [view('old.png', 'front', { deleted: true }), view('front.png', 'front'), { ...map('m.png', 'depth', 'front.png'), library: { ...map('m.png', 'depth', 'front.png').library, view: { slot: 'side' } } },
      view('sheet.png', 'sheet')];
    expect(viewImages(media)).toEqual({ front: media[1], side: null, back: null, sheet: media[3] });
  });

  it('lists every candidate for a view, passing ones first, and flags maps of a replaced image as out of date', () => {
    const media = [view('front.png', 'front'), map('a.png', 'depth', 'front.png', false), map('b.png', 'depth', 'front.png', true),
      map('c.png', 'depth', 'front.png'), map('n.png', 'normals', 'front.png', true), map('old.png', 'depth', 'replaced.png', true)];
    expect(mapCandidates(media, 'front.png', 'depth').map((m) => m.mediaKey)).toEqual(['b.png', 'c.png', 'a.png']);
    expect(staleMaps(media).map((m) => m.mediaKey)).toEqual(['old.png']);
  });

  it('round-trips registration separately and ranks aligned maps before unchecked maps, excluding mismatches and rejected maps from geometry', () => {
    const checked = (key, status, sourceKey = 'front.png') => {
      const row = map(key, 'mask', 'front.png', true);
      row.library.map.registration = { status, sourceKey, method: 'normalized-frame-v1', reasons: ['Evidence'] };
      row.library = normalizeLibrary(row.library);
      return row;
    };
    const good = checked('aligned.png', 'aligned');
    const mismatch = checked('mismatch.png', 'mismatch');
    const uncertain = checked('uncertain.png', 'uncertain');
    const stale = checked('stale.png', 'aligned', 'replaced.png');
    expect(surfaceMapRegistrationStatus(good)).toBe('aligned');
    expect(surfaceMapRegistrationStatus(stale)).toBe('unchecked');
    expect(isGeometryMapCandidate(mismatch)).toBe(false);
    expect(isGeometryMapCandidate(uncertain)).toBe(true);
    expect(isGeometryMapCandidate({ ...good, library: { ...good.library, review: { status: 'rejected' } } })).toBe(false);
    expect(mapCandidates([mismatch, uncertain, good, stale], 'front.png', 'mask').map(m => m.mediaKey))
      .toEqual(['aligned.png', 'uncertain.png', 'stale.png', 'mismatch.png']);
  });

  it('keeps a measured size in meters on every 3D type, dropping bad numbers', () => {
    expect(normalizeDimensions({ heightM: 1.8, widthM: 0, depthM: '2' })).toEqual({ heightM: 1.8 });
    expect(normalizeDimensions({ heightM: -1 })).toBeUndefined();
    const dimensions = { heightM: 2, widthM: 1, depthM: 0.5 };
    expect(sanitizeCharacter({ name: 'Example', dimensions }).dimensions).toEqual(dimensions);
    expect(sanitizeObject({ name: 'Example', size: 'tall', dimensions }).dimensions).toEqual(dimensions);
    expect(sanitizePlace({ name: 'Example', dimensions }).dimensions).toEqual(dimensions);
    expect('dimensions' in sanitizeObject({ name: 'Example', dimensions: { heightM: 'x' } })).toBe(false);
  });

  it('lists models and flags one whose view images were replaced', () => {
    const media = [view('front.png', 'front'), { mediaKey: 'a.glb', kind: 'model', library: normalizeLibrary({ builtFrom: { front: 'front.png', top: 'x' } }) },
      { mediaKey: 'b.glb', kind: 'model', library: { builtFrom: { front: 'old.png' } } }, { mediaKey: 'c.glb', kind: 'model', library: {} }];
    const views = viewImages(media);
    expect(media[1].library.builtFrom).toEqual({ front: 'front.png' });
    expect(modelMedia(media).map((m) => [m.mediaKey, isModelStale(m, views)])).toEqual([['a.glb', false], ['b.glb', true], ['c.glb', false]]);
  });
});
