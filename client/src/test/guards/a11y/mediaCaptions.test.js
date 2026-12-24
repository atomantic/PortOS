/**
 * Accessibility conventions: media caption tracks (WCAG 2.2 SC 1.2.2).
 * Rejects empty/sourceless `<track>` stubs across non-test client markup.
 */
import { describe, it, expect } from 'vitest';
import { trackedJsxFiles, maskedSourceOf, forEachOpeningTag, lineOf } from '../../a11yScanCore.js';
import { attributeValue, normalizedAttributeValue } from '../../a11yScanNames.js';

describe('a11y conventions: media captions', () => {
  const sourcelessTrackOffenders = (src, file) => {
    const offenders = [];
    for (const node of forEachOpeningTag(src, 'track')) {
      const rawSrc = attributeValue(node.tag, 'src');
      const normalized = normalizedAttributeValue(rawSrc);
      if (normalized === null || normalized === '' || normalized === 'undefined' || normalized === 'null') {
        offenders.push(`${file}:${lineOf(src, node.index)}`);
      }
    }
    return offenders;
  };

  it('requires every <track> element in client source to specify a non-empty src', () => {
    expect(sourcelessTrackOffenders('<video><track kind="captions" /></video>', 'probe')).toEqual(['probe:1']);
    expect(sourcelessTrackOffenders('<audio><track kind="captions" src="" /></audio>', 'probe')).toEqual(['probe:1']);
    expect(sourcelessTrackOffenders('<audio><track kind="captions" src={undefined} /></audio>', 'probe')).toEqual(['probe:1']);
    expect(sourcelessTrackOffenders('<video><track kind="captions" src={trackSrc} srcLang="en" /></video>', 'probe')).toEqual([]);
    expect(sourcelessTrackOffenders('<video><track kind="captions" src="/captions/clip.vtt" /></video>', 'probe')).toEqual([]);

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      offenders.push(...sourcelessTrackOffenders(maskedSourceOf(file), file));
    }
    expect(
      offenders,
      `Empty <track> stub without src — use CaptionedVideo/CaptionedAudio so <track> only renders with a valid WebVTT src:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
