import { describe, it, expect } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../scripts/lib-catalog.js';

// The catalog lists only modules directly inside a catalog directory, so the
// shared print subdirectory of server/lib is its own catalog directory.
describe('server/lib/print module summaries', () => {
  it(`opens every module with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
    expect(summaryProblems('server/lib/print')).toEqual([]);
  });
});
