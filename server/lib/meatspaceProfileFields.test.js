import { describe, expect, it } from 'vitest';
import { DEFAULT_MEATSPACE_CONFIG, mergeMeatspaceConfig } from './meatspaceProfileFields.js';

// Invented profile values.
const EARLY = '2026-01-01T00:00:00.000Z';
const LATE = '2026-02-01T00:00:00.000Z';
const doc = ({ lifestyle, ...rest } = {}) => ({
  ...DEFAULT_MEATSPACE_CONFIG,
  ...rest,
  lifestyle: { ...DEFAULT_MEATSPACE_CONFIG.lifestyle, ...lifestyle },
});

const SAMPLES = {
  'never answered': doc({ updatedAt: LATE }),
  'legacy answers': doc({ lifestyle: { bmi: 24, smokingStatus: 'former' }, sex: 'female', sexSource: 'questionnaire', updatedAt: EARLY }),
  'stamped default': doc({ updatedAt: LATE, fieldUpdatedAt: { 'lifestyle.smokingStatus': LATE, sex: LATE } }),
  'equal stamp, other value': doc({ lifestyle: { smokingStatus: 'current' }, updatedAt: LATE, fieldUpdatedAt: { 'lifestyle.smokingStatus': LATE } }),
  'legacy genome sex': doc({ sex: 'male', sexSource: 'genome', updatedAt: LATE }),
  'removed field': { lifestyle: {}, fieldUpdatedAt: { 'lifestyle.bmi': LATE }, updatedAt: LATE },
  'invalid and extra values': { lifestyle: { bmi: 'unknown', alcoholDrinksPerDay: 1 }, fieldUpdatedAt: { 'lifestyle.bmi': 'soon' } },
};
const pairs = Object.keys(SAMPLES).flatMap((a) => Object.keys(SAMPLES).map((b) => [a, b]));

describe('mergeMeatspaceConfig', () => {
  it.each(pairs)('gives both machines the same document for %s + %s, and repeating it changes nothing', (a, b) => {
    const merged = mergeMeatspaceConfig(SAMPLES[a], SAMPLES[b]);
    expect(mergeMeatspaceConfig(SAMPLES[b], SAMPLES[a])).toEqual(merged);
    for (const side of [merged, SAMPLES[a], SAMPLES[b]]) {
      expect(mergeMeatspaceConfig(merged, side)).toEqual(merged);
    }
  });

  it('reaches one result whatever order three machines sync in', () => {
    const names = Object.keys(SAMPLES);
    for (const a of names) for (const b of names) for (const c of names) {
      expect(mergeMeatspaceConfig(mergeMeatspaceConfig(SAMPLES[a], SAMPLES[b]), SAMPLES[c]))
        .toEqual(mergeMeatspaceConfig(SAMPLES[a], mergeMeatspaceConfig(SAMPLES[b], SAMPLES[c])));
    }
  });

  const merge = (a, b) => mergeMeatspaceConfig(SAMPLES[a], SAMPLES[b]);

  it('ranks answers over defaults, deliberate defaults over older answers and stated sex over a legacy detection', () => {
    expect(merge('legacy answers', 'never answered')).toMatchObject({ sex: 'female', lifestyle: { bmi: 24, smokingStatus: 'former' } });
    expect(merge('legacy answers', 'stamped default')).toMatchObject({ sex: null, lifestyle: { bmi: 24, smokingStatus: 'never' } });
    expect(merge('legacy answers', 'legacy genome sex')).toMatchObject({ sex: 'female' });
    expect(merge('legacy answers', 'removed field').lifestyle).not.toHaveProperty('bmi');
  });

  it('never replaces a valid or unanswered value with an invalid one', () => {
    expect(merge('legacy answers', 'invalid and extra values').lifestyle).toMatchObject({ bmi: 24, alcoholDrinksPerDay: 1 });
    expect(merge('never answered', 'invalid and extra values').lifestyle.bmi).toBeNull();
  });
});
