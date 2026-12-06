import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { pinArch, pinPlatform } from '../../lib/testHelper.js';

const probe = vi.hoisted(() => vi.fn());
const command = vi.hoisted(() => vi.fn());
const patchedUv = vi.hoisted(() => vi.fn());
const inspect = vi.hoisted(() => vi.fn());
vi.mock('../../lib/hfCache.js', () => ({ inspectModelCache: (...args) => inspect(...args) }));
vi.mock('../../lib/childProcess.js', () => ({ execFile: (...args) => probe(...args) }));
vi.mock('../../lib/streamingSpawn.js', () => ({ runStreamingCommand: (...args) => command(...args) }));
vi.mock('../../lib/pythonSetup.js', () => ({ resolvePatchedUv: (...args) => patchedUv(...args) }));
vi.mock('../../lib/platform.js', () => ({ isAppleSilicon: () => true }));
vi.mock('node:os', async original => ({ ...await original(), release: () => '25.0.0' }));

import { readFileSync } from 'node:fs';
import { diagnoseFlux3Runtime, flux3Python, flux3LockPath, installFlux3Runtime, flux3Env, resolveFlux3Snapshot, flux3RenderArgs } from './flux3Runtime.js';
let restore;
let restoreArch;
beforeEach(() => {
  restore = pinPlatform('darwin');
  // Native arm64 Node: otherwise (an x64 CI runner) uv is launched via `/usr/bin/arch -arm64`.
  restoreArch = pinArch('arm64');
  vi.clearAllMocks();
  probe.mockImplementation((_bin, _args, _opts, done) => done(null, { stdout: '', stderr: '' }));
  command.mockResolvedValue({ success: true });
  patchedUv.mockResolvedValue({ ok: true, uv: '/private/tools/uv' });
});
afterEach(() => { restoreArch(); restore(); });

describe('isolated FLUX.3 runtime lifecycle', () => {
  it('distinguishes missing/broken and healthy FLUX.3 CLIs without importing legacy packages or weights', async () => {
    probe.mockImplementationOnce((_bin, _args, _opts, done) => done(new Error('missing CLI')));
    await expect(diagnoseFlux3Runtime()).resolves.toMatchObject({ readiness: 'unavailable', remedy: { kind: 'install-flux3' } });
    await expect(diagnoseFlux3Runtime()).resolves.toEqual({ readiness: 'ready' });
    expect(probe.mock.calls[1][0]).toBe(flux3Python());
    expect(probe.mock.calls[1][1]).toEqual(['-I', '-c', expect.stringContaining('flux3_edit_generate')]);
    expect(probe.mock.calls[1][1][2]).toContain('sys.version_info >= (3, 12)');
    expect(command).not.toHaveBeenCalled();
  });

  it('installs and verifies a separate pinned venv without fetching weights or allowing overlapping installs', async () => {
    let finishVenv;
    command.mockImplementationOnce(() => new Promise(resolve => { finishVenv = resolve; }));
    const events = [];
    const install = installFlux3Runtime(event => events.push(event));
    expect(() => installFlux3Runtime(vi.fn())).toThrow('already running');
    await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
    finishVenv({ success: true });
    await install.promise;
    const argv = command.mock.calls.map(([bin, args]) => [bin, ...args].join(' ')).join('\n');
    expect(command.mock.calls.every(([bin]) => bin === '/private/tools/uv')).toBe(true);
    expect(argv).toContain('venv --python 3.12 --python-preference only-managed --allow-existing');
    expect(argv).toContain(`pip sync --require-hashes --only-binary :all: --reinstall --python ${flux3Python()} ${flux3LockPath()}`);
    expect(argv).not.toMatch(/snapshot_download|hf download|mflux-generate|--user/);
    expect(command.mock.calls[0][3].env).toMatchObject({ PYTHONNOUSERSITE: '1', PYTHONPATH: undefined, PYTHONHOME: undefined });
    expect(events.at(-1)).toMatchObject({ type: 'complete' });
    expect(probe).toHaveBeenCalledOnce();
  });

  it('cancels before package installation and releases its in-flight guard for repair', async () => {
    let finishVenv;
    command.mockImplementationOnce(() => new Promise(resolve => { finishVenv = resolve; }));
    const emit = vi.fn();
    const install = installFlux3Runtime(emit);
    await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
    install.kill();
    expect(command.mock.calls[0][3].isCancelled()).toBe(true);
    finishVenv({ success: true });
    await expect(install.promise).rejects.toThrow('cancelled');
    expect(command).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'complete' }));
    command.mockResolvedValueOnce({ success: false, error: 'uv unavailable' });
    await expect(installFlux3Runtime(vi.fn()).promise).rejects.toThrow('Retry the runtime repair');
  });

  it('repairs with the same wheel-only lock and never reports readiness after sync or probe failure', async () => {
    const events = [];
    const emit = event => events.push(event);
    command.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'no compatible wheel' });
    await expect(installFlux3Runtime(emit).promise).rejects.toThrow('no compatible wheel');
    expect(probe).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'complete')).toBe(false);

    probe.mockImplementationOnce((_bin, _args, _opts, done) => done(new Error('broken import')));
    await expect(installFlux3Runtime(emit).promise).rejects.toThrow('broken import');
    expect(events.some(event => event.type === 'complete')).toBe(false);

    await installFlux3Runtime(emit).promise;
    expect(events.at(-1)).toMatchObject({ type: 'complete' });
    const syncCalls = command.mock.calls.filter(([, args]) => args[0] === 'pip');
    expect(syncCalls).toHaveLength(3);
    for (const [, args] of syncCalls) expect(args).toEqual([
      'pip', 'sync', '--require-hashes', '--only-binary', ':all:', '--reinstall', '--python', flux3Python(), flux3LockPath(),
    ]);
  });

  it('refuses unsupported hosts before resolving tools or installing packages', async () => {
    const undo = pinPlatform('linux');
    try {
      expect(() => installFlux3Runtime(vi.fn())).toThrow('Apple Silicon Mac');
      await expect(diagnoseFlux3Runtime()).resolves.toMatchObject({ readiness: 'unavailable' });
      expect(patchedUv).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    } finally { undo(); }
  });

  it('never falls back to an ambient uv: an unpatched or missing private uv stops the install before any command', async () => {
    patchedUv.mockResolvedValueOnce({ ok: false, reason: 'No Python found to bootstrap uv 0.13.7.' });
    await expect(installFlux3Runtime(vi.fn()).promise).rejects.toThrow('needs a patched uv');
    expect(command).not.toHaveBeenCalled();
  });
});

