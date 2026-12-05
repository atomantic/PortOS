import { it, expect } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../scripts/lib-catalog.js';

it(`scripts/lib/testMemo modules open with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
  expect(summaryProblems('scripts/lib/testMemo')).toEqual([]);
});
