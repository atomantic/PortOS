/**
 * Qwen3-TTS Isolated Python Runtime Management (#5381).
 *
 * Single source of truth for Qwen3-TTS runtime location, model paths,
 * hardware/readiness probes, and explicit model acquisition.
 *
 * Never runs unprompted model downloads or batch generations at server boot.
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from '../../lib/childProcess.js';
import { ServerError } from '../../lib/errorHandler.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { PATHS } from '../../lib/paths.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { safeChildProcessOptions, withoutServerSecretsEnv, whichFirst } from '../../lib/processEnv.js';

export const QWEN3_TTS_REPO_DIR = join(homedir(), '.portos', 'qwen3-tts');
export const QWEN3_TTS_MODELS_DIR = join(homedir(), '.portos', 'voice', 'models', 'qwen3-tts');
export const QWEN3_TTS_VENV_PYTHON = process.platform === 'win32'
  ? join(QWEN3_TTS_REPO_DIR, '.venv', 'Scripts', 'python.exe')
  : join(QWEN3_TTS_REPO_DIR, '.venv', 'bin', 'python3');
export const QWEN3_TTS_VENV = dirname(dirname(QWEN3_TTS_VENV_PYTHON));
export const QWEN3_TTS_LOCK_MARKER = '.portos-lock-sha256';
export const QWEN3_TTS_RUNNER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'qwen3_tts_runner.py');

export const SUPPORTED_QWEN3_MODELS = Object.freeze([
  {
    id: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign',
    revision: '5ecdb67327fd37bb2e042aab12ff7391903235d3',
    label: 'Qwen3-TTS 1.7B Voice Design',
    description: 'Instruction-controlled natural voice design, synthesis, and streaming',
    sizeGb: 3.5,
    defaultFor: 'voiceDesign',
  },
  {
    id: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base',
    revision: 'fd4b254389122332181a7c3db7f27e918eec64e3',
    label: 'Qwen3-TTS 1.7B Base',
    description: 'Consented rapid voice cloning, full fidelity synthesis, and fine-tuning',
    sizeGb: 3.5,
    defaultFor: 'instantClone',
  },
  {
    id: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
    revision: '5d83992436eae1d760afd27aff78a71d676296fc',
    label: 'Qwen3-TTS 0.6B Base',
    description: 'Lightweight low-latency model optimized for interactive routes',
    sizeGb: 1.2,
    defaultFor: 'interactive',
  },
]);

export const DEFAULT_DESIGN_MODEL = 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign';
export const DEFAULT_CLONE_MODEL = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base';

export function qwen3InstallUnsupportedReason() {
  return !isAppleSilicon() || Number.parseInt(release(), 10) < 23
    ? 'Managed Qwen3-TTS requires an Apple Silicon Mac with macOS 14 or later.'
    : null;
}

export function qwen3ManagedDigest() {
  try {
    const marker = join(QWEN3_TTS_VENV, QWEN3_TTS_LOCK_MARKER);
    if (!lstatSync(QWEN3_TTS_VENV).isDirectory() || !lstatSync(marker).isFile()) return null;
    const digest = readFileSync(marker, 'utf8').trim();
    return /^[a-f0-9]{64}$/.test(digest) ? digest : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Apple Silicon only runs the managed environment. Other hosts retain their manual Python setup. */
export async function resolveQwen3Python() {
  if (isAppleSilicon()) {
    return qwen3ManagedDigest() && existsSync(QWEN3_TTS_VENV_PYTHON) ? QWEN3_TTS_VENV_PYTHON : null;
  }
  if (existsSync(QWEN3_TTS_VENV_PYTHON)) return QWEN3_TTS_VENV_PYTHON;
  return (await whichFirst('python3')) || (await whichFirst('python')) || null;
}

/**
 * Probe runtime health, hardware capabilities, and downloaded model checkpoints.
 */
