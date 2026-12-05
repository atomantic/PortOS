import { afterEach, describe, expect, it, vi } from 'vitest';
import { logEidoverseStartupDeferred } from './eidoverseStartupLog.js';

describe('logEidoverseStartupDeferred', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logs the enrollment setup step on stdout with no stack', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = Object.assign(new Error('Enroll the resident'), { code: 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED' });
    logEidoverseStartupDeferred(error, { withStack: true });
    expect(log).toHaveBeenCalledWith('⏭️ Eidoverse presence waits for enrollment');
    expect(err).not.toHaveBeenCalled();
  });

  it('keeps any other failure on stderr, with the stack when asked', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    logEidoverseStartupDeferred(new Error('boom'));
    expect(err).toHaveBeenCalledWith('⚠️ Eidoverse startup deferred: boom');
    logEidoverseStartupDeferred(new Error('boom'), { withStack: true });
    expect(err.mock.calls[1][0]).toBe('⚠️ Eidoverse startup deferred: boom');
    expect(err.mock.calls[1][1]).toContain('Error: boom');
    expect(log).not.toHaveBeenCalled();
  });
});