// `uv pip sync --require-hashes` refuses the whole install when an entry lacks a
// hash, and a lock compiled from stale direct pins silently ships old packages.
describe('FLUX.3 runtime lock', () => {
  it('probes every hash-pinned package and matches the direct pins it was compiled from', async () => {
    await diagnoseFlux3Runtime();
    const probed = JSON.parse(probe.mock.calls[0][1][2].match(/^for name, version in (\[.*\]):$/m)[1]);
    const lock = readFileSync(flux3LockPath(), 'utf8');
    const entries = lock.split(/\n(?=[a-z0-9])/i).filter(entry => /^[a-z0-9][\w.-]*==/i.test(entry));
    expect(entries.map(entry => entry.split(/\s/)[0].split('=='))).toEqual(probed);
    for (const entry of entries) expect(entry, entry.split(' ')[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const locked = Object.fromEntries(probed);
    const direct = readFileSync(flux3LockPath().replace('.lock.txt', '.txt'), 'utf8')
      .split('\n').filter(line => /^[a-z0-9]/i.test(line)).map(line => line.trim().split('=='));
    expect(direct.length).toBeGreaterThan(0);
    for (const [name, version] of direct) expect(locked[name], name).toBe(version);
  });

  it('omits unused PyTorch, GUI OpenCV, Matplotlib, release HTTP, and SentencePiece packages from the FLUX.3 MLX lock', () => {
    const lock = readFileSync(flux3LockPath(), 'utf8');
    const names = new Set(Array.from(lock.matchAll(/^([a-z0-9][a-z0-9._-]*)==/gim), ([, name]) => name.toLowerCase()));
    for (const omitted of [
      'torch', 'sympy', 'mpmath', 'networkx', 'setuptools',
      'opencv-python', 'matplotlib', 'contourpy', 'cycler', 'fonttools', 'kiwisolver',
      'pyparsing', 'python-dateutil', 'tzdata', 'requests', 'urllib3', 'charset-normalizer',
      'hf-transfer', 'sentencepiece', 'protobuf',
    ]) {
      expect(names.has(omitted), omitted).toBe(false);
    }
    for (const kept of ['mflux', 'mlx', 'mlx-metal', 'transformers', 'tokenizers', 'huggingface-hub', 'pillow', 'jinja2', 'piexif', 'platformdirs', 'toml']) {
      expect(names.has(kept), kept).toBe(true);
    }
  });
});

describe('FLUX.3 pinned snapshot', () => {
  it('forces HF_HUB_OFFLINE even when a caller env tries to enable the Hub', () => {
    expect(flux3Env({ HF_HUB_OFFLINE: '0', HF_TOKEN: 'fixture-token' })).toMatchObject({ HF_HUB_OFFLINE: '1', HF_TOKEN: 'fixture-token' });
  });
  it('strips ambient server secrets while preserving PATH and HF_HUB_OFFLINE', () => {
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('PRIVACY_VAULT_KEY', 'vault-secret');
    vi.stubEnv('PGPASSWORD', 'pg-secret');
    vi.stubEnv('PORTOS_API_TOKEN', 'portos-secret');
    vi.stubEnv('OPENAI_API_KEY', 'openai-secret');
    vi.stubEnv('HF_TOKEN', 'ambient-hf-token');
    try {
      const env = flux3Env();
      expect(env.PATH).toBe('/usr/bin');
      expect(env.HF_HUB_OFFLINE).toBe('1');
      for (const key of ['PRIVACY_VAULT_KEY', 'PGPASSWORD', 'PORTOS_API_TOKEN', 'OPENAI_API_KEY', 'HF_TOKEN']) {
        expect(env[key]).toBeUndefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('refuses an unpinned model and an uncached pinned revision, and returns the verified snapshot otherwise', async () => {
    const model = { id: 'flux3-klein-q4', repo: 'mflux-community/example', revision: 'a'.repeat(40) };
    await expect(resolveFlux3Snapshot({ ...model, revision: '' })).rejects.toMatchObject({ code: 'FLUX3_REVISION_UNPINNED' });
    inspect.mockResolvedValueOnce({ cached: false, snapshotPath: null });
    await expect(resolveFlux3Snapshot(model)).rejects.toMatchObject({ code: 'FLUX3_WEIGHTS_NOT_CACHED' });
    inspect.mockResolvedValueOnce({ cached: true, snapshotPath: '/hf/snapshots/pinned' });
    await expect(resolveFlux3Snapshot(model)).resolves.toBe('/hf/snapshots/pinned');
    expect(inspect).toHaveBeenLastCalledWith(model.repo, { revision: model.revision });
  });
  it('requires the verified snapshot path for render args', () => {
    expect(() => flux3RenderArgs({ model: { repo: 'mflux-community/example' }, prompt: 'p', width: 512, height: 512, steps: 4, seed: 1, outputPath: '/tmp/o.png' }))
      .toThrow(/verified local snapshot/);
  });
});
