/** AuK-Flash MLX: explicit installation, lazy resident inference, bounded lifetime. */
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from '../../lib/childProcess.js';
import { awaitWithAbort } from '../../lib/abortTimeout.js';
import { safeChildProcessOptions, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { installLockedRuntime, resolvePatchedUv } from '../../lib/pythonSetup.js';
import { ServerError } from '../../lib/errorHandler.js';
import { awaitKillableStep, createRuntimeInstallJob, runInstallStep } from '../../lib/runtimeInstallJob.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { PATHS } from '../../lib/paths.js';
import { chunkRawText } from '../../lib/catalog/catalogChunking.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';

import { trackedRenderMap } from '../renderActivity.js';
const AUK_REVISION = '6943a1e967409e8c73139a7a345f2a611cfb3dd6';
// The runtime reads both of these at start (`config.yaml`, the Qwen preprocessor).
// Neither is prunable. The converted MLX files are a separate directory.
export const AUK_WEIGHT_SOURCES = Object.freeze([
  { directory: 'AuK-Flash', repo: 'tencent/AuK-Flash', revision: '575b92f0895f75180bf2cbd35f2e176c5732b8ed', prunable: false },
  { directory: 'Qwen2.5-Omni-3B', repo: 'Qwen/Qwen2.5-Omni-3B', revision: 'f75b40e3da2003cdd6e1829b1f420ca70797c34e', prunable: false },
]);
// scripts/ml/requirements/requirements-auk-mlx.lock.txt is resolved for CPython 3.11+ (3.10 would need a different filelock).
const AUK_PYTHON = '3.11';
const INSTALL_TIMEOUT_MS = 30 * 60_000;
const root = join(homedir(), '.portos', 'auk');
const python = join(root, '.venv', 'bin', 'python');
const incompleteSetup = join(root, '.setup-incomplete');
const setupJobs = trackedRenderMap('voice-auk-setup', { noun: 'AuK voice setup', link: () => '/voices' });
const supported = () => isAppleSilicon();
const assertHostRunning = () => {
  if (isHostShuttingDown()) throw new ServerError('PortOS is shutting down.', { status: 503 });
};
let worker = null;
let pending = null;
let idleTimer = null;
const present = path => access(path).then(() => true, () => false);
const required = ['.venv/bin/python', 'ckpts/AuK-Flash/config.yaml', 'ckpts/mlx/vae.safetensors',
  'ckpts/mlx/dit_flash.safetensors', 'ckpts/mlx/fusion_flash.safetensors',
  'ckpts/mlx/thinker/thinker.safetensors', 'ckpts/mlx/thinker/thinker_config.json',
  'ckpts/Qwen2.5-Omni-3B/preprocessor_config.json'];

const haveArtifacts = async () => (await Promise.all(required.map(file => present(join(root, file))))).every(Boolean);

// The route passes the notifier with each start.
let notifySetup = () => {};
const setupJob = createRuntimeInstallJob({ name: 'AuK', onProgress: () => notifySetup() });
// The client reads these state spellings; `stage` is the last reported stage.
const SETUP_VIEW = {
  idle: () => ({ state: 'idle', stage: null, error: null }),
  running: ({ detail }) => ({ state: 'running', stage: detail, error: null }),
  succeeded: () => ({ state: 'complete', stage: 'Ready', error: null }),
  cancelled: () => ({ state: 'canceled', stage: 'Setup canceled', error: null }),
  failed: ({ detail, error }) => ({ state: 'failed', stage: detail, error: error instanceof ServerError
    ? error.message : 'AuK setup failed. Check network access, free disk space, and retry.' }),
};
const setupView = () => {
  const status = setupJob.status();
  return SETUP_VIEW[status.state](status);
};
const setupRunning = () => setupJob.status().busy;

export async function getAukStatus() {
  const ready = supported() && await haveArtifacts() && !(await present(incompleteSetup));
  return { supported: supported(), ready, loaded: Boolean(worker), busy: Boolean(pending), ...setupView() };
}

// Git keeps the server's PATH and credentials helpers; server secrets stay out.
const setupCommand = (command, args, cwd, signal) => runInstallStep(command, args, {
  signal, cwd, env: withoutServerSecretsEnv(process.env), timeoutMs: INSTALL_TIMEOUT_MS,
  fail: (_message, result) => Object.assign(new Error('AuK setup command failed'), { code: result.code ?? result.errno, signal: result.signal }),
});

// Log the stage and bounded diagnostic codes. Child output, command arguments
// and exception messages may contain private paths or authenticated URLs.
function setupFailureDetail(error) {
  if (Number.isInteger(error?.code)) return `exit code ${error.code}`;
  if (['SIGKILL', 'SIGTERM', 'SIGINT'].includes(error?.signal)) return error.signal;
  if (['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EIO', 'EROFS', 'EEXIST', 'ENOTEMPTY'].includes(error?.code)) return error.code;
  return error instanceof ServerError ? `status ${error.status}` : 'unexpected error';
}

async function installAuk({ signal, report }) {
  const stage = (label, command, args, cwd = root) => {
    report(label);
    return setupCommand(command, args, cwd, signal);
  };
  // The private uv bootstrap is shared by several installers. Stop this
  // caller's wait on cancel; the bootstrap may still serve another caller.
  const resolved = await awaitWithAbort(resolvePatchedUv(() => {}), signal);
  if (!resolved.ok) throw new ServerError(`${resolved.reason} Then retry AuK setup.`, { status: 503 });
  const uv = resolved.uv;
  await mkdir(root, { recursive: true });
  if (!(await present(join(root, '.git')))) {
    // An interrupted clone must leave the runtime retryable and preserve
    // any weights already present in the runtime root.
    signal.throwIfAborted();
    const checkout = await mkdtemp(join(root, '.setup-'));
    try {
      await stage('Downloading AuK source', 'git', ['clone', '--no-checkout', '--depth', '1', '--branch', 'feat/mlx-apple-silicon',
        'https://github.com/Tencent-Hunyuan/AuK.git', checkout], homedir());
      await rename(join(checkout, '.git'), join(root, '.git'));
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  }
  await stage('Pinning compatible AuK backend', 'git', ['fetch', '--depth', '1', 'origin', AUK_REVISION]);
  // A repair can leave the old weights in place while replacing code and
  // dependencies. File presence alone cannot prove that runtime is usable.
  await writeFile(incompleteSetup, '');
  await stage('Checking out compatible backend', 'git', ['checkout', '--detach', AUK_REVISION]);
  // Always rebuilt: the lock is the whole environment, so a reused venv could keep
  // stale or unverified packages (including one older than the lock's CPython floor).
  await stage('Creating Python environment', uv, ['venv', '--clear', '--python', AUK_PYTHON, join(root, '.venv')]);
  report('Installing MLX dependencies');
  signal.throwIfAborted();
  // Hash-pinned closure first, then the pinned checkout itself editable with no
  // resolution and its (locked) build backend: nothing unpinned is fetched.
  // `installLockedRuntime` owns the locked sync here because it also installs that checkout.
  const installed = await awaitKillableStep(installLockedRuntime(python, 'auk-mlx', () => {}, {
    verifiedUv: uv, processGroup: true, env: withSpawnCwdEnv(withoutServerSecretsEnv(process.env), root),
    sourceInstalls: [['install', '--no-deps', '--no-build-isolation', '-e', root]],
  }), signal, INSTALL_TIMEOUT_MS);
  if (!installed.ok) throw Object.assign(new Error('Dependency installation failed'), { code: installed.code });
  for (const { repo, directory, revision } of AUK_WEIGHT_SOURCES) {
    await stage(`Downloading ${directory} weights`, python, ['-c',
      'from huggingface_hub import snapshot_download; import json, sys; from pathlib import Path; '
      + 'repo, dest, rev = sys.argv[1], Path(sys.argv[2]), sys.argv[3]; '
      + 'snapshot_download(repo_id=repo, revision=rev, local_dir=str(dest)); '
      + '(dest / "portos-source.json").write_text(json.dumps({"sourceRepo": repo, "sourceRevision": rev, "prunable": False}))',
      repo, join(root, 'ckpts', directory), revision]);
  }
  for (const args of [
    ['vae', 'ckpts/AuK-Flash/vae.safetensors', 'ckpts/mlx/vae.safetensors'],
    ['dit', 'ckpts/AuK-Flash/auk_flash.safetensors', 'ckpts/mlx/dit_flash.safetensors'],
    ['thinker', 'ckpts/Qwen2.5-Omni-3B', 'ckpts/mlx/thinker'],
  ]) await stage(`Converting ${args[0]} for Apple Silicon`, python, ['-m', 'auk_mlx.convert', ...args]);
  report('Verifying installed runtime');
  if (!await haveArtifacts()) throw new Error('Required model artifacts are missing');
  signal.throwIfAborted();
  await rm(incompleteSetup, { force: true });
}

export function startAukSetup(notify = () => {}, { perform = installAuk } = {}) {
  setupJob.assertCanStart();
  if (!supported()) throw new ServerError('AuK local setup requires Apple Silicon macOS.', { status: 409 });
  if (setupRunning() || pending) throw new ServerError('AuK is busy.', { status: 409 });
  if (worker) unloadAuk();
  notifySetup = notify;
  setupJob.start({
    detail: 'Preparing isolated runtime',
    steps: async ({ signal, report }) => {
      setupJobs.set('auk', true);
      try {
        await perform({ signal, report });
      } catch (error) {
        if (!signal.aborted) console.error(`❌ AuK setup failed during ${setupJob.status().detail}: ${setupFailureDetail(error)}.`);
        throw error;
      } finally {
        setupJobs.delete('auk');
      }
    },
  });
  return setupView();
}

export async function cancelAukSetup() {
  await setupJob.cancel();
  return getAukStatus();
}

export function unloadAuk() {
  if (pending) throw new ServerError('Wait for the current voice render before unloading.', { status: 409 });
  clearTimeout(idleTimer);
  worker?.kill('SIGKILL');
  worker = null;
}

/** Host shutdown: unlike `unloadAuk`, stops a busy worker too and fails unfinished inference. */
export function stopAukForShutdown() {
  clearTimeout(idleTimer);
  const child = worker;
  worker = null;
  // Reject first so the kill's 'close' handler cannot replace the verdict.
  pending?.reject(new ServerError('PortOS is shutting down.', { status: 503 }));
  child?.kill('SIGKILL');
}

function ensureWorker() {
  if (worker) return worker;
  const child = spawn(python, [join(PATHS.root, 'scripts', 'ml', 'auk_voice_worker.py'), root],
    safeChildProcessOptions({ cwd: root, env: withSpawnCwdEnv(withoutServerSecretsEnv(process.env), root), stdio: ['pipe', 'pipe', 'pipe'] }));
  worker = child;
  // Drain diagnostics without copying prompts, paths, or model data into shared logs.
  child.stderr.on('data', () => {});
  const lines = createInterface({ input: child.stdout });
  // A broken stdin or failed spawn leaves a dead handle; tear it down so the next call re-spawns.
  const teardown = (message, status) => {
    lines.close();
    if (worker === child) worker = null;
    if (pending?.child === child) pending.reject(new ServerError(message, { status }));
    child.kill('SIGKILL');
  };
  child.stdin.on('error', () => teardown('AuK input stream closed.', 502));
  lines.on('line', line => {
    if (!pending || pending.child !== child) return;
    let response;
    try { response = JSON.parse(line); } catch { pending.reject(new Error('Invalid AuK worker response')); return; }
    if (response.ok) pending.resolve(response);
    else pending.reject(new ServerError(`AuK inference failed (${response.error || 'runtime error'}).`, { status: 502 }));
  });
  child.on('error', () => teardown('AuK could not start. Run setup again.', 503));
  child.on('close', () => {
    lines.close();
    if (worker === child) worker = null;
    if (pending?.child === child) pending.reject(new ServerError('AuK worker stopped before producing audio.', { status: 502 }));
  });
  return child;
}

export async function synthesizeAuk(text, opts = {}, signal) {
  assertHostRunning();
  if (pending || setupRunning()) throw new ServerError('AuK is busy. Wait for the current operation.', { status: 409 });
  if (!(await getAukStatus()).ready) throw new ServerError('Set up AuK in Voice Studio before generating speech.', { status: 503 });
  if (signal?.aborted) throw new ServerError('Voice render canceled.', { status: 409 });
  const rate = opts.rate || 1;
  const duration = value => Math.max(2, Math.max(value.trim().split(/\s+/).length,
    (value.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length / 2) / (2.5 * rate));
  const split = value => {
    const seconds = duration(value);
    if (seconds <= 12) return [{ text: value, seconds }];
    return chunkRawText(value, { maxChars: Math.max(1, Math.floor(value.length * 10 / seconds)), maxChunks: 1000 }).flatMap(split);
  };
  const segments = opts.genSeconds ? [{ text, seconds: opts.genSeconds }] : split(text);
  if (segments.length > 32 || segments.some(segment => segment.seconds > 12)) {
    throw new ServerError('This voice render is too long. Split it into shorter dialogue turns.', { status: 400 });
  }
  // Private 0700 directory: the worker's WAV (and its voice-identity clips) is
  // never readable by other local users in shared tmpdir().
  const tempDir = await mkdtemp(join(tmpdir(), 'portos-auk-'));
  const output = join(tempDir, 'speech.wav');
  // Reserve after the asynchronous readiness check and the temp directory await.
  // No await may separate this from `pending` below.
  let child;
  try {
    if (pending || setupRunning()) throw new ServerError('AuK is busy.', { status: 409 });
    assertHostRunning();
    child = ensureWorker();
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  clearTimeout(idleTimer);
  let timer;
  const abort = () => { child.kill('SIGKILL'); };
  const result = new Promise((resolve, reject) => {
    pending = { child, resolve, reject };
    timer = setTimeout(abort, 180_000);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdin.write(`${JSON.stringify({ segments, instructions: opts.instructions || 'Natural, clear speaking voice',
      referenceAudio: opts.referenceAudio || null, seed: opts.seed ?? 42,
      pitchSemitones: opts.pitchSemitones || 0, output })}\n`, error => {
      if (!error) return;
      if (worker === child) worker = null;
      reject(new ServerError('AuK request could not be sent.', { status: 502 }));
      child.kill('SIGKILL');
    });
  });
  // Disarm as soon as inference settles: a late abort or timeout must not kill
  // the warm worker while its finished WAV is still being read.
  return result.finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }).then(async meta => ({ ...meta, wav: await readFile(output), engine: 'auk',
    modelRevision: 'tencent/AuK-Flash:mlx-8bit',
    effectiveControls: { rate: opts.rate || 1, pitchSemitones: opts.pitchSemitones || 0, seed: opts.seed ?? 42 },
  })).finally(async () => {
    pending = null;
    idleTimer = setTimeout(() => { if (!pending) unloadAuk(); }, 10 * 60_000);
    idleTimer.unref?.();
    // Cleanup never replaces the render's result or error. The directory holds
    // the output and its .source/.reference intermediates.
    await rm(tempDir, { recursive: true, force: true })
      .catch(error => console.log(`⚠️ AuK temporary audio cleanup failed: ${error.code || 'unknown error'}`));
  });
}

registerShutdownHook('aukRuntime:stop', stopAukForShutdown);
