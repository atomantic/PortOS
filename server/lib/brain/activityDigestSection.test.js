import { describe, expect, it } from 'vitest';
import { DIGEST_MARKERS, dailyLogHasGoogleText, dailyLogTextForModels, joinDigestParts } from './activityDigestSection.js';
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

describe('dailyLogHasGoogleText (#27283)', () => {
  const entry = (parts) => replaceMarkedSection('My note', joinDigestParts(parts), DIGEST_MARKERS);

  it('is true only for a digest that shows Google lines or predates the model region', () => {
    expect(dailyLogHasGoogleText('My note')).toBe(false);
    expect(dailyLogHasGoogleText(entry({ forModels: 'Meetings', google: null }))).toBe(false);
    expect(dailyLogHasGoogleText(entry({ forModels: null, google: 'Placeholder event' }))).toBe(true);
    expect(dailyLogHasGoogleText(replaceMarkedSection('My note', 'Old digest', DIGEST_MARKERS))).toBe(true);
  });

  it('keeps a quoted Google heading in the model region from counting as Google events', () => {
    const content = entry({
      forModels: 'Discussed the label _From Google Calendar and Gmail, kept out of AI features:_',
      google: null,
    });

    expect(dailyLogHasGoogleText(content)).toBe(false);
    expect(dailyLogTextForModels(content)).toContain('Discussed the label');
  });
});
