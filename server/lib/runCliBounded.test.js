import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const children = [];
vi.mock('./childProcess.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: vi.fn(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    children.push(child);
    return child;
  }),
}));

const { runCliBounded } = await import('./runCliBounded.js');

afterEach(() => { vi.useRealTimers(); children.length = 0; });

describe('runCliBounded', () => {
  it('kills a child that never exits and resolves a timeout result', async () => {
    vi.useFakeTimers();
    const p = runCliBounded('gh', ['issue', 'list'], { timeoutMs: 5000 });
    children[0].stderr.emit('data', Buffer.from('partial'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toEqual({ code: -1, stdout: '', stderr: 'partial' });
    expect(children[0].kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children[0].kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  });

  it('cancels escalation when the child closes after SIGTERM', async () => {
    vi.useFakeTimers();
    const pending = runCliBounded('gh', [], { timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    children[0].emit('close', null, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({ code: -1, stdout: '', stderr: 'timed out' });
    expect(children[0].kill.mock.calls).toEqual([['SIGTERM']]);
  });

  it('rejects incomplete stdout and retains a bounded stderr tail', async () => {
    const pending = runCliBounded('gh', []);
    const child = children[0];
    child.stdout.emit('data', Buffer.alloc(8 * 1024 * 1024, 'a'));
    child.stdout.emit('data', Buffer.from('extra'));
    child.emit('close', 0);

    const result = await pending;
    expect(result.code).toBe(-1);
    expect(result.stdout).toHaveLength(8 * 1024 * 1024);
    expect(result.stderr).toBe('stdout exceeded the CLI output limit');

    const failed = runCliBounded('gh', []);
    children[1].stderr.emit('data', Buffer.alloc(64 * 1024, 'b'));
    children[1].stderr.emit('data', Buffer.from('latest diagnostic'));
    children[1].emit('close', 1);
    const failure = await failed;
    expect(failure.stderr).toHaveLength(64 * 1024);
    expect(failure.stderr.endsWith('latest diagnostic')).toBe(true);
  });

  it('decodes a multibyte character split across stdout chunks', async () => {
    const pending = runCliBounded('gh', []);
    const bytes = Buffer.from('café');
    children[0].stdout.emit('data', bytes.subarray(0, 4));
    children[0].stdout.emit('data', bytes.subarray(4));
    children[0].emit('close', 0);
    expect((await pending).stdout).toBe('café');
  });

  it('reports "timed out" when no stderr was produced', async () => {
    vi.useFakeTimers();
    const p = runCliBounded('gh', []);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await p).stderr).toBe('timed out');
  });

  it('resolves normally on close and on spawn error', async () => {
    const ok = runCliBounded('gh', []);
    children[0].stdout.emit('data', Buffer.from('out'));
    children[0].emit('close', 0);
    expect(await ok).toEqual({ code: 0, stdout: 'out', stderr: '' });
    const bad = runCliBounded('gh', []);
    children[1].emit('error', new Error('ENOENT'));
    expect(await bad).toMatchObject({ code: -1, stderr: 'ENOENT' });
  });
});
