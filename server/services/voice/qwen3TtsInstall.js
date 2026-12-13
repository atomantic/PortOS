// Installs the hash-locked Qwen3-TTS MLX runtime after an explicit operator action.
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, sha256File } from '../../lib/fileCore.js';
import { ensureLockedVenv } from '../../lib/lockedPythonEnv.js';
import { LOCK_PROFILES } from '../../lib/pythonLockProfiles.js';
import { createRuntimeInstallJob, ensureInstallDirectory, lstatOptional, scrubbedInstallEnv } from '../../lib/runtimeInstallJob.js';
import { installPinnedAppleUv } from '../mkserveRuntimeInstall.js';
import { emitToOperators } from '../socketIo.js';
import {
  getQwen3RuntimeStatus,
  QWEN3_TTS_LOCK_MARKER,
  QWEN3_TTS_REPO_DIR,
  QWEN3_TTS_VENV,
  qwen3InstallUnsupportedReason,
  qwen3ManagedDigest,
} from './qwen3TtsRuntime.js';

const { lockFile } = LOCK_PROFILES['qwen3-tts-mlx'];
const ERROR_CODE = 'QWEN3_RUNTIME_INSTALL';
const failure = (message, status = 409) => new ServerError(message, { status, code: ERROR_CODE });

const job = createRuntimeInstallJob({
  name: 'Qwen3-TTS', errorCode: ERROR_CODE, onProgress: () => emitToOperators('voice:qwen3:install-changed'),
});
// The client reads these phase spellings.
const PHASES = { idle: 'idle', running: 'installing', succeeded: 'ready', failed: 'failed', cancelled: 'canceled' };
const SETTLED_DETAIL = {
  succeeded: () => 'The Qwen3-TTS runtime is ready.',
  cancelled: () => 'Installation canceled.',
  failed: error => (error instanceof ServerError ? error.message : 'Qwen3-TTS installation failed. Check the install directory and retry.'),
};

function installStatus() {
  const reason = qwen3InstallUnsupportedReason();
  const { state, detail, error, busy } = job.status();
  return { supported: !reason, reason, busy, phase: PHASES[state], detail: SETTLED_DETAIL[state]?.(error) ?? detail };
}

export async function getQwen3InstallStatus() {
  const install = installStatus();
  const managedDigest = install.supported ? qwen3ManagedDigest() : null;
  const current = managedDigest ? managedDigest === await sha256File(lockFile) : false;
  // During installation, the old runtime may be in use. Only probe on entry
  // and after the job settles, as stage updates otherwise repeat Python imports.
  const runtime = install.busy ? null : await getQwen3RuntimeStatus();
  return { runtime, install: { ...install, managed: Boolean(managedDigest), current } };
}

async function provision({ signal, report }) {
  const work = join(QWEN3_TTS_REPO_DIR, '.portos-setup');
  const previous = join(work, 'previous-venv');
  for (const directory of [dirname(QWEN3_TTS_REPO_DIR), QWEN3_TTS_REPO_DIR, work]) {
    await ensureInstallDirectory(directory, () => failure('The Qwen3-TTS install path must be a regular directory.'));
  }
  const existing = await lstatOptional(QWEN3_TTS_VENV);
  const backup = await lstatOptional(previous);
  if ((existing && !existing.isDirectory()) || (backup && !backup.isDirectory())) {
    throw failure('The existing Qwen3-TTS environment must be a regular directory.');
  }
  // Recover an interrupted swap when the next explicit Repair runs.
  if (backup && !existing) await rename(previous, QWEN3_TTS_VENV);
  if (backup && existing) await rm(previous, { recursive: true });

  const stage = await mkdtemp(join(work, 'build-'));
  const venv = join(stage, 'venv');
  try {
    const lockDigest = await sha256File(lockFile, { signal });
    const uv = await installPinnedAppleUv(stage, report, signal);
    const python = await ensureLockedVenv({
      uv, dir: venv, python: 'cpython-3.12-macos-aarch64-none', venvFlags: ['--relocatable'], lockFile, signal, report, cwd: work,
      env: scrubbedInstallEnv({ UV_PYTHON_INSTALL_DIR: join(work, 'python'), UV_CACHE_DIR: join(work, 'uv-cache') }),
      fail: message => failure(message, 502),
      messages: { venv: 'Could not prepare isolated Python for Qwen3-TTS.', sync: 'Could not install the verified Qwen3-TTS wheels.' },
    });
    report('Verifying the MLX runtime…');
    const probe = await getQwen3RuntimeStatus(python, { signal });
    signal.throwIfAborted();
    if (!probe.ok || probe.hardware.device !== 'mlx') throw failure('The installed Qwen3-TTS runtime did not pass its MLX probe.', 502);
    if (lockDigest !== await sha256File(lockFile, { signal })) throw failure('The Qwen3-TTS lock changed during installation. Retry with the current lock.');
    await atomicWrite(join(venv, QWEN3_TTS_LOCK_MARKER), lockDigest);
    signal.throwIfAborted();

    const replace = Boolean(await lstatOptional(QWEN3_TTS_VENV));
    if (replace) await rename(QWEN3_TTS_VENV, previous);
    try {
      await rename(venv, QWEN3_TTS_VENV);
    } catch (error) {
      if (replace) await rename(previous, QWEN3_TTS_VENV);
      throw error;
    }
    if (replace) await rm(previous, { recursive: true });
  } finally {
    await rm(stage, { recursive: true, force: true }).catch((error) => {
      console.warn(`⚠️ Qwen3-TTS staging cleanup failed: ${error.code || error.name}`);
    });
  }
}

export function startQwen3Install({ perform = provision } = {}) {
  job.assertCanStart();
  const reason = qwen3InstallUnsupportedReason();
  if (reason && !job.status().busy) throw failure(reason, 400);
  job.start({ steps: perform, detail: 'Preparing Qwen3-TTS installation…' });
  return installStatus();
}

export async function cancelQwen3Install() {
  await job.cancel();
  return installStatus();
}
