import { afterEach, expect, it, vi } from 'vitest';
import { cancelRealtimeInstall, realtimeInstallStatus, sophonDownloadArgs, startRealtimeInstall } from './realtimeInstall.js';
import { SOPHON_MODELS } from './realtimeInstallAssets.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempPath = () => join(tmpdir(), 'sophon-fixture-' + randomUUID());

const host = { apple: true, darwin: 25, memory: 64 * (1024 ** 3) };

afterEach(async () => { await cancelRealtimeInstall(); });

it('locks the Sophon inference wheels with a release cutoff and excludes local audio dependencies', async () => {
  const lock = await readFile(new URL('../../../scripts/ml/requirements/requirements-sophon-mlx.lock.txt', import.meta.url), 'utf8');
  const packages = [...lock.matchAll(/^([\w-]+)==/gm)].map(([, name]) => name);
  expect(packages).toEqual(expect.arrayContaining(['mlx-audio', 'scipy']));
  expect(lock).toMatch(/^#\s+CUTOFF=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\b/m);
  expect(lock).toMatch(/^#\s+.*--exclude-newer "\$CUTOFF"/m);
  for (const name of ['sounddevice', 'miniaudio', 'cffi', 'pycparser']) {
    expect(packages).not.toContain(name);
  }
});

it('pins an explicit data-only manifest for both supported sizes', () => {
  const small = SOPHON_MODELS['4B'];
  const large = SOPHON_MODELS['32B'];
  expect(small.files.filter(file => file.startsWith('thinker_mlx/model-'))).toHaveLength(0);
  expect(small.files).toContain('thinker_mlx/model.safetensors');
  expect(large.files.filter(file => file.startsWith('thinker_mlx/model-'))).toHaveLength(16);
  for (const model of [small, large]) {
    expect(model.revision).toMatch(/^[a-f0-9]{40}$/);
    expect(model.files.every(file => !file.endsWith('.py') && !file.split('/').includes('..'))).toBe(true);
    const args = sophonDownloadArgs(model, '/test/weights');
    expect(args).toEqual(expect.arrayContaining(['--revision', model.revision, '--local-dir', '/test/weights']));
    expect(args.filter(arg => arg === '--only')).toHaveLength(model.files.length);
  }
});

it('checks the selected size and host before dispatching', async () => {
  const perform = vi.fn();
  const home = tempPath();
  expect(() => startRealtimeInstall({ home, size: '4B' }, { host: { ...host, apple: false }, perform })).toThrow('Apple Silicon');
  expect(() => startRealtimeInstall({ home, size: '32B' }, { host: { ...host, memory: 24 * (1024 ** 3) }, perform })).toThrow('32 GiB');
  expect(perform).not.toHaveBeenCalled();
});

it('keeps progress machine-side, does not start twice, and reports canceled', async () => {
  const settings = { size: '4B', home: tempPath() };
  const perform = vi.fn((_target, { signal, report }) => new Promise((_, reject) => {
    signal.throwIfAborted();
    report('Downloading file 1 of 10…', 18);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  expect(startRealtimeInstall(settings, { host, perform })).toMatchObject({ busy: true, phase: 'installing' });
  await vi.waitFor(() => expect(realtimeInstallStatus(settings)).toMatchObject({ phase: 'installing', percent: 18 }));
  expect(startRealtimeInstall(settings, { host, perform })).toMatchObject({ percent: 18 });
  expect(() => startRealtimeInstall({ ...settings, size: '32B' }, { host, perform })).toThrow('already running');
  expect(perform).toHaveBeenCalledTimes(1);
  expect(perform.mock.calls[0][0]).toMatchObject({ size: '4B' });
  await cancelRealtimeInstall();
  expect(realtimeInstallStatus(settings)).toMatchObject({ busy: false, phase: 'canceled' });
});
