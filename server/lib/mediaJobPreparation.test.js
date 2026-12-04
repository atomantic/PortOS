import { describe, expect, it, vi } from 'vitest';
import { createCancelRegistry, createMediaJobPreparation } from './mediaJobPreparation.js';

const build = (stop) => {
  const preparations = createMediaJobPreparation();
  const activeRequests = new Map();
  return { preparations, activeRequests, ...createCancelRegistry({ name: 'videoGen/test', preparations, activeRequests, stop }) };
};

describe('createCancelRegistry', () => {
  it('refuses a cancel without a job id', () => {
    expect(() => build(vi.fn()).cancel()).toThrow('videoGen/test.cancel requires a jobId');
  });

  it('cancels a job that is still preparing by flag and a started one through stop()', async () => {
    const stop = vi.fn();
    const { preparations, activeRequests, cancel } = build(stop);
    let release;
    const run = preparations.run({ jobId: 'prep' }, () => new Promise((resolve) => { release = resolve; }));
    expect(cancel('prep')).toBe('pending');
    expect(stop).not.toHaveBeenCalled();
    release();
    await run;

    const entry = { aborted: false };
    activeRequests.set('live', entry);
    expect(cancel('live')).toBe(true);
    expect(stop).toHaveBeenCalledWith(entry, 'live');
    expect(cancel('unknown')).toBe(false);
  });

  it('reports false when the handle cannot be stopped', () => {
    const { activeRequests, cancel } = build(() => false);
    activeRequests.set('late', {});
    expect(cancel('late')).toBe(false);
  });

  it('cancelAll stops every preparing and active job and reports whether any existed', () => {
    const stop = vi.fn();
    const { preparations, activeRequests, cancelAll } = build(stop);
    expect(cancelAll()).toBe(false);
    activeRequests.set('a', {});
    activeRequests.set('b', {});
    preparations.run({ jobId: 'p' }, () => new Promise(() => {}));
    expect(cancelAll()).toBe(true);
    expect(stop).toHaveBeenCalledTimes(2);
  });
});
