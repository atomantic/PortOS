import { describe, it, expect } from 'vitest';

import { checkJobGate, hasGate, getRegisteredGates } from './jobGates.js';

describe('jobGates', () => {
  it('knows which jobs have a gate', () => {
    expect(hasGate('job-autobiography-prompt')).toBe(true);
    expect(hasGate('job-unknown')).toBe(false);
    expect(getRegisteredGates()).toContain('job-autobiography-prompt');
  });

  it('always runs a job without a gate', async () => {
    expect(await checkJobGate('job-no-gate')).toEqual({ shouldRun: true, reason: 'No gate configured' });
  });
});
