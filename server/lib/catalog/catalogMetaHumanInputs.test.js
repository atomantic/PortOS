import { describe, expect, it } from 'vitest';
import { catalogMetaHumanInputs } from './catalogMetaHumanInputs.js';

const registration = { status: 'mismatch', sourceKey: 'front.png', method: 'normalized-frame-v1', reasons: ['Shifted.'] };
const override = { status: 'mismatch', sourceKey: 'front.png', method: 'normalized-frame-v1', at: '2026-01-01T00:00:00.000Z' };
const front = { mediaKey: 'front.png', kind: 'reference', library: { view: { slot: 'front' } } };
const mask = (mediaKey, map = {}, library = {}) => ({ mediaKey, kind: 'reference', role: 'map:mask', library: {
  derivedFrom: { mediaKey: 'front.png', kind: 'reference' }, map: { type: 'mask', check: { ok: true, reasons: [] }, ...map }, ...library } });

describe('catalogMetaHumanInputs', () => {
  it('leaves out a mismatched map until the person chooses it, and never one they rejected', () => {
    const keys = (...rows) => catalogMetaHumanInputs([front, ...rows]).maps.map((m) => m.mediaKey);
    expect(keys(mask('plain.png'), mask('shifted.png', { registration }))).toEqual(['plain.png']);
    expect(keys(mask('shifted.png', { registration, override }))).toEqual(['shifted.png']);
    expect(keys(mask('shifted.png', { registration, override }, { review: { status: 'rejected' } }))).toEqual([]);
    // A choice about another verdict or source does not carry over.
    expect(keys(mask('shifted.png', { registration, override: { ...override, status: 'uncertain' } }))).toEqual([]);
    expect(catalogMetaHumanInputs([front, mask('shifted.png', { registration, override })])).toMatchObject({ uncertainMaps: 1, excludedMaps: 0 });
  });
});
