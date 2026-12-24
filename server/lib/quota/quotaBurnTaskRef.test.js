import { describe, expect, it } from 'vitest';
import {
  QUOTA_BURN_TASK_REF_KIND,
  applyQuotaBurnAvailability,
  normalizeQuotaBurnTaskRef,
  quotaBurnStepIsDispatchable,
} from './quotaBurnTaskRef.js';
import { STEP_UNAVAILABLE } from '../onDemandEligibility.js';
import { normalizeQuotaBurnConfig } from './quotaBurnConfig.js';

const builtin = (taskType, appId = null) => ({ kind: 'builtin', taskType, appId });

describe('normalizeQuotaBurnTaskRef', () => {
  it('never infers a kind from the fields that happen to be present', () => {
    // Guessing is the failure this model exists to remove: a payload that names
    // a task type but no kind is an unconverted legacy step, not a reference.
    expect(normalizeQuotaBurnTaskRef({ taskType: 'ux', appId: 'app-1' })).toBeNull();
    expect(normalizeQuotaBurnTaskRef({ kind: 'scheduled', taskType: 'ux' })).toBeNull();
    expect(normalizeQuotaBurnTaskRef({ kind: 'builtin' })).toBeNull();
    expect(normalizeQuotaBurnTaskRef({ kind: 'custom', jobId: '   ' })).toBeNull();
  });

  it('resolves a step saved under a renamed task type to its current name', () => {
    expect(normalizeQuotaBurnTaskRef({ kind: 'builtin', taskType: 'release-check', appId: 'app-1' }))
      .toEqual({ kind: QUOTA_BURN_TASK_REF_KIND.BUILTIN, taskType: 'do-release', appId: 'app-1' });
  });

  it('keeps a custom reference free of an app scope the job itself owns', () => {
    expect(normalizeQuotaBurnTaskRef({ kind: 'custom', jobId: 'job-7', appId: 'app-1' }))
      .toEqual({ kind: QUOTA_BURN_TASK_REF_KIND.CUSTOM, jobId: 'job-7' });
  });
});

describe('applyQuotaBurnAvailability', () => {
  it('stamps a whole config without mutating it or reaching disk', () => {
    const config = normalizeQuotaBurnConfig({
      families: { claude: { enabled: true, jobs: [{ id: 'gone', taskRef: builtin('does-not-exist'), label: 'Nightly sweep', runOnce: true }] } },
    });
    const stamped = applyQuotaBurnAvailability(config, { builtin: { ux: { enabled: true } } });
    expect(stamped.families.claude.jobs[0]).toMatchObject({
      id: 'gone', label: 'Nightly sweep', runOnce: true,
      unavailable: { code: STEP_UNAVAILABLE.UNKNOWN_TASK },
    });
    expect(config.families.claude.jobs[0].unavailable).toBeNull();
    expect(quotaBurnStepIsDispatchable(stamped.families.claude.jobs[0])).toBe(false);
  });
});

describe('quotaBurnStepIsDispatchable', () => {
  it('requires a reference, an unavailability-free verdict, and the user switch', () => {
    const ok = { enabled: true, taskRef: builtin('ux'), unavailable: null };
    expect(quotaBurnStepIsDispatchable(ok)).toBe(true);
    expect(quotaBurnStepIsDispatchable({ ...ok, enabled: false })).toBe(false);
    expect(quotaBurnStepIsDispatchable({ ...ok, unavailable: { code: 'disabled' } })).toBe(false);
    expect(quotaBurnStepIsDispatchable({ ...ok, taskRef: null })).toBe(false);
  });
});
