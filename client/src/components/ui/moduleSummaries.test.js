// @vitest-environment node
import { expect, it } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../../scripts/lib-catalog.js';

it(`opens every module with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
  expect(summaryProblems('client/src/components/ui')).toEqual([]);
});
