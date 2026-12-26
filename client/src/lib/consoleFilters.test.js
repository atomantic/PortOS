// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FILTER_INSTALLED = Symbol.for('portos.consoleFiltersInstalled');
const CONTEXT_LOST_MSG = 'THREE.WebGLRenderer: Context Lost.';
const THREE_CLOCK_MSG = 'THREE.Clock: This module has been deprecated. Please use THREE.Timer instead.';

describe('consoleFilters', () => {
  let warnSpy;
  let logSpy;
  let debugSpy;
  let installConsoleFilters;
  let withExpectedContextLoss;

  beforeEach(async () => {
    warnSpy = vi.fn();
    logSpy = vi.fn();
    debugSpy = vi.fn();

    vi.stubGlobal('console', {
      warn: warnSpy,
      log: logSpy,
      debug: debugSpy,
    });

    vi.resetModules();
    ({ installConsoleFilters, withExpectedContextLoss } = await import('./consoleFilters.js'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps unexpected WebGL context lost warnings visible on warn, log, and debug', () => {
    console.warn(CONTEXT_LOST_MSG);
    console.log(CONTEXT_LOST_MSG);
    console.debug(CONTEXT_LOST_MSG);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(CONTEXT_LOST_MSG);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(CONTEXT_LOST_MSG);
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(CONTEXT_LOST_MSG);
  });

  it('suppresses WebGL context lost warnings only during intentional teardown via withExpectedContextLoss', () => {
    withExpectedContextLoss(() => {
      console.warn(CONTEXT_LOST_MSG);
      console.log(CONTEXT_LOST_MSG);
      console.debug(CONTEXT_LOST_MSG);
      console.warn('Other warning during teardown');
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('Other warning during teardown');
    expect(logSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();

    // After teardown completes, unexpected context-loss warnings pass through again.
    console.warn(CONTEXT_LOST_MSG);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenNthCalledWith(2, CONTEXT_LOST_MSG);
  });

  it('restores context-loss logging even when withExpectedContextLoss callback throws', () => {
    expect(() => withExpectedContextLoss(() => {
      console.warn(CONTEXT_LOST_MSG);
      throw new Error('teardown failed');
    })).toThrow('teardown failed');

    expect(warnSpy).not.toHaveBeenCalled();
    console.warn(CONTEXT_LOST_MSG);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(CONTEXT_LOST_MSG);
  });

  it('passes through THREE.Clock deprecation warning unchanged', () => {
    console.warn(THREE_CLOCK_MSG);
    console.log(THREE_CLOCK_MSG);
    console.debug(THREE_CLOCK_MSG);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(THREE_CLOCK_MSG);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(THREE_CLOCK_MSG);
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(THREE_CLOCK_MSG);
  });

  it('passes through unrelated messages, non-string values, and multi-argument calls unchanged', () => {
    const payload = { reason: 'gpu-reset' };

    console.warn('Something else happened');
    console.log(42);
    console.debug();
    console.warn(CONTEXT_LOST_MSG, payload);
    console.log('status', 'ok', 200);
    console.debug('trace', payload);

    expect(warnSpy).toHaveBeenNthCalledWith(1, 'Something else happened');
    expect(warnSpy).toHaveBeenNthCalledWith(2, CONTEXT_LOST_MSG, payload);
    expect(logSpy).toHaveBeenNthCalledWith(1, 42);
    expect(logSpy).toHaveBeenNthCalledWith(2, 'status', 'ok', 200);
    expect(debugSpy).toHaveBeenNthCalledWith(1);
    expect(debugSpy).toHaveBeenNthCalledWith(2, 'trace', payload);
  });

  it('is idempotent and does not wrap console methods twice', () => {
    expect(console[FILTER_INSTALLED]).toBe(true);

    const wrappedWarn = console.warn;
    const wrappedLog = console.log;
    const wrappedDebug = console.debug;

    installConsoleFilters();
    installConsoleFilters();

    expect(console.warn).toBe(wrappedWarn);
    expect(console.log).toBe(wrappedLog);
    expect(console.debug).toBe(wrappedDebug);

    console.warn('single invocation');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('single invocation');
  });
});
