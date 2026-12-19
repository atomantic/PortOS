import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pinPlatform, pinArch } from '../../lib/testHelper.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';
const setupMocks = vi.hoisted(() => ({ spawn: vi.fn(), installLocked: vi.fn(), resolveUv: vi.fn() }));
const children = [];
const requests = new EventEmitter();
const renders = [];
let controller;
const access = vi.fn();
let failWrite = false;
let setupIncomplete = false;
vi.mock('node:fs/promises', () => ({
  access: path => {
    if (path.endsWith('/.setup-incomplete')) return setupIncomplete ? Promise.resolve() : Promise.reject(new Error('missing'));
    return access(path);
  },
  mkdir: vi.fn(),
  mkdtemp: vi.fn(async prefix => `${prefix}example`),
  rename: vi.fn(),
  readFile: vi.fn().mockResolvedValue(Buffer.from('test wav')),
  writeFile: vi.fn(async () => { setupIncomplete = true; }),
  rm: vi.fn(async path => { if (path.endsWith('/.setup-incomplete')) setupIncomplete = false; }),
}));
vi.mock('../../lib/childProcess.js', async importActual => ({
  ...await importActual(),
  spawn: vi.fn((command, args, options) => {
  if (options.detached) return setupMocks.spawn(command, args, options);
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = vi.fn(() => { child.emit('close', null); return true; });
  // Signal the actual write, after the runtime installs its failure/abort handlers.
  child.stdin.on('data', data => {
    child.request = JSON.parse(data.toString());
    requests.emit('request', child);
  });
  if (failWrite) child.stdin.write = (_data, cb) => {
    requests.emit('request', child);
    cb(new Error('EPIPE'));
  };
  children.push(child); return child;
}) }));
vi.mock('../../lib/pythonSetup.js', () => ({ installLockedRuntime: setupMocks.installLocked, resolvePatchedUv: setupMocks.resolveUv }));
vi.mock('../../lib/spawnCwd.js', () => ({ withSpawnCwdEnv: (env, cwd) => ({ ...env, PWD: cwd }) }));
vi.mock('../../lib/paths.js', () => ({ PATHS: { root: '/example' } }));
const { listActiveRenders } = await import('../renderActivity.js');
const { AUK_WEIGHT_SOURCES, synthesizeAuk, getAukStatus, startAukSetup, cancelAukSetup, unloadAuk, stopAukForShutdown } = await import('./aukRuntime.js');
let restorePlatform;
let restoreArch;
beforeEach(() => {
  restorePlatform = pinPlatform('darwin');
  restoreArch = pinArch('arm64');
  access.mockReset().mockResolvedValue(); children.length = 0; failWrite = false;
  setupIncomplete = false;
  controller = new AbortController();
  renders.length = 0;
});
afterEach(async () => {
  try {
    // A failed assertion can leave a render in readiness checks or inference.
    controller.abort();
    await Promise.allSettled(renders);
    await cancelAukSetup();
    unloadAuk();
  } finally {
    vi.restoreAllMocks();
    requests.removeAllListeners();
    restorePlatform();
    restoreArch();
  }
});
const render = (text, opts = {}) => {
  const result = synthesizeAuk(text, opts, controller.signal);
  renders.push(result);
  // Own rejections immediately, even if an earlier assertion skips the await.
  result.catch(() => {});
  return result;
};
const nextRequest = () => once(requests, 'request').then(([child]) => child);
const response = child => child.stdout.write(`${JSON.stringify({ ok: true, latencyMs: 1500, firstAudioMs: 1500 })}\n`);
describe('AuK resident inference lifecycle', () => {
  it('reuses a warm worker, refuses overlapping inference, and keeps actual full-audio latency', async () => {
    const firstRequest = nextRequest();
    const first = render('Hello.', { instructions: 'Warm alto', genSeconds: 4 });
    const child = await firstRequest;
    await expect(render('Overlap')).rejects.toMatchObject({ status: 409 });
    response(child);
    expect(await first).toMatchObject({ firstAudioMs: 1500, engine: 'auk' });
    const secondRequest = nextRequest();
    const second = render('Again.', {});
    expect(await secondRequest).toBe(child);
    response(child);
    await second;
    expect(children).toHaveLength(1);
  });
  it('writes the render into a private mkdtemp directory and removes that directory afterward', async () => {
    const written = nextRequest();
    const result = render('Hello.', {});
    const child = await written;
    const [prefix] = vi.mocked(mkdtemp).mock.lastCall;
    expect(prefix).toMatch(/portos-auk-$/);
    const dir = `${prefix}example`;
    expect(child.request.output).toBe(join(dir, 'speech.wav'));
    response(child);
    await result;
    expect(vi.mocked(rm)).toHaveBeenCalledWith(dir, { recursive: true, force: true });
  });
  it('preserves all narration text in bounded model segments within one worker request', async () => {
    const text = 'A thoughtful character walks toward the old library. '.repeat(12);
    const written = nextRequest();
    const result = render(text, { referenceAudio: '/example/reference.wav' });
    const child = await written;
    const request = child.request;
    expect(request.segments.length).toBeGreaterThan(1);
    expect(request.segments.map(segment => segment.text).join('')).toBe(text);
    expect(request.segments.every(segment => segment.seconds <= 12)).toBe(true);
    expect(request.referenceAudio).toBe('/example/reference.wav');
    response(child);
    await result;
  });
  it('kills a canceled worker and releases the busy state for a later request', async () => {
    const written = nextRequest();
    const pending = render('Hello.', {});
    await written;
    controller.abort();
    await expect(pending).rejects.toThrow('stopped');
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(await getAukStatus()).toMatchObject({ busy: false, loaded: false });
  });
  it.each([
    ['spawn error', child => child.emit('error', new Error('ENOENT')), 503],
    ['stdin stream error', child => child.stdin.emit('error', new Error('EPIPE')), 502],
  ])('discards the worker after a %s so the next request re-spawns', async (_name, fail, status) => {
    const written = nextRequest();
    const failed = render('Hello.', {});
    fail(await written);
    await expect(failed).rejects.toMatchObject({ status });
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(await getAukStatus()).toMatchObject({ busy: false, loaded: false });
    const retryRequest = nextRequest();
    const retry = render('Again.', {});
    const child = await retryRequest;
    expect(children).toHaveLength(2);
    response(child);
    await retry;
  });
  it('kills the worker and clears it when the request write fails', async () => {
    failWrite = true;
    const failed = render('Hello.', {});
    await expect(failed).rejects.toThrow('could not be sent');
    expect(children).toHaveLength(1);
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect((await getAukStatus()).loaded).toBe(false);
  });
  it('never starts a process or reports readiness for missing model artifacts', async () => {
    access.mockRejectedValue(new Error('missing'));
    expect(await getAukStatus()).toMatchObject({ ready: false, loaded: false });
    await expect(render('Hello.')).rejects.toMatchObject({ status: 503 });
    expect(children).toHaveLength(0);
  });
});

