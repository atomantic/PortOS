// Installs the hash-locked Qwen3-TTS MLX runtime after an explicit operator action.
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from '../../lib/childProcess.js';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, sha256File } from '../../lib/fileCore.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { artifactDownloadEnv } from '../../lib/processEnv.js';
import { LOCK_PROFILES } from '../../lib/pythonLockProfiles.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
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
const failure = (message, status = 409) => new ServerError(message, { status, code: 'QWEN3_RUNTIME_INSTALL' });
const lstatOptional = (path) => lstat(path).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

let active = null;
let last = { phase: 'idle', detail: '' };

function publish(phase, detail) {
  last = { phase, detail };
  emitToOperators('voice:qwen3:install-changed');
}

function installStatus() {
  const reason = qwen3InstallUnsupportedReason();
  return { supported: !reason, reason, busy: Boolean(active), ...last };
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

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw failure('The Qwen3-TTS install path must be a regular directory.');
}

async function runUv(uv, args, work, signal, message) {
  const env = withSpawnCwdEnv({
    HOME: homedir(),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    ...artifactDownloadEnv(),
    UV_PYTHON_INSTALL_DIR: join(work, 'python'),
    UV_CACHE_DIR: join(work, 'uv-cache'),
  }, work);
  const result = await runStreamingCommand(uv, ['--no-config', ...args], null, {
    cwd: work, signal, timeoutMs: 30 * 60_000, processGroup: true, waitForCloseOnTimeout: true,
    spawnImpl: (file, argv, options) => spawn(file, argv, { ...options, env }),
  });
  signal.throwIfAborted();
  if (!result.success) throw failure(message, 502);
}

async function provision({ signal, report }) {
  const work = join(QWEN3_TTS_REPO_DIR, '.portos-setup');
  const previous = join(work, 'previous-venv');
  for (const directory of [dirname(QWEN3_TTS_REPO_DIR), QWEN3_TTS_REPO_DIR, work]) await ensureDirectory(directory);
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
    report('Preparing isolated Python…');
    await runUv(uv, ['venv', '--python', 'cpython-3.12-macos-aarch64-none', '--managed-python',
      '--relocatable', venv], work, signal, 'Could not prepare isolated Python for Qwen3-TTS.');
    report('Installing verified Python wheels…');
    const python = join(venv, 'bin', 'python3');
    await runUv(uv, ['pip', 'sync', '--python', python, '--require-hashes', '--only-binary', ':all:',
      '--index-url', 'https://pypi.org/simple', lockFile], work, signal, 'Could not install the verified Qwen3-TTS wheels.');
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
    await rm(stage, { recursive: true, force: true });
  }
}

export function startQwen3Install() {
  if (isHostShuttingDown()) throw failure('PortOS is shutting down.', 503);
  if (active) return installStatus();
  const reason = qwen3InstallUnsupportedReason();
  if (reason) throw failure(reason, 400);

  const controller = new AbortController();
  const { signal } = controller;
  active = { controller };
  publish('installing', 'Preparing Qwen3-TTS installation…');
  const finish = (phase, detail) => { active = null; publish(phase, detail); };
  active.done = Promise.resolve()
    .then(() => provision({ signal, report: detail => publish('installing', detail) }))
    .then(() => finish('ready', 'The Qwen3-TTS runtime is ready.'))
    .catch(error => finish(signal.aborted ? 'canceled' : 'failed', signal.aborted ? 'Installation canceled.'
      : error instanceof ServerError ? error.message : 'Qwen3-TTS installation failed. Check the install directory and retry.'));
  return installStatus();
}

export async function cancelQwen3Install() {
  const job = active;
  job?.controller.abort();
  await job?.done;
  return installStatus();
}
