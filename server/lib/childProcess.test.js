import { describe, it, expect, vi, beforeEach } from 'vitest';

// Spy on the real child_process surface so each wrapper can be checked for the
// exact positional shape it forwards — the overload juggling is the part most
// likely to break a caller, not the flag itself. End-to-end promisify fidelity
// needs the unmocked module and lives in childProcess.promisify.test.js.
const calls = [];
vi.mock('node:child_process', () => {
  const record = (name) => (...args) => {
    calls.push({ name, args });
    return { name, args };
  };
  return {
    ChildProcess: class ChildProcess {},
    exec: record('exec'),
    execFile: record('execFile'),
    execFileSync: record('execFileSync'),
    execSync: record('execSync'),
    fork: record('fork'),
    spawn: record('spawn'),
    spawnSync: record('spawnSync'),
  };
});

const {
  exec,
  execFile,
  execFileSync,
  execSync,
  fork,
  spawn,
  spawnSync,
} = await import('./childProcess.js');

const lastOptions = () => {
  const { args } = calls.at(-1);
  return args.find((a) => a && !Array.isArray(a) && typeof a === 'object');
};

beforeEach(() => {
  calls.length = 0;
});

const defaultOptions = { windowsHide: true, env: expect.any(Object) };

describe('childProcess defaults', () => {
  it('injects windowsHide into every spawn family helper', () => {
    spawn('example-program', ['status']);
    expect(lastOptions()).toEqual(defaultOptions);

    spawnSync('example-program', ['status']);
    expect(lastOptions()).toEqual(defaultOptions);

    fork('./worker.js', ['--flag']);
    expect(lastOptions()).toEqual(defaultOptions);

    execSync('example-program status');
    expect(lastOptions()).toEqual(defaultOptions);

    execFileSync('example-program', ['status']);
    expect(lastOptions()).toEqual(defaultOptions);

    exec('example-program status');
    expect(lastOptions()).toEqual(defaultOptions);

    execFile('example-program', ['status']);
    expect(lastOptions()).toEqual(defaultOptions);
  });

  it('preserves caller options alongside the injected flag', () => {
    spawn('example-program', ['status'], { cwd: '/repo', stdio: 'pipe' });
    expect(lastOptions()).toEqual({ ...defaultOptions, cwd: '/repo', stdio: 'pipe' });
  });

  it('respects an explicit windowsHide: false', () => {
    // The default fills a gap; it must never override a stated intent.
    spawn('example-program', ['status'], { windowsHide: false });
    expect(lastOptions()).toEqual({ ...defaultOptions, windowsHide: false });
  });

  it('forwards an explicit environment unchanged', () => {
    const env = { PORTOS_API_TOKEN: 'example-delegated-token', PGPASSWORD: 'example-db-password' };
    spawn('example-program', ['status'], { env });
    expect(lastOptions().env).toBe(env);
  });

  it('does not mutate the caller-supplied options object', () => {
    const options = { cwd: '/repo' };
    spawn('example-program', ['status'], options);
    expect(options).toEqual({ cwd: '/repo' });
  });
});

describe('childProcess overload handling', () => {
  it('treats a non-array second argument as options, like node does', () => {
    spawn('example-program', { cwd: '/repo' });
    expect(calls.at(-1).args).toEqual(['example-program', { ...defaultOptions, cwd: '/repo' }]);
  });

  it('keeps the args array in its positional slot', () => {
    spawn('example-program', ['status', '--porcelain'], { cwd: '/repo' });
    expect(calls.at(-1).args).toEqual([
      'example-program',
      ['status', '--porcelain'],
      { ...defaultOptions, cwd: '/repo' },
    ]);
  });

  it('handles exec(command, callback) without swallowing the callback', () => {
    const cb = () => {};
    exec('example-program status', cb);
    expect(calls.at(-1).args).toEqual(['example-program status', defaultOptions, cb]);
  });

  it('handles every execFile overload', () => {
    const cb = () => {};

    execFile('example-program', cb);
    expect(calls.at(-1).args).toEqual(['example-program', defaultOptions, cb]);

    execFile('example-program', ['status'], cb);
    expect(calls.at(-1).args).toEqual(['example-program', ['status'], defaultOptions, cb]);

    execFile('example-program', { cwd: '/repo' });
    expect(calls.at(-1).args).toEqual(['example-program', { ...defaultOptions, cwd: '/repo' }]);

    execFile('example-program', ['status'], { cwd: '/repo' }, cb);
    expect(calls.at(-1).args).toEqual([
      'example-program',
      ['status'],
      { ...defaultOptions, cwd: '/repo' },
      cb,
    ]);
  });
});