describe('AuK shutdown and settled-render races', () => {
  it('stops an idle warm worker and a busy one, and refuses renders while the host shuts down', async () => {
    let written = nextRequest();
    const first = render('Hello.', {});
    const idle = await written;
    response(idle);
    await first;
    stopAukForShutdown();
    expect(idle.kill).toHaveBeenCalledWith('SIGKILL');

    written = nextRequest();
    const busy = render('Again.', {});
    const child = await written;
    stopAukForShutdown();
    await expect(busy).rejects.toMatchObject({ status: 503 });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(await getAukStatus()).toMatchObject({ busy: false, loaded: false });

    markHostShuttingDown();
    try {
      await expect(render('Later.')).rejects.toMatchObject({ status: 503 });
    } finally {
      resetHostShutdownFlagForTests();
    }
    expect(children).toHaveLength(2);
  });
  it('keeps the warm worker and the result when an abort lands during the WAV read and cleanup fails', async () => {
    vi.mocked(readFile).mockImplementationOnce(async () => {
      controller.abort();
      return Buffer.from('late wav');
    });
    vi.mocked(rm).mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    const written = nextRequest();
    const result = render('Hello.', {});
    const child = await written;
    response(child);
    expect((await result).wav.toString()).toBe('late wav');
    expect(child.kill).not.toHaveBeenCalled();
    expect(await getAukStatus()).toMatchObject({ busy: false, loaded: true });
  });
});

