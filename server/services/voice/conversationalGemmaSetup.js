/**
 * One-click local llama.cpp + Conversational Gemma 4 31B setup orchestrator.
 *
 * Automates the full Apple Silicon setup directly from the Voice UI:
 *   1. Install `llama.cpp` if `llama-server` is missing on PATH.
 *   2. If `~/.portos/models/Conversational-Gemma-4-31B-Q8_0.gguf` is absent,
 *      verify gated Hugging Face access, prepare an isolated `uv` converter
 *      environment, download the pinned checkpoint with the user's HF token,
 *      and convert it locally to Q8_0 GGUF.
 *   3. Start `llama-server` with the Conversational Gemma preset.
 *   4. Enable the `llama-server` API provider and select Conversational Gemma
 *      as the active Voice Brain LLM.
 *   5. Turn on Start with PortOS so the server comes back after a restart.
 */

import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, sha256File } from '../../lib/fileCore.js';
import { ensureLockedVenv } from '../../lib/lockedPythonEnv.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { PATHS } from '../../lib/paths.js';
import { PORTS } from '../../lib/ports.js';
import { LOCK_PROFILES } from '../../lib/pythonLockProfiles.js';
import { createRuntimeInstallJob, runInstallStep, scrubbedInstallEnv } from '../../lib/runtimeInstallJob.js';
import { resolveSpecModelPath } from '../../lib/specDecodePresets.js';
import { CONVERSATIONAL_GEMMA } from '../../lib/voice/modelCatalog.js';
import { getHfToken } from '../hfToken.js';
import { emitToOperators } from '../socketIo.js';
import { checkConversationalGemmaAccess } from './conversationalGemmaAccess.js';

// A Voice turn carries the persona prompt (~1.3k tokens), the intent-gated tool
// schemas (up to ~1k), and the last 24 history messages. 4096 overflowed after
// roughly a dozen turns and llama-server rejected the request outright.
export const CONVERSATIONAL_GEMMA_CTX_SIZE = 16384;

const CONVERTER_ROOT = join(PATHS.data, 'cache', 'conversational-gemma-converter');
const CONVERTER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'convert_conversational_gemma.py');
const LLAMA_CPP_COMMIT = '7d58ebd90fb169f49ef5c55c953ef8c8e1413096';
const LLAMA_CPP_ARCHIVE_SHA256 = 'd6fcbd0e3e268563fcf7068776fdb1a49b7d33661b0f47813693e7054343f215';
const CONVERTER_LOCK = LOCK_PROFILES['conversational-gemma-converter'].lockFile;

const ACTIVE_PHASES = new Set([
  'checking-access',
  'installing-llama',
  'preparing-converter',
  'downloading',
  'converting',
  'starting',
]);

const IDLE_STATE = { phase: 'idle', detail: '', percent: null, error: '', accessStatus: null };
let state = IDLE_STATE;

function publish(patch) {
  state = { ...state, ...patch };
  emitToOperators('voice:conversationalGemma:changed');
}

const CANCELLED = { phase: 'idle', detail: 'Setup cancelled.', percent: null, error: '' };
// The pipeline publishes its own phases, including `ready` and an access-check `failed`;
// the job adds reported progress and settles a cancelled or thrown run.
const job = createRuntimeInstallJob({
  name: 'Conversational Gemma',
  errorCode: 'CONVERSATIONAL_GEMMA_SETUP_FAILED',
  onProgress: ({ state: outcome, error, detail, percent }) => {
    if (outcome === 'running' && detail) publish({ detail, percent });
    if (outcome === 'cancelled') publish(CANCELLED);
    if (outcome === 'failed') {
      const message = error?.message || 'Conversational Gemma setup failed.';
      publish({ phase: 'failed', detail: message, error: message, percent: null });
    }
  },
});

async function readGgufStat() {
  const stats = await stat(resolveSpecModelPath(CONVERSATIONAL_GEMMA.localGgufPath)).catch(() => null);
  return stats?.isFile() && stats.size > 0 ? stats : null;
}

