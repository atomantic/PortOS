import { describe, expect, it } from 'vitest';
import { classifyPrFailure } from './prFailure.js';

describe('classifyPrFailure', () => {
  it('returns null for a nullish or non-object input', () => {
    expect(classifyPrFailure(null)).toBeNull();
    expect(classifyPrFailure(undefined)).toBeNull();
    expect(classifyPrFailure('MERGED')).toBeNull();
  });

  it('never treats a merged PR as a failure', () => {
    expect(classifyPrFailure({ state: 'MERGED', mergeStateStatus: 'DIRTY' })).toBeNull();
    expect(classifyPrFailure({ state: 'merged', statusCheckRollup: [{ conclusion: 'FAILURE' }] })).toBeNull();
  });

  it('reads a DIRTY merge state as a merge conflict, ahead of a failed check', () => {
    expect(classifyPrFailure({ state: 'CLOSED', mergeStateStatus: 'DIRTY' })).toBe('merge-conflict');
    expect(classifyPrFailure({
      state: 'OPEN', mergeStateStatus: 'DIRTY', statusCheckRollup: [{ conclusion: 'FAILURE' }],
    })).toBe('merge-conflict');
  });

  it('reads a failing CheckRun or StatusContext verdict as validation-failed', () => {
    expect(classifyPrFailure({ state: 'CLOSED', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }] }))
      .toBe('validation-failed');
    expect(classifyPrFailure({ state: 'CLOSED', statusCheckRollup: [{ state: 'ERROR' }] })).toBe('validation-failed');
    expect(classifyPrFailure({ state: 'CLOSED', statusCheckRollup: [{ conclusion: 'TIMED_OUT' }] })).toBe('validation-failed');
  });

  it('returns null when checks passed or are ambiguous', () => {
    expect(classifyPrFailure({ state: 'CLOSED', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }))
      .toBeNull();
    expect(classifyPrFailure({ state: 'CLOSED', statusCheckRollup: [{ conclusion: 'CANCELLED' }, { conclusion: 'SKIPPED' }] }))
      .toBeNull();
  });
});
