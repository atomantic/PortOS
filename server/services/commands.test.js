import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('../lib/childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  spawn: spawnMock,
}));
vi.mock('./history.js', () => ({ logAction: vi.fn() }));

import { logAction } from './history.js';
import { executeCommand, stopCommand, STOP_GRACE_MS } from './commands.js';

// On Windows killProcessTree is already a forced tree kill, so
// terminateWithEscalation has nothing to escalate to and sends one signal.
const ESCALATES = process.platform !== 'win32';

// A child that only dies when the caller says so: `kill` records the signal
// and the test decides when `close` fires, which is exactly the shape of an
// npm wrapper or docker compose ignoring SIGTERM (#12021).
function createChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

describe('executeCommand stop and timeout lifecycle (#12021)', () => {
  let warn;
  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spawnMock.mockReset();
    logAction.mockReset();
  });
  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
  });

  it('keeps a stopped command active through the SIGTERM grace, escalates to SIGKILL, and retires it only on close', () => {
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const onComplete = vi.fn();
    const id = executeCommand('pwd', null, null, onComplete);

    expect(stopCommand(id)).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    // A second stop during the grace window is a no-op, not "not active".
    expect(stopCommand(id)).toBe(true);
    expect(child.kill).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(STOP_GRACE_MS - 1);
    expect(child.kill).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    if (ESCALATES) {
      expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignored SIGTERM'));
    } else {
      expect(child.kill).toHaveBeenCalledTimes(1);
    }
    expect(onComplete).not.toHaveBeenCalled();

    child.signalCode = 'SIGKILL';
    child.emit('close', null, 'SIGKILL');
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      success: false, exitCode: null, signal: 'SIGKILL', stopped: true, error: 'Stopped (SIGKILL)',
    }));
    expect(logAction).toHaveBeenCalledWith('command', null, 'pwd', expect.objectContaining({ signal: 'SIGKILL' }), false, 'Stopped (SIGKILL)');
    expect(stopCommand(id)).toBe(false);
  });

  it('cancels the escalation when the child honours SIGTERM inside the grace window', () => {
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const onComplete = vi.fn();
    const id = executeCommand('pwd', null, null, onComplete);

    stopCommand(id);
    child.signalCode = 'SIGTERM';
    child.emit('close', null, 'SIGTERM');
    vi.advanceTimersByTime(STOP_GRACE_MS * 2);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('bounds a run with timeoutMs through the same stop path and reports timedOut', () => {
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const onComplete = vi.fn();
    executeCommand('pwd', null, null, onComplete, { timeoutMs: 1000 });

    vi.advanceTimersByTime(999);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    vi.advanceTimersByTime(STOP_GRACE_MS);
    expect(child.kill).toHaveBeenLastCalledWith(ESCALATES ? 'SIGKILL' : 'SIGTERM');
    expect(child.kill).toHaveBeenCalledTimes(ESCALATES ? 2 : 1);

    child.emit('close', null, 'SIGKILL');
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      success: false, timedOut: true, stopped: true, error: 'Timed out after 1000ms',
    }));
  });

  it('runs unbounded by default and clears a pending timeout when the command exits on its own', () => {
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const onComplete = vi.fn();
    executeCommand('pwd', null, null, onComplete, { timeoutMs: 1000 });
    child.exitCode = 0;
    child.emit('close', 0, null);
    vi.advanceTimersByTime(5000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true, exitCode: 0 }));
    expect(onComplete.mock.calls[0][0]).not.toHaveProperty('error');

    const unbounded = createChild();
    spawnMock.mockReturnValue(unbounded);
    executeCommand('pwd', null, null, vi.fn());
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(unbounded.kill).not.toHaveBeenCalled();
  });
});

describe('executeCommand retained output and callbacks', () => {
  it('bounds the completion output, redacts a clipped value and still delivers later chunks', () => {
    logAction.mockReset();
    const child = createChild();
    spawnMock.mockReturnValue(child);
    const onData = vi.fn();
    const onComplete = vi.fn();
    executeCommand('pwd', null, onData, onComplete);
    child.stdout.emit('data', Buffer.from('a'.repeat(256 * 1024 - 50)));
    child.stdout.emit('data', Buffer.from('{"API_KEY":"'));
    child.stdout.emit('data', Buffer.from('fake-secret'.repeat(10)));
    child.stderr.emit('data', Buffer.from('last line'));
    child.emit('close', 0, null);

    expect(onData).toHaveBeenLastCalledWith('last line', 'stderr');
    const [{ output }] = onComplete.mock.calls[0];
    expect(output.length).toBeLessThanOrEqual(256 * 1024 + 20);
    expect(output).toContain('"API_KEY":"[REDACTED]"');
    expect(output).not.toContain('fake-secret');
    expect(output).toContain('[Output truncated]');
  });

  it.each(['close', 'error'])('contains callback throws on data and %s', (event) => {
    logAction.mockReset();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const child = createChild();
      spawnMock.mockReturnValue(child);
      const fail = () => { throw new Error('callback failed'); };
      const id = executeCommand('pwd', null, fail, fail);
      child.stdout.emit('data', Buffer.from('stdout'));
      child.stderr.emit('data', Buffer.from('stderr'));
      child.emit(event, event === 'close' ? 0 : new Error('spawn failed'));
      expect(log).toHaveBeenCalledTimes(3);
      expect(stopCommand(id)).toBe(false);
    } finally {
      log.mockRestore();
    }
  });
});

describe('executeCommand history is best-effort (#12978)', () => {
  it('logs a failed history write instead of leaving an unowned rejection', async () => {
    spawnMock.mockReset();
    logAction.mockReset();
    logAction.mockRejectedValue(new Error('ENOSPC: no space left'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const child = createChild();
      spawnMock.mockReturnValue(child);
      const onComplete = vi.fn();
      executeCommand('pwd', null, null, onComplete);
      child.emit('close', 0, null);
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('Failed to log command history')));
      expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      error.mockRestore();
    }
  });
});

describe('executeCommand ID generation', () => {
  it('generates a base-36 commandId combining timestamp and random suffix', () => {
    spawnMock.mockReset();
    logAction.mockReset();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
    try {
      const child = createChild();
      spawnMock.mockReturnValue(child);
      const id = executeCommand('pwd', null, null, vi.fn());
      const expected = (1_700_000_000_000).toString(36) + (0.123456789).toString(36).slice(2);
      expect(id).toBe(expected);
      expect(id).toMatch(/^[0-9a-z]+$/);
      child.emit('close', 0, null);
    } finally {
      randomSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('handles Math.random() returning 0 without breaking commandId format', () => {
    spawnMock.mockReset();
    logAction.mockReset();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const child = createChild();
      spawnMock.mockReturnValue(child);
      const id = executeCommand('pwd', null, null, vi.fn());
      expect(id).toBe((1_700_000_000_000).toString(36));
      child.emit('close', 0, null);
    } finally {
      randomSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });
});
