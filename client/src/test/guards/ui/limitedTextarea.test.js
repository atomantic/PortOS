// @vitest-environment node
/**
 * Rule: Textareas preserve the complete input and show their limit with LimitedTextarea.
 * Checks explicitly written JSX attributes. It cannot resolve prop spreads or dynamic component tags.
 */

import { describe, expect, it } from 'vitest';
import { forEachOpeningTag, lineOf, rawSourceOf, trackedSourceFiles } from '../../a11yScanCore.js';
import { tagAttributes } from '../../a11yScanRules.js';

const TEXTAREAS = new Set(['textarea', 'AutoSizeTextarea', 'BlurCommitTextarea', 'LimitedTextarea']);

function cappedTextareas(source) {
  return [...forEachOpeningTag(source)].filter(({ name, tag }) =>
    TEXTAREAS.has(name) && tagAttributes(tag).names.has('maxLength'));
}

describe('textarea limits', () => {
  it('finds multiline attributes and leaves single-line inputs alone', () => {
    const source = `const fields = <>
      <textarea onChange={e => set(e.target.value)}
        maxLength={100} />
      <AutoSizeTextarea maxLength={limit} />
      <input maxLength={limit} />
      <textarea placeholder="write maxLength={100} here" />
    </>`;
    expect(cappedTextareas(source).map(({ name }) => name)).toEqual(['textarea', 'AutoSizeTextarea']);
  });

  it('uses LimitedTextarea for character limits', () => {
    const violations = [];
    for (const file of trackedSourceFiles()) {
      const source = rawSourceOf(file);
      if (!source.includes('maxLength')) continue;
      for (const { index } of cappedTextareas(source)) {
        violations.push(`${file}:${lineOf(source, index)}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
