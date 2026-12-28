import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { setupTimeMachine } from '../setup-timemachine.js';
import { confirmOnTty, createFilePreference, excludeFromTimeMachine, TIME_MACHINE_EXCLUDED_DIRS } from './timeMachineExclude.js';

const root = resolve(tmpdir(), 'portos-time-machine-fixture-not-created');
const dataPaths = [
  'browser-profile', 'cache', 'browser-downloads', 'code-animation-workspaces',
  'code-animation-exports', 'composition-proofs', 'music-video-compositions',
  'music-video-film-look', 'music-video-stats-outro', 'music-video-segments',
  'music-video-song-renders', 'supercollider', 'federated-media-inbox',
  'cos/slashdo-resolved', 'cos/reference-repos', 'cos/worktrees',
  'cos/initialized-checkout-fixtures', 'autofixer/worktrees', 'backup-admission',
  'model-tests/sandboxes', 'image-thumbnails', 'image-covers', 'video-poster-thumbnails', 'python',
  'repos', 'training-runs', 'venvs', 'jev/corpora', 'jev/embeddings',
];
const rootPaths = [
  'tmp', 'models', 'node_modules', 'client/node_modules', 'server/node_modules',
  'autofixer/node_modules', 'scripts/node_modules', 'browser/node_modules',
];
const preservedData = [
  'images', 'videos', 'video-thumbnails', 'music', 'music-video', 'sprites', 'image-to-3d',
  'lora-datasets', 'loras', 'brain', 'writers-room', 'screenshots', 'uploads',
  'audio', 'compositions', 'voice-profiles', 'cos/agents', 'cos/memory',
  'cos/attachments', 'cos/held-checkout-archives', 'cos/branch-retirement-archives',
  'cos/initialized-checkout-retirements', 'jev/heads',
];
const memoryPreference = (decision = 'accepted') => ({
  get: () => decision,
  set: vi.fn(value => { decision = value; }),
});
const setup = (options = {}) => setupTimeMachine(root, {
  platform: 'darwin', env: {}, log: vi.fn(), exists: () => true, mkdir: vi.fn(),
  preference: memoryPreference(), confirm: vi.fn(), ...options,
});
// Fake `tmutil isexcluded <paths...>`: one tag per argument, padded to a column as the real tool prints.
const tmutilAnswers = (args, state = () => 'Included') => args.slice(1)
  .map(path => `${`[${state(path)}]`.padEnd(12)}${path}`).join('\n');
const isExcludedCalls = run => run.mock.calls.filter(([command, args]) => command === 'tmutil' && args[0] === 'isexcluded');

