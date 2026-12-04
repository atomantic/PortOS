import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ensureLockedVenv } from './lockedPythonEnv.js';

const base = { uv: '/example/uv', dir: '/example/venv', python: 'cpython-3.12-macos-aarch64-none', lockFile: '/example/requirements.lock.txt', cwd: '/example' };

describe('ensureLockedVenv', () => {
  it('creates a managed venv, then syncs it to the hash-pinned lock with binary wheels only', async () => {
    const run = vi.fn(async () => {});
    const report = vi.fn();
    const signal = new AbortController().signal;
    const python = await ensureLockedVenv({ ...base, venvFlags: ['--allow-existing'], signal, report, run, messages: { sync: 'Sync failed.' } });

    const interpreter = join('/example/venv', 'bin', 'python3');
    expect(python).toBe(interpreter);
    expect(run.mock.calls.map(([command, args]) => [command, ...args].join(' '))).toEqual([
      '/example/uv --no-config venv --python cpython-3.12-macos-aarch64-none --managed-python --allow-existing /example/venv',
      `/example/uv --no-config pip sync --python ${interpreter} --require-hashes --only-binary :all: --default-index https://pypi.org/simple /example/requirements.lock.txt`,
    ]);
    expect(run.mock.calls[0][2]).toMatchObject({ signal, cwd: '/example', message: 'Could not prepare the isolated Python environment.' });
    expect(run.mock.calls[1][2]).toMatchObject({ message: 'Sync failed.' });
    expect(report.mock.calls).toEqual([['Preparing isolated Python…'], ['Installing verified Python wheels…']]);
  });

  it('syncs the named interpreter and stops when the venv step fails', async () => {
    const run = vi.fn(async (_command, args) => { if (args.includes('venv')) throw new Error('venv failed'); });
    await expect(ensureLockedVenv({ ...base, interpreter: '/example/venv/bin/python', signal: new AbortController().signal, run }))
      .rejects.toThrow('venv failed');
    expect(run).toHaveBeenCalledOnce();

    run.mockResolvedValue();
    await ensureLockedVenv({ ...base, interpreter: '/example/venv/bin/python', signal: new AbortController().signal, run });
    expect(run.mock.calls.at(-1)[1]).toEqual(expect.arrayContaining(['--python', '/example/venv/bin/python']));
  });
});