export async function getQwen3RuntimeStatus(pythonPath, { signal } = {}) {
  // A training caller can probe the exact executable it intends to launch.
  const python = pythonPath === undefined ? await resolveQwen3Python() : pythonPath;
  const venvPresent = Boolean(lstatSync(QWEN3_TTS_VENV, { throwIfNoEntry: false }));

  if (!python) {
    return {
      ok: false,
      installed: false,
      venvPresent,
      pythonPath: null,
      hardware: { device: 'cpu', cuda: false, mps: false, vramGb: null },
      models: {},
      supportedModels: SUPPORTED_QWEN3_MODELS,
      trainingAdapter: null,
      message: isAppleSilicon()
        ? venvPresent ? 'Repair the Qwen3-TTS runtime in Settings → Voice.' : 'Install Qwen3-TTS in Settings → Voice.'
        : 'Python environment not found for Qwen3-TTS runtime',
    };
  }

  try {
    const probeArgs = [...(isAppleSilicon() ? ['-I'] : []), QWEN3_TTS_RUNNER_SCRIPT, '--probe', '--models-dir', QWEN3_TTS_MODELS_DIR];
    const { stdout } = await runRuntime(python, probeArgs, 120000, signal);
    const data = JSON.parse(stdout.trim());

    const modelsState = {};
    for (const model of SUPPORTED_QWEN3_MODELS) {
      const probeModel = data.models?.[model.id];
      modelsState[model.id] = {
        ...model,
        downloaded: Boolean(probeModel?.downloaded),
        path: scrubHomePath(probeModel?.path || null),
      };
    }

    return {
      ok: data.ok === true,
      installed: data.ok === true,
      message: scrubHomePath(data.error || null),
      venvPresent,
      pythonPath: scrubHomePath(python),
      hardware: {
        device: data.device || 'cpu',
        cuda: Boolean(data.cuda_available),
        mps: Boolean(data.mps_available),
        vramGb: data.vram_gb || null,
        torchInstalled: Boolean(data.torch_installed),
      },
      models: modelsState,
      supportedModels: SUPPORTED_QWEN3_MODELS,
      // Training is a separate capability: the runner names its adapter only
      // when one can produce loadable checkpoints (#8857).
      trainingAdapter: typeof data.training_adapter === 'string' && data.training_adapter ? data.training_adapter : null,
    };
  } catch (err) {
    return {
      ok: false,
      installed: false,
      venvPresent,
      pythonPath: scrubHomePath(python),
      hardware: { device: 'cpu', cuda: false, mps: false, vramGb: null },
      models: {},
      supportedModels: SUPPORTED_QWEN3_MODELS,
      trainingAdapter: null,
      error: scrubHomePath(err?.message || 'Qwen3 runtime did not complete'),
    };
  }
}

async function runRuntime(pythonPath, args, timeoutMs, signal) {
  const { code, stdout, stderr, timedOut } = await runQwen3Child(pythonPath, args, { timeoutMs, signal });
  if (timedOut) throw new Error('Qwen3 runtime timed out');
  if (code === 0) return { stdout, stderr };
  // Hub progress may precede the runner's final structured error line.
  let failure = null;
  try { failure = JSON.parse(stderr.trim().split(/\r?\n/).at(-1)); } catch { /* Non-JSON process failure. */ }
  if (['QWEN3_DOWNLOAD_UNAVAILABLE', 'QWEN3_DOWNLOAD_FAILED'].includes(failure?.code)) {
    throw new ServerError(failure.error || 'Qwen3 model download failed', {
      status: failure.code === 'QWEN3_DOWNLOAD_UNAVAILABLE' ? 503 : 502,
      code: failure.code,
    });
  }
  throw new Error(`Qwen3 runtime failed (code ${code}): ${failure?.error || stderr || stdout}`);
}

const CHILD_STOP_GRACE_MS = 1000;

/** Run Python and keep its caller waiting through close or bounded signal escalation. */
export async function runQwen3Child(pythonPath, args, { timeoutMs, signal, input, stdoutLimit = 65536 }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath, args, safeChildProcessOptions({ env: withoutServerSecretsEnv(process.env) }));
    let stdout = '';
    let stderr = '';
    let inputFailed = false;
    let childError;
    let stoppedBy;
    let settled = false;
    let escalationTimer;
    let closeDeadline;

    const collectStdout = (chunk) => { stdout = (stdout + chunk.toString()).slice(-stdoutLimit); };
    const collectStderr = (chunk) => { stderr = (stderr + chunk.toString()).slice(-8192); };
    const onInputError = () => { inputFailed = true; };
    const onError = (error) => {
      childError ??= error;
      if (!child.pid) {
        child.off('error', onError);
        child.stdin?.off('error', onInputError);
        finish(null);
      }
    };
    const onAbort = () => stop('abort');

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(escalationTimer);
      clearTimeout(closeDeadline);
      signal?.removeEventListener('abort', onAbort);
      child.stdout?.off('data', collectStdout);
      child.stderr?.off('data', collectStderr);

      if (stoppedBy === 'abort') reject(signal.reason);
      else if (childError && !stoppedBy) reject(childError);
      else resolve({ code, stdout, stderr, inputFailed, timedOut: stoppedBy === 'timeout' });
    };

    const stop = (reason) => {
      if (stoppedBy) return;
      stoppedBy = reason;
      clearTimeout(timeoutTimer);
      try {
        escalationTimer = killWithEscalation(child, {
          label: 'Qwen3-TTS',
          stillRunning: () => !settled,
          delayMs: CHILD_STOP_GRACE_MS,
        });
      } catch (error) {
        console.error(`❌ Qwen3-TTS child termination failed: ${error.code || error.name}`);
      }
      // Give SIGKILL time to produce close, but don't hang on inherited pipes.
      closeDeadline = setTimeout(() => finish(null), CHILD_STOP_GRACE_MS * 2);
    };

    const timeoutTimer = setTimeout(() => stop('timeout'), timeoutMs);
    child.stdout?.on('data', collectStdout);
    child.stderr?.on('data', collectStderr);
    child.on('error', onError);
    child.once('close', (code) => {
      // Keep error guards until close, even if the bounded stop has already settled.
      child.off('error', onError);
      child.stdin?.off('error', onInputError);
      finish(code);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    if (input !== undefined && !stoppedBy && child.stdin) {
      // An early exit can break the pipe before delivery. Close still collects structured stderr.
      child.stdin.on('error', onInputError);
      child.stdin.end(input);
    }
  });
}
