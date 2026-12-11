import { afterEach, describe, expect, it, vi } from 'vitest';
import { logEidoverseStartupDeferred, resetEidoverseStartupSetupLog } from './eidoverseStartupLog.js';

describe('logEidoverseStartupDeferred', () => {
  afterEach(() => {
    resetEidoverseStartupSetupLog();
    vi.restoreAllMocks();
  });

  it('logs each setup transition once on stdout with no stack', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const grant = Object.assign(new Error('Grant required'), { code: 'EIDOVERSE_WORLD_GRANT_REQUIRED' });
    const enrollment = Object.assign(new Error('Enroll the resident'), { code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED' });
    const projection = Object.assign(new Error('Projection grant required'), { code: 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED' });

    logEidoverseStartupDeferred(grant);
    logEidoverseStartupDeferred(grant);
    logEidoverseStartupDeferred(enrollment);
    logEidoverseStartupDeferred(projection);
    logEidoverseStartupDeferred(grant);

    expect(log.mock.calls).toEqual([
      ['⏭️ Eidoverse presence waits for access to be granted'],
      ['⏭️ Eidoverse presence waits for enrollment'],
      ['⏭️ Eidoverse presence waits for projection access to be granted'],
      ['⏭️ Eidoverse presence waits for access to be granted'],
    ]);
    expect(err).not.toHaveBeenCalled();
  });

  it('keeps unexpected failures on stderr with their stack', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('boom');
    logEidoverseStartupDeferred(failure);
    expect(err).toHaveBeenCalledExactlyOnceWith('⚠️ Eidoverse startup deferred: boom', failure.stack);
    expect(log).not.toHaveBeenCalled();
  });
});
