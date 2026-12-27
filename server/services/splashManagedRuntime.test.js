import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assessDownloadPreflight } from '../lib/downloadPreflight.js';
import * as fileCore from '../lib/fileCore.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { SPLASH_MODEL, SPLASH_ORIGIN } from '../lib/splashRuntime.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import {
  installPinnedSplash, probeSplashEndpoint, readPreparedSplashModels, recordPreparedModel, splashLaunchArgs, readInstalledSplashVersion, splashRoot, SPLASH_VERSION, supportsManagedSplash,
} from './splashManagedRuntime.js';

let dataRoot;
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => dataRoot }));
vi.mock('../lib/downloadPreflight.js', async (original) => ({
  ...await original(),
  assessDownloadPreflight: vi.fn(),
}));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: vi.fn() }));

const asset = `splash-${SPLASH_VERSION}-arm64-macos26`;
const marker = () => join(splashRoot(), 'active-version');
const previousVersion = '1.0.0';
const previousRelease = () => join(splashRoot(), `runtime-${previousVersion}`);

async function writeRelease(directory) {
  const python = join(directory, 'python', 'bin', 'python3');
  const launcher = join(directory, 'install', 'launcher.py');
  await Promise.all([
    mkdir(dirname(python), { recursive: true }),
    mkdir(dirname(launcher), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(python, 'fixture executable', { mode: 0o755 }),
    writeFile(launcher, 'fixture launcher'),
  ]);
}

async function seedPreviousRelease() {
  await writeRelease(previousRelease());
  await writeFile(marker(), `${previousVersion}\n`);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Splash platform support', () => {
  it.each([
    ['darwin', 'arm64', '26.3', 'Apple M3', false],
    ['darwin', 'arm64', '26.4', 'Apple M1 Max', false],
    ['darwin', 'arm64', '26.4', 'Apple M2 Ultra', false],
    ['darwin', 'arm64', '26.4', 'Apple M3', true],
    ['darwin', 'arm64', '27.0', 'Apple M5 Max', true],
    ['darwin', 'x64', '26.4', 'Intel', false],
    ['linux', 'arm64', '26.4', 'Apple M3', false],
  ])('%s %s %s with %s has support=%s', async (platform, arch, macVersion, cpuModel, supported) => {
    await expect(supportsManagedSplash({ platform, arch, macVersion, cpuModel })).resolves.toBe(supported);
  });
});