describe('Time Machine setup backup boundary', () => {
  it('does not spawn on unsupported platforms or when opted out', () => {
    const run = vi.fn();
    expect(setup({ platform: 'linux', run }).status).toBe('unsupported');
    expect(setup({ env: { PORTOS_SKIP_TIMEMACHINE_EXCLUDE: '1' }, run }).status).toBe('skipped');
    expect(run).not.toHaveBeenCalled();
  });

  it('records exactly the fixed paths once, preserves creative/recovery trees, and never creates missing paths', () => {
    const excluded = new Set([join(root, 'data/cache')]);
    const calls = [];
    const run = vi.fn((command, args) => {
      calls.push([command, ...args]);
      const path = args.at(-1);
      if (command === 'tmutil') return { status: 0, stdout: tmutilAnswers(args, p => excluded.has(p) ? 'Excluded' : 'Included') };
      if (args[0] === '-v') return { status: 0 };
      excluded.add(path);
      return { status: 0 };
    });
    const expected = [...dataPaths.map(path => `data/${path}`), ...rootPaths];
    expect(existsSync(root)).toBe(false);
    expect(TIME_MACHINE_EXCLUDED_DIRS.slice().sort()).toEqual(expected.slice().sort());
    const result = setup({ run });
    expect(result).toEqual({ status: 'updated', added: expected.length - 1, removed: 0, excluded: 1, created: 0, failures: [] });
    const additions = calls.filter(call => call[0] === 'sudo' && call[1] === '--');
    expect(additions).toEqual(expected.filter(path => path !== 'data/cache')
      .map(path => ['sudo', '--', 'tmutil', 'addexclusion', '-p', resolve(root, path)]));
    for (const path of preservedData.map(path => `data/${path}`)) {
      expect(expected.some(exclude => path === exclude || path.startsWith(`${exclude}/`)), path).toBe(false);
      expect(excluded.has(resolve(root, path)), path).toBe(false);
    }
    calls.length = 0;
    expect(setup({ run })).toEqual({ status: 'present', added: 0, removed: 0, excluded: expected.length, created: 0, failures: [] });
    expect(calls.every(call => call[0] === 'tmutil')).toBe(true);
    expect(existsSync(root)).toBe(false);
  });

  it('warns on rejected sudo, reports failures without throwing, and converges on a later successful setup', () => {
    const log = vi.fn();
    const run = vi.fn((command) => command === 'tmutil'
      ? { status: 0, stdout: '[Included]' }
      : { status: 1, stderr: 'sudo: a terminal is required\nsudo: a password is required' });
    const result = setup({ run, log });
    expect(result.status).toBe('partial');
    expect(result.added).toBe(0);
    expect(run.mock.calls.filter(([command]) => command === 'sudo')).toHaveLength(1);
    expect(result.failures).toHaveLength(TIME_MACHINE_EXCLUDED_DIRS.length);
    expect(result.failures[0].error).toBe('sudo: a terminal is required\nsudo: a password is required');
    expect(log.mock.calls.flat().join('\n')).toContain('Setup will continue');
    expect(log.mock.calls.every(([line]) => !line.includes('\n'))).toBe(true);
    run.mockImplementation(command => command === 'tmutil'
      ? { status: 0, stdout: '[Included]' } : { status: 0 });
    expect(setup({ run }).status).toBe('updated');
  });

  describe('directories that do not exist yet', () => {
    const included = vi.fn((command, args) => command === 'tmutil'
      ? { status: 0, stdout: `[Included] ${args.at(-1)}` } : { status: 0 });

    it('asks once, creates and excludes them on yes, and never asks again', () => {
      const preference = memoryPreference(null);
      const confirm = vi.fn(() => 'yes');
      const mkdir = vi.fn();
      const run = vi.fn(() => ({ status: 0 }));
      const result = setup({ run, preference, confirm, mkdir, exists: () => false });
      expect(confirm).toHaveBeenCalledWith(TIME_MACHINE_EXCLUDED_DIRS.length);
      expect(preference.set).toHaveBeenCalledWith('accepted');
      expect(mkdir).toHaveBeenCalledTimes(TIME_MACHINE_EXCLUDED_DIRS.length);
      expect(result).toMatchObject({ status: 'updated', added: TIME_MACHINE_EXCLUDED_DIRS.length, created: TIME_MACHINE_EXCLUDED_DIRS.length });
      confirm.mockClear();
      setup({ run: included, preference, confirm, mkdir, exists: () => false });
      expect(confirm).not.toHaveBeenCalled();
    });

    it('remembers a no: no directories, no sudo, no second question', () => {
      const preference = memoryPreference(null);
      const confirm = vi.fn(() => 'no');
      const mkdir = vi.fn();
      const run = vi.fn();
      expect(setup({ run, preference, confirm, mkdir, exists: () => false }).status).toBe('declined');
      expect(preference.set).toHaveBeenCalledWith('declined');
      expect(setup({ run, preference, confirm, mkdir, exists: () => false }).status).toBe('declined');
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(mkdir).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('without a terminal neither prompts, records a decision, nor touches the disk', () => {
      const preference = memoryPreference(null);
      const mkdir = vi.fn();
      const run = vi.fn();
      const result = setup({ run, preference, confirm: () => null, mkdir, exists: () => false });
      expect(result.status).toBe('undecided');
      expect(preference.set).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    it('does not ask when everything is already excluded', () => {
      const confirm = vi.fn();
      const run = vi.fn((command, args) => ({ status: 0, stdout: tmutilAnswers(args, () => 'Excluded') }));
      expect(setup({ run, preference: memoryPreference(null), confirm }).status).toBe('present');
      expect(confirm).not.toHaveBeenCalled();
    });
  });

  describe('confirmOnTty', () => {
    const ask = (reply) => confirmOnTty(3, {
      open: () => 9, write: () => 0, close: () => {},
      read: (_fd, buf) => (reply === null ? 0 : buf.write(reply)),
    });
    it('maps answers, treats Enter as the Y default, and Ctrl-D as undecided', () => {
      expect(ask('n\n')).toBe('no');
      expect(ask('\n')).toBe('yes');
      expect(ask('y\n')).toBe('yes');
      expect(ask(null)).toBeNull();
    });
    it('returns null without a controlling terminal', () => {
      expect(confirmOnTty(3, { open: () => { throw new Error('ENXIO'); } })).toBeNull();
    });
  });

  it('does not re-prompt for sudo for an already-excluded path whose directory was since deleted', () => {
    const added = new Set();
    const preference = { ...memoryPreference(), added: () => new Set(added), markAdded: vi.fn(paths => paths.forEach(p => added.add(p))) };
    const present = new Set();
    const run = vi.fn((command, args) => command === 'tmutil'
      ? { status: 0, stdout: tmutilAnswers(args, p => present.has(p) ? 'Excluded' : 'UNKNOWN') }
      : { status: 0 });
    const mkdir = vi.fn(path => present.add(path));
    const exists = path => present.has(path);
    expect(setup({ run, preference, mkdir, exists }).status).toBe('updated');
    present.clear(); // directories deleted between runs; fixed-path exclusions persist
    run.mockClear();
    const second = setup({ run, preference, mkdir, exists });
    expect(second.status).toBe('present');
    expect(run.mock.calls.some(([command]) => command === 'sudo')).toBe(false);
  });

  it('removes a recorded withdrawn exclusion once, retrying after a failure', () => {
    const saved = mkdtempSync(join(tmpdir(), 'portos-time-machine-preference-'));
    onTestFinished(() => rmSync(saved, { recursive: true, force: true }));
    const preference = createFilePreference(saved);
    preference.set('accepted');
    preference.markAdded([...TIME_MACHINE_EXCLUDED_DIRS, 'data/video-thumbnails']);
    let removalStatus = 1;
    let fixedPath = true;
    const run = vi.fn((command, args) => {
      if (command === 'tmutil') return { status: 0, stdout: tmutilAnswers(args, path => fixedPath || !path.endsWith('video-thumbnails') ? 'Excluded' : 'Included') };
      if (args[0] === '-v') return { status: 0 };
      if (removalStatus === 0) fixedPath = false;
      return { status: removalStatus, stderr: 'Operation not permitted' };
    });
    const changes = () => run.mock.calls.filter(([command, args]) => command === 'sudo' && args[0] === '--').map(([, args]) => args);
    const removal = ['--', 'tmutil', 'removeexclusion', '-p', resolve(root, 'data/video-thumbnails')];
    const log = vi.fn();
    expect(setup({ run, preference, log }).status).toBe('partial');
    expect(log.mock.calls.flat().join('\n')).toContain('Operation not permitted');
    expect(preference.added()).toContain('data/video-thumbnails');

    removalStatus = 0;
    run.mockClear();
    expect(setup({ run, preference })).toMatchObject({ status: 'updated', removed: 1, added: 0 });
    expect(changes()).toEqual([removal]);
    expect([...preference.added()]).toEqual(TIME_MACHINE_EXCLUDED_DIRS.slice().sort());

    run.mockClear();
    expect(setup({ run, preference }).status).toBe('present');
    expect(run.mock.calls.some(([command]) => command === 'sudo')).toBe(false);
  });

  // Fake macOS: a fixed-path entry needs sudo, a folder-attached one does not.
  const fakeTmutil = ({ kind, terminal = true }) => {
    const target = resolve(root, 'data/video-thumbnails');
    let excluded = true;
    return vi.fn((command, args) => {
      if (command === 'tmutil') {
        if (args[0] === 'removeexclusion' && kind === 'folder') excluded = false;
        return { status: 0, stdout: tmutilAnswers(args, path => excluded || path !== target ? 'Excluded' : 'Included') };
      }
      if (!terminal) return { status: 1, stderr: 'sudo: a terminal is required' };
      if (args[0] !== '-v' && kind === 'fixed') excluded = false;
      return { status: 0 };
    });
  };
  const sudoChanges = run => run.mock.calls.filter(([command, args]) => command === 'sudo' && args[0] === '--').map(([, args]) => args);
  const fixedRemoval = ['--', 'tmutil', 'removeexclusion', '-p', resolve(root, 'data/video-thumbnails')];

  it('removes an unrecorded withdrawn exclusion on an accepted Mac, once', () => {
    const run = fakeTmutil({ kind: 'fixed' });
    expect(setup({ run })).toMatchObject({ status: 'updated', removed: 1, failures: [] });
    expect(sudoChanges(run)).toEqual([fixedRemoval]);
    run.mockClear();
    expect(setup({ run })).toMatchObject({ status: 'present', removed: 0 });
    expect(sudoChanges(run)).toEqual([]);
  });

  it('removes a folder-attached exclusion with neither sudo nor a terminal', () => {
    const run = fakeTmutil({ kind: 'folder', terminal: false });
    expect(setup({ run })).toMatchObject({ status: 'updated', removed: 1, failures: [] });
    expect(run.mock.calls.some(([command]) => command === 'sudo')).toBe(false);
  });

  it('keeps a recorded fixed-path exclusion on record when there is no terminal', () => {
    const preference = { ...memoryPreference(), added: () => new Set(['data/video-thumbnails']), unmarkAdded: vi.fn() };
    const log = vi.fn();
    expect(setup({ run: fakeTmutil({ kind: 'fixed', terminal: false }), preference, log })).toMatchObject({ status: 'partial', removed: 0 });
    expect(preference.unmarkAdded).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toContain('a terminal is required');
  });

  it.each(['declined', null])('changes nothing when the saved decision is %s', (decision) => {
    const run = fakeTmutil({ kind: 'fixed' });
    setup({ run, preference: memoryPreference(decision), confirm: () => null });
    expect(run.mock.calls.filter(([, args]) => args[0] !== 'isexcluded')).toEqual([]);
  });

  it('retains missing-path and process errors as retryable setup warnings', () => {
    const run = vi.fn((command, args) => command === 'tmutil'
      ? { status: 1, stdout: tmutilAnswers(args, () => 'Excluded'), stderr: 'No such file or directory' }
      : { status: null, error: new Error('spawn sudo ENOENT') });
    const result = setup({ run });
    expect(result.status).toBe('partial');
    expect(result.excluded).toBe(0);
    expect(result.failures[0].error).toBe('spawn sudo ENOENT');
    expect(run.mock.calls.some(([command]) => command === 'sudo')).toBe(true);
    run.mockImplementation((command, args) => command === 'tmutil'
      ? { status: 1, stderr: 'No such file or directory' }
      : args[0] === '-v' ? { status: 0 } : { status: 1, stderr: 'Path does not exist' });
    const missing = setup({ run });
    expect(missing.failures).toHaveLength(TIME_MACHINE_EXCLUDED_DIRS.length);
    expect(run.mock.calls.filter(([command, args]) => command === 'sudo' && args[0] === '--')).toHaveLength(TIME_MACHINE_EXCLUDED_DIRS.length);
    run.mockImplementation(() => { throw new Error('runner unavailable'); });
    expect(setup({ run }).failures[0].error).toBe('runner unavailable');
  });

  describe('one tmutil isexcluded call for all folders', () => {
    it('starts at most one isexcluded process per setup run', () => {
      const run = vi.fn((command, args) => command === 'tmutil'
        ? { status: 0, stdout: tmutilAnswers(args, path => path.endsWith('video-thumbnails') ? 'Included' : 'Excluded') } : { status: 0 });
      setup({ run });
      expect(isExcludedCalls(run)).toHaveLength(1);
      // The verb, every excluded folder and the withdrawn one.
      expect(isExcludedCalls(run)[0][1]).toHaveLength(TIME_MACHINE_EXCLUDED_DIRS.length + 2);
    });

    it('starts no isexcluded process when no folder exists', () => {
      const run = vi.fn(() => ({ status: 0 }));
      expect(setup({ run, exists: () => false, preference: memoryPreference('declined') }).status).toBe('declined');
      expect(isExcludedCalls(run)).toHaveLength(0);
    });

    it('treats excluded, included, unknown and missing folders as before, in one call', () => {
      const excludedPath = resolve(root, 'data/cache');
      const unknownPath = resolve(root, 'data/python');
      const missingPath = resolve(root, 'tmp');
      const run = vi.fn((command, args) => command === 'tmutil'
        ? { status: 0, stdout: tmutilAnswers(args, p => p === excludedPath ? 'Excluded' : p === unknownPath ? 'UNKNOWN' : 'Included') }
        : { status: 0 });
      const exists = path => path !== missingPath;
      const preference = { ...memoryPreference('accepted'), added: () => new Set(['tmp']), markAdded: vi.fn() };
      const result = setup({ run, exists, preference });
      expect(isExcludedCalls(run)).toHaveLength(1);
      const added = run.mock.calls.filter(([command, args]) => command === 'sudo' && args[0] === '--').map(([, args]) => args.at(-1));
      expect(added).not.toContain(excludedPath);
      expect(added).toContain(unknownPath);
      expect(added).toContain(resolve(root, 'data/browser-profile'));
      expect(result.excluded).toBe(2);
    });

    it('matches on the whole path, so an excluded path that ends with a checked path does not count', () => {
      const installRoot = resolve(tmpdir(), 'portos-tm-suffix');
      const checked = resolve(installRoot, 'data/cache');
      const run = vi.fn((command, args) => command === 'tmutil'
        ? { status: 0, stdout: `[Excluded]  ${resolve(tmpdir(), 'elsewhere', 'data/cache')}\n[Included]  ${checked}` }
        : { status: 0 });
      const preference = { ...memoryPreference('declined'), added: () => new Set() };
      const result = excludeFromTimeMachine(installRoot, { platform: 'darwin', env: {}, run, exists: () => true, preference });
      expect(result.excluded).toBe(0);
      expect(result.status).toBe('declined');
    });

    it('keeps a path with spaces intact in the single call and in the answers', () => {
      const installRoot = resolve(tmpdir(), 'portos tm fixture with spaces');
      const spaced = resolve(installRoot, 'data/cache');
      const run = vi.fn((command, args) => command === 'tmutil'
        ? { status: 0, stdout: tmutilAnswers(args, p => p === spaced ? 'Excluded' : 'Included') }
        : { status: 0 });
      const result = excludeFromTimeMachine(installRoot, { platform: 'darwin', env: {}, run, exists: () => true, preference: memoryPreference('accepted') });
      expect(isExcludedCalls(run)).toHaveLength(1);
      expect(isExcludedCalls(run)[0][1]).toContain(spaced);
      expect(result.excluded).toBe(1);
      expect(run.mock.calls.some(([command, args]) => command === 'sudo' && args.at(-1) === spaced)).toBe(false);
    });

    it('leaves every checked path pending when the single call exits nonzero', () => {
      const run = vi.fn((command, args) => command === 'tmutil'
        ? { status: 1, stdout: tmutilAnswers(args, () => 'Excluded'), stderr: 'tmutil failed' }
        : { status: 0 });
      const result = setup({ run });
      expect(isExcludedCalls(run)).toHaveLength(1);
      expect(result.excluded).toBe(0);
      expect(run.mock.calls.filter(([command, args]) => command === 'sudo' && args[0] === '--')).toHaveLength(TIME_MACHINE_EXCLUDED_DIRS.length);
    });

    it('a throwing tmutil call records failures and does not stop setup', () => {
      const run = vi.fn((command, args) => {
        if (command === 'tmutil') throw new Error('tmutil missing');
        return { status: 0 };
      });
      const result = setup({ run });
      expect(isExcludedCalls(run)).toHaveLength(1);
      expect(result.failures[0].error).toBe('tmutil missing');
      expect(run.mock.calls.some(([command]) => command === 'sudo')).toBe(false);
    });
  });
});
