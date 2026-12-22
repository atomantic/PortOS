import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../socketIo.js', () => ({ emitToOperators: vi.fn() }));
vi.mock('../llamaServerAutoStart.js', () => ({ setLlamaServerAutoStart: vi.fn() }));
vi.mock('../llamaServerManager.js', () => ({
  getLlamaServerStatus: vi.fn(),
  startLlamaServer: vi.fn(),
  stopLlamaServer: vi.fn(),
}));

import { emitToOperators } from '../socketIo.js';
import { getLlamaServerStatus, startLlamaServer as managedStartLlamaServer } from '../llamaServerManager.js';
import { setLlamaServerAutoStart } from '../llamaServerAutoStart.js';
import { sha256File } from '../../lib/fileCore.js';
import { LOCK_PROFILES } from '../../lib/pythonLockProfiles.js';
import { CONVERSATIONAL_GEMMA } from '../../lib/voice/modelCatalog.js';
import {
  CONVERSATIONAL_GEMMA_CTX_SIZE,
  _resetConversationalGemmaSetupForTests,
  cancelConversationalGemmaSetup,
  getConversationalGemmaSetupStatus,
  startConversationalGemmaSetup,
} from './conversationalGemmaSetup.js';

describe('conversationalGemmaSetup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetConversationalGemmaSetupForTests();
  });

  afterEach(() => {
    _resetConversationalGemmaSetupForTests();
  });

  it('reports local disk and llama-server binary readiness without network probes', async () => {
    const status = await getConversationalGemmaSetupStatus({
      supported: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
      readGgufStat: vi.fn().mockResolvedValue({ size: 33_000_000_000 }),
      getHfToken: vi.fn().mockResolvedValue('hf_test'),
    });

    expect(status).toMatchObject({
      supported: true,
      llamaInstalled: true,
      ggufExists: true,
      ggufSizeBytes: 33_000_000_000,
      hasHfToken: true,
      phase: 'idle',
      running: false,
    });
  });

  it('starts llama-server, enables provider, and selects Voice LLM when GGUF is already on disk', async () => {
    const startLlamaServer = vi.fn().mockResolvedValue({ running: true });
    const updateProvider = vi.fn().mockResolvedValue({});
    const updateVoiceConfig = vi.fn().mockResolvedValue({});

    const status = await startConversationalGemmaSetup({
      supported: true,
      awaitCompletion: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
      readGgufStat: vi.fn().mockResolvedValue({ size: 33_000_000_000 }),
      getHfToken: vi.fn().mockResolvedValue(null),
      llamaInstallMod: {
        resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
        installLlamaServer: vi.fn(),
      },
      llamaLifecycleMod: {
        getLlamaServerStatus: vi.fn().mockResolvedValue({ running: false }),
        startLlamaServer,
        stopLlamaServer: vi.fn(),
      },
      providersMod: {
        getProviderById: vi.fn().mockResolvedValue({
          id: 'llama-server',
          endpoint: 'http://127.0.0.1:5568/v1',
          models: [],
          enabled: false,
        }),
        updateProvider,
        createProvider: vi.fn(),
      },
      voiceConfigMod: { updateVoiceConfig },
    });

    expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({
      model: CONVERSATIONAL_GEMMA.localGgufPath,
      alias: CONVERSATIONAL_GEMMA.id,
      specType: 'none',
      ctxSize: CONVERSATIONAL_GEMMA_CTX_SIZE,
    }));
    expect(updateProvider).toHaveBeenCalledWith('llama-server', expect.objectContaining({
      enabled: true,
      models: [CONVERSATIONAL_GEMMA.id],
      defaultModel: CONVERSATIONAL_GEMMA.id,
    }));
    expect(updateVoiceConfig).toHaveBeenCalledWith({
      llm: { provider: 'llama-server', model: CONVERSATIONAL_GEMMA.id },
    });
    expect(status.phase).toBe('ready');
    expect(emitToOperators).toHaveBeenCalledWith('voice:conversationalGemma:changed');
  });

  it.each([
    [4096, true],
    [CONVERSATIONAL_GEMMA_CTX_SIZE, false],
  ])('relaunches a managed server serving Conversational Gemma with ctxSize %i: %s', async (ctxSize, relaunch) => {
    const startLlamaServer = vi.fn().mockResolvedValue({ running: true });
    const stopLlamaServer = vi.fn().mockResolvedValue({});
    const status = await startConversationalGemmaSetup({
      supported: true,
      awaitCompletion: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
      readGgufStat: vi.fn().mockResolvedValue({ size: 33_000_000_000 }),
      getHfToken: vi.fn().mockResolvedValue(null),
      llamaInstallMod: {
        resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
        installLlamaServer: vi.fn(),
      },
      llamaLifecycleMod: {
        getLlamaServerStatus: vi.fn().mockResolvedValue({
          running: true,
          managed: true,
          config: { alias: CONVERSATIONAL_GEMMA.id, ctxSize },
        }),
        startLlamaServer,
        stopLlamaServer,
      },
      providersMod: {
        getProviderById: vi.fn().mockResolvedValue({ id: 'llama-server', endpoint: 'http://127.0.0.1:5568/v1', models: [], enabled: false }),
        updateProvider: vi.fn().mockResolvedValue({}),
        createProvider: vi.fn(),
      },
      voiceConfigMod: { updateVoiceConfig: vi.fn().mockResolvedValue({}) },
    });

    expect(status.phase).toBe('ready');
    expect(stopLlamaServer).toHaveBeenCalledTimes(relaunch ? 1 : 0);
    expect(startLlamaServer).toHaveBeenCalledTimes(relaunch ? 1 : 0);
    if (relaunch) {
      expect(startLlamaServer).toHaveBeenCalledWith(expect.objectContaining({ ctxSize: CONVERSATIONAL_GEMMA_CTX_SIZE }));
    }
  });

  it('installs llama.cpp and surfaces token-required cleanly when GGUF and HF token are missing', async () => {
    const installLlamaServer = vi.fn().mockResolvedValue({});
    const status = await startConversationalGemmaSetup({
      supported: true,
      awaitCompletion: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue(null),
      readGgufStat: vi.fn().mockResolvedValue(null),
      getHfToken: vi.fn().mockResolvedValue(null),
      checkAccess: vi.fn().mockResolvedValue({ status: 'token-required' }),
      llamaInstallMod: {
        resolveLlamaServerBinary: vi.fn().mockReturnValue(null),
        installLlamaServer,
      },
      llamaLifecycleMod: {
        getLlamaServerStatus: vi.fn(),
        startLlamaServer: vi.fn(),
        stopLlamaServer: vi.fn(),
      },
    });

    expect(installLlamaServer).toHaveBeenCalledTimes(1);
    expect(status.phase).toBe('failed');
    expect(status.accessStatus).toBe('token-required');
  });

  it('installs, converts, launches, and selects Conversational Gemma end-to-end', async () => {
    const convertModel = vi.fn().mockImplementation(async ({ onProgress }) => {
      onProgress({ phase: 'downloading', detail: 'Downloading…', percent: 40 });
      onProgress({ phase: 'converting', detail: 'Converting…', percent: 80 });
    });
    const createProvider = vi.fn().mockResolvedValue({});
    const updateVoiceConfig = vi.fn().mockResolvedValue({});
    const startLlamaServer = vi.fn().mockResolvedValue({ running: true });

    const status = await startConversationalGemmaSetup({
      supported: true,
      awaitCompletion: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
      readGgufStat: vi.fn().mockResolvedValue(null),
      getHfToken: vi.fn().mockResolvedValue('hf_secret'),
      checkAccess: vi.fn().mockResolvedValue({ status: 'ready' }),
      convertModel,
      llamaInstallMod: {
        resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
        installLlamaServer: vi.fn(),
      },
      llamaLifecycleMod: {
        getLlamaServerStatus: vi.fn().mockResolvedValue({ running: false }),
        startLlamaServer,
        stopLlamaServer: vi.fn(),
      },
      providersMod: {
        getProviderById: vi.fn().mockResolvedValue(null),
        createProvider,
        updateProvider: vi.fn(),
      },
      voiceConfigMod: { updateVoiceConfig },
    });

    expect(convertModel).toHaveBeenCalledTimes(1);
    expect(startLlamaServer).toHaveBeenCalledTimes(1);
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({
      id: 'llama-server',
      enabled: true,
      models: [CONVERSATIONAL_GEMMA.id],
    }));
    expect(updateVoiceConfig).toHaveBeenCalledWith({
      llm: { provider: 'llama-server', model: CONVERSATIONAL_GEMMA.id },
    });
    expect(status.phase).toBe('ready');
  });

  describe('converter preparation before checkpoint download', () => {
    let converterRoot;
    let deps;
    let steps;
    let marker;
    let downloadArchive;
    let runCommand;

    beforeEach(async () => {
      converterRoot = await mkdtemp(join(tmpdir(), 'portos-gemma-converter-'));
      marker = join(converterRoot, 'installed.txt');
      steps = [];
      downloadArchive = vi.fn(async () => { steps.push('verified archive'); });
      runCommand = vi.fn(async (_bin, args, { env }) => {
        if (args.includes('--help')) {
          expect(env.HF_TOKEN).toBeUndefined();
          expect(env.HF_HUB_OFFLINE).toBe('1');
          expect(env.USE_HUB_KERNELS).toBe('NO');
          steps.push('help');
        } else if (args.includes('--repo')) {
          expect(env.HF_TOKEN).toBe('hf_test');
          expect(env.USE_HUB_KERNELS).toBe('NO');
          steps.push('checkpoint');
        } else if (args.includes('sync')) {
          expect(args).toEqual(expect.arrayContaining([
            '--require-hashes', '--only-binary', ':all:', LOCK_PROFILES['conversational-gemma-converter'].lockFile,
          ]));
          steps.push('locked sync');
        } else if (args.includes('--strip-components')) {
          steps.push('extract');
        } else if (args.includes('venv')) {
          steps.push('venv');
        } else {
          throw new Error('Unexpected setup command');
        }
      });
      const resolveLlamaServerBinary = vi.fn().mockReturnValue('/example/llama-server');
      deps = {
        supported: true,
        awaitCompletion: true,
        resolveLlamaServerBinary,
        readGgufStat: vi.fn().mockResolvedValue(null),
        getHfToken: vi.fn().mockResolvedValue('hf_test'),
        checkAccess: vi.fn().mockResolvedValue({ status: 'ready' }),
        llamaInstallMod: { resolveLlamaServerBinary },
        llamaLifecycleMod: {
          getLlamaServerStatus: vi.fn().mockResolvedValue({ running: false }),
          startLlamaServer: vi.fn(),
        },
        providersMod: {
          getProviderById: vi.fn().mockResolvedValue(null),
          createProvider: vi.fn(),
        },
        voiceConfigMod: { updateVoiceConfig: vi.fn() },
        converterRoot,
        converterRuntime: {
          downloadArchive,
          installPinnedAppleUv: vi.fn(async () => {
            steps.push('pinned uv');
            return join(converterRoot, 'uv');
          }),
        },
        runCommand,
      };
    });

    afterEach(async () => { await rm(converterRoot, { recursive: true, force: true }); });

    it('replaces an unmarked checkout and venv, verifying source and wheels before downloading weights', async () => {
      const legacyFiles = [
        join(converterRoot, 'llama.cpp', 'convert_hf_to_gguf.py'),
        join(converterRoot, 'venv', 'bin', 'python3'),
      ];
      await mkdir(join(converterRoot, 'llama.cpp'));
      await mkdir(join(converterRoot, 'venv', 'bin'), { recursive: true });
      for (const file of legacyFiles) await writeFile(file, 'legacy');

      expect((await startConversationalGemmaSetup(deps)).phase).toBe('ready');
      expect(steps).toEqual(['verified archive', 'extract', 'pinned uv', 'venv', 'locked sync', 'help', 'checkpoint']);
      const [archive] = downloadArchive.mock.calls[0];
      const commit = archive.url.split('/').at(-1);
      expect(archive.url).toMatch(/^https:\/\/codeload\.github\.com\/ggml-org\/llama\.cpp\/tar\.gz\/[a-f0-9]{40}$/);
      expect(archive.expectedHash).toMatch(/^[a-f0-9]{64}$/);
      expect(runCommand).toHaveBeenNthCalledWith(1, '/usr/bin/tar', expect.arrayContaining([
        `llama.cpp-${commit}/convert_hf_to_gguf.py`, `llama.cpp-${commit}/conversion`, `llama.cpp-${commit}/gguf-py`,
      ]), expect.anything());
      for (const file of legacyFiles) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      const digest = await sha256File(LOCK_PROFILES['conversational-gemma-converter'].lockFile);
      expect(await readFile(marker, 'utf8')).toBe(`${commit}\n${digest}\n`);

      steps.length = 0;
      expect((await startConversationalGemmaSetup(deps)).phase).toBe('ready');
      expect(steps).toEqual(['help', 'checkpoint']);
    });

    it('does not publish an install marker or start the checkpoint download when the probe fails', async () => {
      const run = runCommand.getMockImplementation();
      runCommand.mockImplementation(async (bin, args, options) => {
        if (args.includes('--help')) throw new Error(options.message);
        await run(bin, args, options);
      });

      const status = await startConversationalGemmaSetup(deps);
      expect(status).toMatchObject({ phase: 'failed', error: expect.stringContaining('readiness check') });
      expect(steps).toEqual(['verified archive', 'extract', 'pinned uv', 'venv', 'locked sync']);
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not unpack or run anything after archive verification rejects', async () => {
      downloadArchive.mockRejectedValue(new Error('Pinned converter failed SHA-256 verification'));

      expect(await startConversationalGemmaSetup(deps)).toMatchObject({
        phase: 'failed', error: expect.stringContaining('SHA-256 verification'),
      });
      expect(runCommand).not.toHaveBeenCalled();
      expect(deps.converterRuntime.installPinnedAppleUv).not.toHaveBeenCalled();
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('launches llama-server through the serialized manager when no lifecycle double is injected', async () => {
    getLlamaServerStatus.mockResolvedValue({ running: false });
    managedStartLlamaServer.mockResolvedValue({ running: true });

    const status = await startConversationalGemmaSetup({
      supported: true,
      awaitCompletion: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
      readGgufStat: vi.fn().mockResolvedValue({ size: 33_000_000_000 }),
      getHfToken: vi.fn().mockResolvedValue(null),
      llamaInstallMod: {
        resolveLlamaServerBinary: vi.fn().mockReturnValue('/opt/homebrew/bin/llama-server'),
        installLlamaServer: vi.fn(),
      },
      providersMod: {
        getProviderById: vi.fn().mockResolvedValue(null),
        createProvider: vi.fn().mockResolvedValue({}),
        updateProvider: vi.fn(),
      },
      voiceConfigMod: { updateVoiceConfig: vi.fn().mockResolvedValue({}) },
    });

    expect(managedStartLlamaServer).toHaveBeenCalledWith(expect.objectContaining({ alias: CONVERSATIONAL_GEMMA.id }));
    expect(setLlamaServerAutoStart).toHaveBeenCalledWith(true);
    expect(status.phase).toBe('ready');
  });

  it('cancels safely when idle', async () => {
    const status = await cancelConversationalGemmaSetup({
      supported: true,
      resolveLlamaServerBinary: vi.fn().mockReturnValue(null),
      readGgufStat: vi.fn().mockResolvedValue(null),
      getHfToken: vi.fn().mockResolvedValue(null),
    });
    expect(status.phase).toBe('idle');
  });
});
