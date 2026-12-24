import { describe, expect, it } from 'vitest';
import { DIGEST_MARKERS, dailyLogTextForModels } from './activityDigestSection.js';
import { replaceMarkedSection } from '../markedSection.js';

// The parts a new digest writes are covered through the digest itself (services/activityDigest.narrative.test.js).
describe('dailyLogTextForModels', () => {
  it('leaves out a digest that does not say what a model may read', () => {
    const entry = `${replaceMarkedSection('Morning note', '**Meetings** — 1\n- Example appointment', DIGEST_MARKERS)}\n\nEvening note`;
    expect(dailyLogTextForModels(entry)).toBe('Morning note\n\nEvening note');
  });

  it('returns an entry without a digest as it is', () => {
    expect(dailyLogTextForModels('Morning note\n')).toBe('Morning note\n');
    expect(dailyLogTextForModels(undefined)).toBeUndefined();
  });
});
