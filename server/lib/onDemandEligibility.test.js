import { describe, expect, it } from 'vitest';
import { STEP_UNAVAILABLE, resolveStepAvailability } from './onDemandEligibility.js';

const builtin = (taskType, appId = null) => ({ kind: 'builtin', taskType, appId });

describe('resolveStepAvailability', () => {
  const catalog = {
    builtin: {
      ux: { enabled: true },
      security: { enabled: false },
      'stash-cleanup': { enabled: true, eligible: false },
      'pr-reviewer': { enabled: true, appIds: ['app-1'] },
      'model-comparison-refresh': { enabled: true },
    },
  };
  const step = (taskRef) => ({ id: 's1', enabled: true, taskRef, unavailable: null });

  it('clears a healthy reference', () => {
    expect(resolveStepAvailability(step(builtin('ux')), catalog)).toBeNull();
  });

  it('names why a step cannot run, one code per distinct cause', () => {
    const code = (ref) => resolveStepAvailability(step(ref), catalog)?.code;
    expect(code(builtin('does-not-exist'))).toBe(STEP_UNAVAILABLE.UNKNOWN_TASK);
    expect(code(builtin('security'))).toBe(STEP_UNAVAILABLE.DISABLED);
    expect(code(builtin('stash-cleanup'))).toBe(STEP_UNAVAILABLE.INCOMPATIBLE);
    expect(code(builtin('pr-reviewer'))).toBe(STEP_UNAVAILABLE.MISSING_APP);
    expect(code(builtin('pr-reviewer', 'app-9'))).toBe(STEP_UNAVAILABLE.WRONG_SCOPE);
    expect(code(builtin('model-comparison-refresh', 'app-1'))).toBe(STEP_UNAVAILABLE.WRONG_SCOPE);
  });

  it('withholds every catalog-dependent verdict when the catalog is missing', () => {
    // A caller reading the plan before the schedule store is up must not
    // declare every step dangling and wipe the page's plan.
    expect(resolveStepAvailability(step(builtin('ux')), {})).toBeNull();
    // Scope is the exception: it is a property of the reference itself, so a
    // hand-edited step that dropped its required app is broken with or without
    // a catalog and still says so.
    expect(resolveStepAvailability(step(builtin('pr-reviewer')), {})?.code)
      .toBe(STEP_UNAVAILABLE.MISSING_APP);
  });
});