describe('Splash installation', () => {
  beforeEach(() => {
    dataRoot = createTempDataRoot('portos-splash-runtime-test-');
    assessDownloadPreflight.mockReset().mockResolvedValue({ verdict: 'ok' });
    runStreamingCommand.mockReset();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('fixture archive')));
  });

  afterEach(async () => {
    await rm(dataRoot, { recursive: true, force: true });
  });

  it('recognizes only a valid selected release with its runtime files present', async () => {
    await expect(readInstalledSplashVersion()).resolves.toBeNull();
    await seedPreviousRelease();
    await expect(readInstalledSplashVersion()).resolves.toBe(previousVersion);
    await rm(join(previousRelease(), 'install', 'launcher.py'));
    await expect(readInstalledSplashVersion()).resolves.toBeNull();
    await writeRelease(previousRelease());
    await writeFile(marker(), 'invalid version\n');
    await expect(readInstalledSplashVersion()).resolves.toBeNull();
  });

  it('rejects a SHA-256 mismatch before extraction, preserves the active release, and cleans staging', async () => {
    await seedPreviousRelease();
    await expect(installPinnedSplash({ previousVersion, emit: vi.fn() })).rejects.toMatchObject({
      code: 'DOWNLOAD_HASH_MISMATCH',
    });
    expect(runStreamingCommand).not.toHaveBeenCalled();
    await expect(readInstalledSplashVersion()).resolves.toBe(previousVersion);
    expect((await readdir(splashRoot())).sort()).toEqual(['active-version', 'home', `runtime-${previousVersion}`]);
  });

  it.each([true, false])('keeps the previous release selected until preparation succeeds (success=%s)', async (success) => {
    await seedPreviousRelease();
    // Model the official digest for the fixture archive so the real download
    // helper can pass verification without fetching the vendor's release.
    vi.spyOn(fileCore, 'sha256File').mockResolvedValue('96a41123b4618e9023dbea8360a407200884be4b99f16c18652344a395a8bfe3');
    runStreamingCommand
      .mockImplementationOnce(async (_command, _args, _onLine, { cwd }) => {
        await writeRelease(join(cwd, asset));
        return { success: true };
      })
      .mockResolvedValueOnce({ success: true })
      .mockImplementationOnce(async (_command, _args, onLine) => {
        await expect(readInstalledSplashVersion()).resolves.toBe(previousVersion);
        onLine('unstructured progress');
        const frame = { event: 'download', total: 100 };
        for (const done of [0, 10, 19, 9, 25, 110]) onLine(JSON.stringify({ ...frame, done }));
        onLine(JSON.stringify({ ...frame, done: 15, repo: 'incoai/Inkling-2-Mini-DFlash2' }));
        onLine(JSON.stringify({ ...frame, done: 30, total: 0 }));
        return { success };
      });
    const emit = vi.fn();
    const pending = installPinnedSplash({ previousVersion, emit });
    if (success) {
      await pending;
    } else {
      await expect(pending).rejects.toMatchObject({ code: 'SPLASH_INSTALL_FAILED' });
    }
    const selected = success ? SPLASH_VERSION : previousVersion;
    await expect(readInstalledSplashVersion()).resolves.toBe(selected);
    expect((await readdir(splashRoot())).sort()).toEqual(['active-version', 'home', `runtime-${selected}`]);
    expect(emit.mock.calls.map(([message]) => message).filter((message) => message.startsWith('Downloading Inkling'))).toEqual([
      'Downloading Inkling 2 Mini model: 0%',
      'Downloading Inkling 2 Mini model: 10%',
      'Downloading Inkling 2 Mini model: 20%',
      'Downloading Inkling 2 Mini model: 100%',
      'Downloading Inkling 2 Mini drafter: 10%',
    ]);
  });

  it('serializes concurrent recordPreparedModel calls so both model IDs are retained', async () => {
    const dir = join(splashRoot(), `runtime-${SPLASH_VERSION}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'portos-prepared-models.json'), '{"models":[],"vision":true}\n');
    await Promise.all([
      recordPreparedModel(SPLASH_VERSION, 'inkling2-mini'),
      recordPreparedModel(SPLASH_VERSION, 'qwen4-35b-a3b'),
    ]);
    await expect(readPreparedSplashModels(SPLASH_VERSION)).resolves.toEqual(['inkling2-mini', 'qwen4-35b-a3b']);
  });

  it('allows concurrent preparations of different models while rejecting same-model preparation with HTTP 409 SPLASH_CONFLICT', async () => {
    await writeRelease(join(splashRoot(), `runtime-${SPLASH_VERSION}`));
    await writeFile(marker(), `${SPLASH_VERSION}\n`);
    const qwenGate = Promise.withResolvers();
    runStreamingCommand.mockImplementation(async (_command, args) => {
      if (args.includes('prepare') && args.includes('unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M')) {
        await qwenGate.promise;
      }
      return { success: true };
    });

    const preparingQwen = installPinnedSplash({ previousVersion: SPLASH_VERSION, modelId: 'qwen4-35b-a3b', emit: vi.fn() });
    try {
      await vi.waitFor(() => {
        expect(runStreamingCommand).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['prepare', 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M']), expect.any(Function), expect.any(Object));
      });
      // Same model ID rejects with 409 SPLASH_CONFLICT.
      await expect(installPinnedSplash({ previousVersion: SPLASH_VERSION, modelId: 'qwen4-35b-a3b', emit: vi.fn() }))
        .rejects.toMatchObject({ status: 409, code: 'SPLASH_CONFLICT' });
      // Distinct model ID completes concurrently.
      await expect(installPinnedSplash({ previousVersion: SPLASH_VERSION, modelId: 'inkling2-mini', emit: vi.fn() }))
        .resolves.toBeUndefined();
    } finally {
      qwenGate.resolve();
      await preparingQwen;
    }
    await expect(readPreparedSplashModels(SPLASH_VERSION)).resolves.toEqual(['inkling2-mini', 'qwen4-35b-a3b']);
  });
});

describe('Splash model table', () => {
  it('launches only reviewed models at their pinned revisions with vision enabled and refuses anything unlisted', () => {
    const args = splashLaunchArgs(SPLASH_VERSION, 'qwen4-35b-a3b', 65536, 8001);
    expect(args).toEqual(expect.arrayContaining([
      '--model', 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M', '--revision', '85a51187d937d87d799be9a10fa30732ee31432c',
      '--served-model-name', 'qwen4-35b-a3b', '--offline', '--persistent-cache',
    ]));
    expect(args).not.toContain('--language-only');
    expect(() => splashLaunchArgs(SPLASH_VERSION, 'example/unlisted', 65536, 8001)).toThrow('Choose a supported Splash model');
  });

  it('requires re-preparing models that were previously prepared without vision', async () => {
    dataRoot = await createTempDataRoot('portos-splash-runtime-test-');
    try {
      const dir = join(splashRoot(), `runtime-${SPLASH_VERSION}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'portos-prepared-models.json'), '{"models":["inkling2-mini"]}\n');
      await expect(readPreparedSplashModels(SPLASH_VERSION)).resolves.toEqual([]);
      await writeFile(join(dir, 'portos-prepared-models.json'), '{"models":["inkling2-mini"],"vision":true}\n');
      await expect(readPreparedSplashModels(SPLASH_VERSION)).resolves.toEqual(['inkling2-mini']);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it('launches Glimmer with pinned target and drafter on the requested loopback port', () => {
    expect(splashLaunchArgs(SPLASH_VERSION, 'muse-glimmer-1.5-30b', 131072, 18051)).toEqual(expect.arrayContaining([
      '--model', 'meta-models/Muse-Glimmer-1.5-30B-GGUF:INT4-Q4_K',
      '--revision', '916bf4e6737f6e99751310a7d4c569f21da516aa',
      '--draft-revision', 'f8417c127ef82fd30337acd210ea2a89c9f9f65c',
      '--host', '127.0.0.1', '--port', '18051', '--offline',
    ]));
  });

  it('pins the reviewed 1.9.0 release', () => {
    expect(SPLASH_VERSION).toBe('1.9.0');
  });

  it('refuses an unlisted model before downloading anything', async () => {
    await expect(installPinnedSplash({ previousVersion: null, modelId: 'example/unlisted', emit: vi.fn() }))
      .rejects.toMatchObject({ code: 'SPLASH_INVALID_MODEL' });
    await expect(readPreparedSplashModels('not a version')).resolves.toEqual([]);
  });
});

