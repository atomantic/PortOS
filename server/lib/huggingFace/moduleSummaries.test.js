import { expect, it } from 'vitest';
import { summaryProblems } from '../../../scripts/lib-catalog.js';

it('summarizes each Hugging Face catalog helper', () => {
  expect(summaryProblems('server/lib/huggingFace')).toEqual([]);
});
