// @vitest-environment node
import { it, expect } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../../scripts/lib-catalog.js';

it(`client/src/lib/three modules open with a summary paragraph of at most ${SUMMARY_MAX} characters`, () => {
  expect(summaryProblems('client/src/lib/three')).toEqual([]);
});