describe('Splash endpoint probing', () => {
  const ready = () => Response.json({ status: 'ready' });

  it('reports recovering service without consulting the model listing', async () => {
    const fetchProbe = vi.fn().mockResolvedValue(Response.json({ status: 'unavailable' }, { status: 503 }));
    vi.stubGlobal('fetch', fetchProbe);
    await expect(probeSplashEndpoint()).resolves.toEqual({ state: 'not-ready' });
    expect(fetchProbe).toHaveBeenCalledExactlyOnceWith(`${SPLASH_ORIGIN}/ready`, expect.objectContaining({ redirect: 'error' }));
  });

  it('ignores models owned by another runtime', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(ready()).mockResolvedValueOnce(Response.json({
      data: [{ id: SPLASH_MODEL, owned_by: 'other-runtime' }],
    })));
    await expect(probeSplashEndpoint()).resolves.toEqual({ state: 'unrecognized' });
  });

  it.each([
    [{ max_model_len: 65536, context_length: 32768 }, 65536],
    [{ max_model_len: -1, context_length: 32768 }, 32768],
  ])('prefers the pinned model and reads its valid context window (%j)', async (fields, servedContextWindow) => {
    const fetchProbe = vi.fn().mockResolvedValueOnce(ready()).mockResolvedValueOnce(Response.json({
      data: [
        { id: 'alternate-splash-model', owned_by: 'splash' },
        { id: SPLASH_MODEL, owned_by: 'splash', ...fields },
      ],
    }));
    vi.stubGlobal('fetch', fetchProbe);
    await expect(probeSplashEndpoint()).resolves.toEqual({ state: 'external', model: SPLASH_MODEL, servedContextWindow });
    expect(fetchProbe).toHaveBeenNthCalledWith(2, `${SPLASH_ORIGIN}/v1/models`, expect.objectContaining({ redirect: 'error' }));
  });

  it('stops probing when Fetch refuses a redirect at /ready', async () => {
    const fetchProbe = vi.fn().mockImplementation(async (_url, options) => {
      if (options.redirect === 'error') throw new TypeError('unexpected redirect');
      return ready();
    });
    vi.stubGlobal('fetch', fetchProbe);
    await expect(probeSplashEndpoint()).resolves.toEqual({ state: 'missing' });
    expect(fetchProbe).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ vision: true, input_modalities: ['text', 'image'] }, true],
    [{ vision: false, input_modalities: ['text'] }, false],
    [{ input_modalities: ['text', 'image'] }, true],
    [{ input_modalities: ['text'] }, false],
  ])('reports Splash model vision capability from /v1/models (%j)', async (fields, vision) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(ready()).mockResolvedValueOnce(Response.json({
      data: [{ id: SPLASH_MODEL, owned_by: 'splash', ...fields }],
    })));
    await expect(probeSplashEndpoint()).resolves.toEqual({ state: 'external', model: SPLASH_MODEL, vision });
  });
});
