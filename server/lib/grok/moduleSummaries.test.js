import { describe, expect, it } from 'vitest';
import { summaryProblems, SUMMARY_MAX } from '../../../scripts/lib-catalog.js';

describe('Grok module summaries', () => {
  it(`opens every module with a summary paragraph of at most ${SUMMARY_MAX} characters`,
    () => expect(summaryProblems('server/lib/grok')).toEqual([]));
});