export async function getConversationalGemmaSetupStatus(deps = {}) {
  const resolveBinary = deps.resolveLlamaServerBinary
    || (await import('../llamaServerInstall.js')).resolveLlamaServerBinary;
  const readToken = deps.getHfToken || getHfToken;
  // resolveLlamaServerBinary is a synchronous PATH probe; wrap it so a sync
  // throw (or an async injected double) both degrade to "not installed".
  const [llamaBin, gguf, token] = await Promise.all([
    Promise.resolve().then(resolveBinary).catch(() => null),
    deps.readGgufStat ? deps.readGgufStat() : readGgufStat(),
    readToken().catch(() => null),
  ]);
  const ggufExists = Boolean(gguf);
  return {
    supported: deps.supported ?? isAppleSilicon(),
    llamaInstalled: Boolean(llamaBin),
    ggufExists,
    ggufSizeBytes: gguf?.size ?? null,
    ggufPath: CONVERSATIONAL_GEMMA.localGgufPath,
    hasHfToken: Boolean(token),
    running: ACTIVE_PHASES.has(state.phase),
    ...state,
  };
}

const setupFailure = message => new ServerError(message, { status: 500, code: 'CONVERSATIONAL_GEMMA_SETUP_FAILED' });
const runCmd = (cmd, args, options) => runInstallStep(cmd, args, { timeoutMs: 60 * 60_000, ...options, fail: setupFailure });

