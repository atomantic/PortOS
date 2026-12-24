import { describe, it, expect } from 'vitest';
import { getTaskInputHook, getTaskOutputHook, isProgrammaticIoTaskType, resolveTaskHookType } from './taskTypeHooks.js';

describe('taskTypeHooks registry', () => {
  it('resolves both hooks for private-security-assessment to callables', async () => {
    expect(typeof await getTaskInputHook('private-security-assessment')).toBe('function');
    expect(typeof await getTaskOutputHook('private-security-assessment')).toBe('function');
  });

  it('keeps pr-reviewer input owned by its screened preflight while sharing only the action hook', async () => {
    expect(await getTaskInputHook('pr-reviewer')).toBeNull();
    expect(typeof await getTaskOutputHook('pr-reviewer')).toBe('function');
  });

  it('resolves an input hook but no output hook for error-log-triage', async () => {
    // Input-only registration: the deterministic triage is the whole hook. The
    // run spawns no agent, so there is no output payload.
    expect(typeof await getTaskInputHook('error-log-triage')).toBe('function');
    expect(await getTaskOutputHook('error-log-triage')).toBeNull();
  });

  it('returns null for a task type with no registered hooks', async () => {
    expect(await getTaskInputHook('security')).toBeNull();
    expect(await getTaskOutputHook('security')).toBeNull();
    expect(await getTaskInputHook('does-not-exist')).toBeNull();
    expect(await getTaskOutputHook('does-not-exist')).toBeNull();
  });

});

describe('isProgrammaticIoTaskType (#2700)', () => {
  it('recognizes a registered programmatic-I/O task type', () => {
    expect(isProgrammaticIoTaskType('error-log-triage')).toBe(true);
    expect(isProgrammaticIoTaskType('pr-reviewer')).toBe(true);
  });

  it('rejects unregistered types, non-strings, and inherited Object keys', () => {
    expect(isProgrammaticIoTaskType('ui')).toBe(false);
    expect(isProgrammaticIoTaskType('')).toBe(false);
    expect(isProgrammaticIoTaskType(undefined)).toBe(false);
    expect(isProgrammaticIoTaskType(null)).toBe(false);
    // A truthiness check on the registry object would let these through.
    expect(isProgrammaticIoTaskType('constructor')).toBe(false);
    expect(isProgrammaticIoTaskType('toString')).toBe(false);
  });
});

describe('resolveTaskHookType', () => {
  it('prefers the live scheduled type and supports archived task projections', () => {
    expect(resolveTaskHookType({ taskType: 'internal', metadata: { analysisType: 'error-log-triage', taskAnalysisType: 'pr-reviewer' } }))
      .toBe('error-log-triage');
    expect(resolveTaskHookType({ taskType: 'internal', metadata: { taskAnalysisType: 'error-log-triage' } }))
      .toBe('error-log-triage');
    expect(resolveTaskHookType({ taskType: 'error-log-triage', metadata: {} })).toBe('error-log-triage');
  });
});