describe('AuK explicit setup', () => {
  let venvCreated;
  const commands = () => setupMocks.spawn.mock.calls.map(([command, args]) => [command, ...args].join(' '));
  const settled = () => vi.waitFor(async () => expect((await getAukStatus()).state).not.toBe('running'));
  beforeEach(() => {
    venvCreated = false;
    setupMocks.spawn.mockReset().mockImplementation((_command, args) => {
      const child = new EventEmitter();
      if (args[0] === 'venv') venvCreated = true;
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    setupMocks.resolveUv.mockReset().mockResolvedValue({ ok: true, uv: '/private/tools/uv' });
    setupMocks.installLocked.mockReset().mockReturnValue({ promise: Promise.resolve({ ok: true, code: 0 }), kill: vi.fn() });
    // Nothing is installed yet: no checkout, no venv until created; everything exists afterwards.
    access.mockImplementation(async path => {
      if (path.endsWith('/.git') || (path.endsWith('.venv/bin/python') && !venvCreated)) throw new Error('missing');
    });
  });
  it('installs only the hash-pinned closure and the commit-pinned checkout through the private uv', async () => {
    startAukSetup();
    await settled();
    expect(await getAukStatus()).toMatchObject({ state: 'complete', ready: true });
    expect(commands().filter(command => command.split(' ')[0] === 'uv')).toEqual([]);
    expect(commands().some(command => /^\/private\/tools\/uv venv --clear --python 3\.11 \S+\.venv$/.test(command))).toBe(true);
    const [python, profile, , options] = setupMocks.installLocked.mock.calls[0];
    expect(python).toMatch(/\.venv\/bin\/python$/);
    expect(profile).toBe('auk-mlx');
    expect(options).toMatchObject({ verifiedUv: '/private/tools/uv', processGroup: true });
    expect(options.sourceInstalls).toEqual([['install', '--no-deps', '--no-build-isolation', '-e', expect.stringMatching(/\.portos\/auk$/)]]);
    // No command installs packages outside the lock: only git, the venv, weight download and conversion run.
    expect(commands().some(command => /\bpip\b|\binstall\b/.test(command))).toBe(false);
  });
  it('rebuilds an existing virtualenv instead of installing the lock over unverified leftovers', async () => {
    venvCreated = true;
    startAukSetup();
    await settled();
    expect(commands().some(command => /^\/private\/tools\/uv venv --clear --python 3\.11 /.test(command))).toBe(true);
  });
  it('fails before downloading weights when the locked install fails', async () => {
    setupMocks.installLocked.mockReturnValue({ promise: Promise.resolve({ ok: false, code: 1 }), kill: vi.fn() });
    startAukSetup();
    await settled();
    expect(await getAukStatus()).toMatchObject({ state: 'failed', stage: 'Installing MLX dependencies', error: expect.stringContaining('AuK setup failed') });
    expect(commands().some(command => command.includes('snapshot_download'))).toBe(false);
  });
  it('kills the active process and waits for close before releasing setup and its activity slot', async () => {
    const child = new EventEmitter();
    child.kill = vi.fn();
    setupMocks.spawn.mockReturnValueOnce(child);
    startAukSetup();
    await vi.waitFor(() => expect(setupMocks.spawn).toHaveBeenCalledTimes(1));
    expect(listActiveRenders()).toEqual([expect.objectContaining({
      kind: 'voice-auk-setup', noun: 'AuK voice setup', to: '/voices',
    })]);

    const cancellation = cancelAukSetup();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(listActiveRenders()).toHaveLength(1);
    expect(() => startAukSetup()).toThrow('AuK is busy');
    await expect(render('Hello.')).rejects.toMatchObject({ status: 409 });
    child.emit('close', null, 'SIGTERM');
    expect(await cancellation).toMatchObject({ state: 'canceled', ready: false, error: null });
    expect(listActiveRenders()).toEqual([]);
    expect(setupMocks.spawn).toHaveBeenCalledTimes(1);
    expect(setupMocks.installLocked).not.toHaveBeenCalled();

    startAukSetup();
    await settled();
    expect(await getAukStatus()).toMatchObject({ state: 'complete', ready: true });
  });

  it('stops the locked installer and requires repair before rendering from a partially rebuilt runtime', async () => {
    let finish;
    const kill = vi.fn(() => finish({ ok: false, code: -1 }));
    setupMocks.installLocked.mockReturnValueOnce({ promise: new Promise(resolve => { finish = resolve; }), kill });
    venvCreated = true;
    startAukSetup();
    await vi.waitFor(() => expect(setupMocks.installLocked).toHaveBeenCalledOnce());
    expect(await cancelAukSetup()).toMatchObject({ state: 'canceled', ready: false, error: null });
    expect(kill).toHaveBeenCalledOnce();
    expect(commands().some(command => command.includes('snapshot_download'))).toBe(false);
    expect(listActiveRenders()).toEqual([]);
    await expect(render('Hello.')).rejects.toMatchObject({ status: 503 });
  });

  it('releases a healthy runtime when AuK stops waiting for the shared uv bootstrap', async () => {
    let finish;
    setupMocks.resolveUv.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    venvCreated = true;
    startAukSetup();
    await vi.waitFor(() => expect(setupMocks.resolveUv).toHaveBeenCalledOnce());
    expect(await cancelAukSetup()).toMatchObject({ state: 'canceled', ready: true });
    finish({ ok: true, uv: '/private/tools/uv' });
    const written = nextRequest();
    const playback = render('Hello.');
    response(await written);
    await expect(playback).resolves.toMatchObject({ engine: 'auk' });
    expect(setupMocks.spawn).not.toHaveBeenCalled();
  });

  it('logs the failing stage and safe diagnostic code without subprocess output or private exception text', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const child = new EventEmitter();
    setupMocks.spawn.mockReturnValueOnce(child);
    startAukSetup();
    await vi.waitFor(() => expect(setupMocks.spawn).toHaveBeenCalledOnce());
    child.emit('error', Object.assign(new Error('private URL\nprivate directory'), { code: 'ENOENT' }));
    child.emit('close', -1);
    await settled();
    expect(log.mock.calls).toEqual([['❌ AuK setup failed during Downloading AuK source: ENOENT.']]);
    expect(await getAukStatus()).toMatchObject({
      state: 'failed', error: 'AuK setup failed. Check network access, free disk space, and retry.',
    });
    expect(listActiveRenders()).toEqual([]);
  });

  it.each([
    ['throws', () => { throw new Error('private notifier details'); }],
    ['rejects', async () => { throw new Error('private notifier details'); }],
  ])('settles and releases activity when the status callback %s', async (_name, notify) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const callback = vi.fn(notify);
    expect(startAukSetup(callback)).toMatchObject({ state: 'running' });
    await settled();
    expect(await getAukStatus()).toMatchObject({ state: 'complete', ready: true });
    expect(callback).toHaveBeenCalledTimes(commands().length + 4);
    expect(log.mock.calls).toEqual([['❌ runtime install: AuK setup status notification failed.']]);
    expect(listActiveRenders()).toEqual([]);
  });

  it('passes an immutable 40-char hex revision to snapshot_download and records that same revision without querying model_info', async () => {
    expect(AUK_WEIGHT_SOURCES.length).toBeGreaterThan(0);
    for (const source of AUK_WEIGHT_SOURCES) {
      expect(source.revision).toMatch(/^[0-9a-f]{40}$/);
    }
    startAukSetup();
    await settled();
    const downloads = setupMocks.spawn.mock.calls.filter(([, args]) => args[0] === '-c' && args[1]?.includes('snapshot_download'));
    expect(downloads).toHaveLength(AUK_WEIGHT_SOURCES.length);
    for (const source of AUK_WEIGHT_SOURCES) {
      const call = downloads.find(([, args]) => args[2] === source.repo);
      expect(call).toBeDefined();
      const [, args] = call;
      expect(args[1]).toContain('snapshot_download(repo_id=repo, revision=rev, local_dir=str(dest))');
      expect(args[1]).toContain('"sourceRevision": rev');
      expect(args[1]).not.toContain('HfApi');
      expect(args[1]).not.toContain('model_info');
      expect(args[3]).toMatch(new RegExp(`ckpts/${source.directory}$`));
      expect(args[4]).toMatch(/^[0-9a-f]{40}$/);
      expect(args[4]).toBe(source.revision);
    }
  });
  it('refuses setup during host shutdown before the platform check', async () => {
    const restore = pinPlatform('linux');
    markHostShuttingDown();
    try {
      expect(() => startAukSetup()).toThrow(expect.objectContaining({ status: 503, message: 'PortOS is shutting down.' }));
    } finally {
      resetHostShutdownFlagForTests();
      restore();
    }
    expect(setupMocks.spawn).not.toHaveBeenCalled();
  });
  it('refuses to run any command when no patched private uv can be had', async () => {
    setupMocks.resolveUv.mockResolvedValue({ ok: false, reason: 'Could not bootstrap uv 0.13.7: the hash-verified package install step failed.' });
    startAukSetup();
    await settled();
    expect(await getAukStatus()).toMatchObject({ state: 'failed', error: expect.stringContaining('Could not bootstrap uv') });
    expect(setupMocks.spawn).not.toHaveBeenCalled();
    expect(setupMocks.installLocked).not.toHaveBeenCalled();
  });
});
