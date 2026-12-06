import { it, expect } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../../scripts/lib-catalog.js';

it(`server/lib/musicVideo/routeValidation modules open with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
  expect(summaryProblems('server/lib/musicVideo/routeValidation')).toEqual([]);
});
