import { expect, it } from 'vitest';
import { summaryProblems } from '../../../scripts/lib-catalog.js';

it('documents shared harmony modules in the catalog', () => {
  expect(summaryProblems('server/lib/harmony')).toEqual([]);
});
