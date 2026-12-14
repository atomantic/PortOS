import { expect, it } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../../scripts/lib-catalog.js';

it(`transcript usage modules open with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
  expect(summaryProblems('server/lib/provider/transcriptUsage')).toEqual([]);
});
