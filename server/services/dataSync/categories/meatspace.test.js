import { describe, expect, it } from 'vitest';
import { mergeRowUnionFile } from './meatspace.js';

describe('MeatSpace blood reference ranges', () => {
  it('unions remote analyte ranges, keeps local conflicts, and is idempotent', () => {
    const local = {
      tests: [{ id: 'local-test', date: '2026-01-01' }],
      referenceRanges: {
        zinc: { min: 60, max: 90, unit: 'mcg/dL', label: 'Local Zinc' },
        ferritin: { min: 20, max: 200, unit: 'ng/mL', label: 'Ferritin' },
      },
    };
    const remote = {
      tests: [{ id: 'remote-test', date: '2026-01-02' }],
      referenceRanges: {
        zinc: { min: 50, max: 100, unit: 'remote unit', label: 'Remote Zinc' },
        copper: { min: 70, max: 140, unit: 'mcg/dL', label: 'Copper' },
      },
    };

    const merged = mergeRowUnionFile(local, remote, { arrayKey: 'tests', mergeReferenceRanges: true });
    expect(merged.referenceRanges).toEqual({
      zinc: local.referenceRanges.zinc,
      ferritin: local.referenceRanges.ferritin,
      copper: remote.referenceRanges.copper,
    });
    expect(mergeRowUnionFile(merged, remote, { arrayKey: 'tests', mergeReferenceRanges: true })).toEqual(merged);
  });
});