async function ensureConverterEnvironment(signal, deps) {
  const root = deps.converterRoot || CONVERTER_ROOT;
  const command = deps.runCommand || runCmd;
  const env = scrubbedInstallEnv({
    UV_CACHE_DIR: join(root, 'uv-cache'),
    UV_PYTHON_INSTALL_DIR: join(root, 'python'),
    // Transformers 5.25 ships `kernels` and by default fetches executable compute kernels from the Hub.
    // Conversion needs none, and only the pinned source and hashed lock may run here.
    USE_HUB_KERNELS: 'NO',
  });
  const venv = join(root, 'venv');
  const python = join(venv, 'bin', 'python3');
  const llamaRepo = join(root, 'llama.cpp');
  const convertScript = join(llamaRepo, 'convert_hf_to_gguf.py');
  const marker = join(root, 'installed.txt');
  const expected = `${LLAMA_CPP_COMMIT}\n${await sha256File(CONVERTER_LOCK, { signal })}\n`;
  const installed = await readFile(marker, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

  if (installed !== expected) {
    const runtime = deps.converterRuntime || await import('../mkserveRuntimeInstall.js');
    const emit = (detail) => publish({ phase: 'preparing-converter', detail, percent: 5 });
    await mkdir(root, { recursive: true, mode: 0o700 });
    await rm(marker, { force: true });
    const archive = join(root, 'llama.cpp.tar.gz');
    await runtime.downloadArchive({
      url: `https://codeload.github.com/ggml-org/llama.cpp/tar.gz/${LLAMA_CPP_COMMIT}`,
      final: archive, expectedHash: LLAMA_CPP_ARCHIVE_SHA256, emit, label: 'pinned llama.cpp converter', signal,
    });

    // Ignore old sparse checkouts and partially installed venvs. The marker is
    // published only after the new source and Python environment pass the probe.
    await rm(llamaRepo, { recursive: true, force: true });
    await rm(venv, { recursive: true, force: true });
    await mkdir(llamaRepo, { mode: 0o700 });
    await command('/usr/bin/tar', [
      '-xzf', archive, '-C', llamaRepo, '--strip-components', '1', '--no-same-owner', '--no-same-permissions',
      ...['convert_hf_to_gguf.py', 'conversion', 'gguf-py'].map((entry) => `llama.cpp-${LLAMA_CPP_COMMIT}/${entry}`),
    ], { cwd: root, env, signal, message: 'Could not unpack the verified llama.cpp converter.' });

    const uv = await runtime.installPinnedAppleUv(root, emit, signal);
    await ensureLockedVenv({
      uv, dir: venv, interpreter: python, python: 'cpython-3.12-macos-aarch64-none', lockFile: CONVERTER_LOCK, signal, cwd: root, env,
      run: command, report: detail => publish({ phase: 'preparing-converter', detail, percent: 8 }),
      messages: {
        venv: 'Could not create isolated Python environment for GGUF conversion.',
        sync: 'Could not install the verified Python conversion dependencies.',
      },
    });
  }

  publish({ phase: 'preparing-converter', detail: 'Checking the llama.cpp GGUF converter…', percent: 9 });
  try {
    await command(python, ['-B', convertScript, '--help'], {
      cwd: root, env: { ...env, HF_HUB_OFFLINE: '1' }, signal, timeoutMs: 60_000,
      message: 'The llama.cpp converter failed its readiness check. Retry setup.',
    });
  } catch (error) {
    if (installed === expected && !signal.aborted) await rm(marker, { force: true });
    throw error;
  }
  if (installed !== expected) await atomicWrite(marker, expected, { mode: 0o600 });
  return { root, python, convertScript, env };
}

async function ensureLlamaProviderAndVoiceConfig(deps = {}) {
  const providersMod = deps.providersMod || await import('../provider/providers.js');
  const voiceConfigMod = deps.voiceConfigMod || await import('./config.js');
  const endpoint = `http://127.0.0.1:${PORTS.LLAMA_SERVER}/v1`;
  const providerId = CONVERSATIONAL_GEMMA.llamaProviderId;
  const existing = await providersMod.getProviderById(providerId).catch(() => null);
  const models = Array.from(new Set([...(existing?.models || []), CONVERSATIONAL_GEMMA.id]));
  if (existing) {
    await providersMod.updateProvider(providerId, {
      enabled: true,
      endpoint: existing.endpoint || endpoint,
      llamaBacked: true,
      models,
      defaultModel: CONVERSATIONAL_GEMMA.id,
    });
  } else {
    await providersMod.createProvider({
      id: providerId,
      name: 'llama.cpp (local)',
      type: 'api',
      endpoint,
      apiKey: '',
      llamaBacked: true,
      models,
      defaultModel: CONVERSATIONAL_GEMMA.id,
      timeout: 300000,
      enabled: true,
      envVars: {},
      secretEnvVars: [],
    });
  }
  await voiceConfigMod.updateVoiceConfig({
    llm: { provider: providerId, model: CONVERSATIONAL_GEMMA.id },
  });
}

async function runSetupPipeline(signal, deps = {}) {
  const llamaInstallMod = deps.llamaInstallMod || await import('../llamaServerInstall.js');
  // The manager, not the lifecycle module: only the manager exports the
  // serialized `startLlamaServer` (the lifecycle module has the unlocked body).
  const llamaLifecycleMod = deps.llamaLifecycleMod || await import('../llamaServerManager.js');

  const llamaBin = await llamaInstallMod.resolveLlamaServerBinary();
  if (!llamaBin) {
    publish({ phase: 'installing-llama', detail: 'Installing llama.cpp…', percent: 2, error: '', accessStatus: null });
    await llamaInstallMod.installLlamaServer();
    signal.throwIfAborted();
  }

  const gguf = await (deps.readGgufStat ? deps.readGgufStat() : readGgufStat());
  if (!gguf) {
    publish({ phase: 'checking-access', detail: 'Checking Hugging Face access to Conversational Gemma 4 31B…', percent: 4, error: '', accessStatus: null });
    const accessCheck = await (deps.checkAccess || checkConversationalGemmaAccess)();
    signal.throwIfAborted();
    if (accessCheck.status !== 'ready') {
      const msg = accessCheck.status === 'token-required'
        ? 'Save a Hugging Face read token with gated-repo access to download Conversational Gemma 4 31B.'
        : 'Accept the Conversational Gemma 4 31B license terms on Hugging Face, then retry setup.';
      publish({ phase: 'failed', detail: msg, error: msg, accessStatus: accessCheck.status, percent: null });
      return;
    }
    publish({ accessStatus: 'ready' });
    const token = await (deps.getHfToken || getHfToken)();
    if (deps.convertModel) {
      await deps.convertModel({ signal, token, onProgress: publish });
    } else {
      const { root, python, convertScript, env } = await ensureConverterEnvironment(signal, deps);
      const command = deps.runCommand || runCmd;
      const outputPath = resolveSpecModelPath(CONVERSATIONAL_GEMMA.localGgufPath);
      const stagingDir = join(resolveSpecModelPath('~/.portos/models'), '.conversational-gemma-staging');
      await command(python, [
        '-uB',
        CONVERTER_SCRIPT,
        '--repo', CONVERSATIONAL_GEMMA.id,
        '--revision', CONVERSATIONAL_GEMMA.revision,
        '--converter', convertScript,
        '--staging', stagingDir,
        '--output', outputPath,
      ], {
        cwd: root,
        env: { ...env, HF_TOKEN: token },
        signal,
        timeoutMs: 2 * 60 * 60_000,
        message: 'Failed to download or convert Conversational Gemma 4 31B to Q8_0 GGUF.',
        onLine: (line) => {
          try {
            const parsed = JSON.parse(line);
            if (parsed?.phase && parsed?.detail) {
              publish({ phase: parsed.phase, detail: parsed.detail, ...(parsed.percent != null ? { percent: parsed.percent } : {}) });
            }
          } catch {
            // Non-JSON diagnostic lines are ignored.
          }
        },
      });
    }
    signal.throwIfAborted();
  }

  publish({ phase: 'starting', detail: 'Starting llama-server with Conversational Gemma 4 31B…', percent: 92 });
  const currentStatus = await llamaLifecycleMod.getLlamaServerStatus().catch(() => null);
  // A managed server launched with a smaller window (an earlier setup) is
  // relaunched so the larger window takes effect.
  const ctxTooSmall = currentStatus?.managed
    && Number(currentStatus?.config?.ctxSize || 0) < CONVERSATIONAL_GEMMA_CTX_SIZE;
  const alreadyServing = currentStatus?.running
    && currentStatus?.config?.alias === CONVERSATIONAL_GEMMA.id
    && !ctxTooSmall;
  if (!alreadyServing) {
    if (currentStatus?.running && currentStatus?.managed) {
      await llamaLifecycleMod.stopLlamaServer();
      signal.throwIfAborted();
    }
    await llamaLifecycleMod.startLlamaServer({
      model: CONVERSATIONAL_GEMMA.localGgufPath,
      alias: CONVERSATIONAL_GEMMA.id,
      specType: 'none',
      ctxSize: CONVERSATIONAL_GEMMA_CTX_SIZE,
      port: PORTS.LLAMA_SERVER,
    });
    signal.throwIfAborted();
  }

  publish({ phase: 'starting', detail: 'Enabling llama.cpp provider and selecting Conversational Gemma for Voice…', percent: 97 });
  await ensureLlamaProviderAndVoiceConfig(deps);
  // The voice brain should survive a reboot or redeploy, so one-click setup
  // also turns on Start with PortOS (the user can switch it off beside the picker).
  const setAutoStart = deps.setLlamaServerAutoStart
    || (await import('../llamaServerAutoStart.js')).setLlamaServerAutoStart;
  await setAutoStart(true);
  publish({
    phase: 'ready',
    detail: 'Conversational Gemma 4 31B is running via llama.cpp and active for Voice.',
    percent: 100,
    error: '',
  });
}

export async function startConversationalGemmaSetup(deps = {}) {
  job.assertCanStart();
  if (!(deps.supported ?? isAppleSilicon())) {
    throw new ServerError('Automated llama.cpp GGUF setup is currently supported on Apple Silicon.', {
      status: 400,
      code: 'CONVERSATIONAL_GEMMA_UNSUPPORTED',
    });
  }
  if (job.status().busy) {
    throw new ServerError('Conversational Gemma setup is already in progress.', {
      status: 409,
      code: 'CONVERSATIONAL_GEMMA_SETUP_BUSY',
    });
  }
  job.start({ steps: deps.perform || (({ signal }) => runSetupPipeline(signal, deps)) });
  publish({ phase: 'checking-access', detail: 'Preparing llama.cpp + Conversational Gemma 4 31B…', percent: 0, error: '', accessStatus: null });

  if (deps.awaitCompletion) await job.settled();
  return getConversationalGemmaSetupStatus(deps);
}

export async function cancelConversationalGemmaSetup(deps = {}) {
  // llama.cpp's own install step is not abortable, so the response does not wait for the run to stop.
  void job.cancel();
  publish(job.status().busy ? CANCELLED : { phase: 'idle', detail: '', percent: null, error: '' });
  return getConversationalGemmaSetupStatus(deps);
}

export function _resetConversationalGemmaSetupForTests() {
  job.resetForTests();
  state = IDLE_STATE;
}
