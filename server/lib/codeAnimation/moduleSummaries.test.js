import { describe, expect, it } from 'vitest';
import { SUMMARY_MAX, summaryProblems } from '../../../scripts/lib-catalog.js';

describe('server/lib/codeAnimation module summaries', () => {
  it(`opens every module with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
    expect(summaryProblems('server/lib/codeAnimation')).toEqual([]);
  });
});
