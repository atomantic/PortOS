// PortOS-owned provisioning for the fixed Sophon Mac runtime and model revisions.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile } from 'node:fs/promises';
import { homedir, release, totalmem } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { assessDownloadPreflight, assertDownloadFits } from '../../lib/downloadPreflight.js';
import { atomicWrite, sha256File } from '../../lib/fileCore.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { PATHS } from '../../lib/paths.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { spawn } from '../../lib/childProcess.js';
import { artifactDownloadEnv } from '../../lib/processEnv.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { installPinnedAppleUv } from '../mkserveRuntimeInstall.js';
import { parseHfDownloadLine } from '../hfDownload.js';
import { emitToOperators } from '../socketIo.js';
import { describeInstall } from './realtimeRuntime.js';
import { SOPHON_MODELS, SOPHON_REVISION, SOPHON_SOURCE } from './realtimeInstallAssets.js';

const WHEEL_LOCK = join(PATHS.root, 'scripts', 'ml', 'requirements', 'requirements-sophon-mlx.lock.txt');
const HF_HELPER = join(PATHS.root, 'scripts', 'ml', 'hf_download_repo.py');
const GiB = 1024 ** 3;
const MINUTE = 60_000;
const sha256Bytes = bytes => createHash('sha256').update(bytes).digest('hex');
const SOURCE_URL = 'https://raw.githubusercontent.com/adventists-ai/sophon-realtime/';
const failure = (message, status = 409) => new ServerError(message, { status, code: 'VOICE_REALTIME_INSTALL' });

let active = null;
let last = null;
const emit = () => emitToOperators('voice:realtime:install-changed');

function availability(model, { apple = isAppleSilicon(), darwin = Number.parseInt(release(), 10), memory = totalmem() } = {}) {
  if (!apple || darwin < 23) return 'Installing Sophon requires an Apple Silicon Mac with macOS 14 or later.';
  if (memory < model.ramGiB * GiB) return `This model requires at least ${model.ramGiB} GiB of unified memory.`;
  return null;
}

function installStatus(install, host) {
  const reason = availability(SOPHON_MODELS[install.size], host);
  const sameTarget = last?.home === install.home && last?.size === install.size;
  return { supported: !reason, reason, busy: Boolean(active), phase: sameTarget ? last.phase : 'idle',
    detail: sameTarget ? last.detail : '', percent: sameTarget ? last.percent : null };
}

const lstatOptional = (path) => lstat(path).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw failure('The install path contains a symbolic link or non-directory.');
}

export function sophonDownloadArgs(model, destination) {
  return ['-I', '-u', HF_HELPER, '--repo', model.repo, '--revision', model.revision, '--local-dir', destination,
    ...model.files.flatMap(file => ['--only', file])];
}

async function run(bin, args, { signal, cwd, environment, timeoutMs = 30 * MINUTE, onLine, message }) {
  const env = withSpawnCwdEnv({ HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PYTHONNOUSERSITE: '1',
    ...artifactDownloadEnv(), ...environment, HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', HF_ENDPOINT: 'https://huggingface.co' }, cwd);
  const result = await runStreamingCommand(bin, args, onLine, {
    cwd, signal, timeoutMs, processGroup: true,
    spawnImpl: (file, argv, options) => spawn(file, argv, { ...options, env }),
  });
  signal.throwIfAborted();
  if (!result.success) throw failure(message, 502);
}

async function installPython(install, work, options, report) {
  const venv = dirname(dirname(install.python));
  const { signal } = options;
  const state = await lstatOptional(venv);
  const managedVenv = join(work, 'managed-venv');
  if (state && !state.isDirectory()) throw failure('The Python environment is not a regular directory.');
  if (state && !await lstatOptional(managedVenv)) {
    // Do not replace an existing manual environment when adding a model size.
    if (install.parts.python) return;
    throw failure('An incomplete Python environment already exists. Choose a fresh install path.');
  }
  const ready = join(work, 'python-ready');
  const lockDigest = sha256Bytes(await readFile(WHEEL_LOCK));
  if (install.parts.python && (await lstatOptional(ready))?.isFile() && await readFile(ready, 'utf8') === lockDigest) return;
  await atomicWrite(managedVenv, 'PortOS');
  const uv = await installPinnedAppleUv(work, detail => report(detail), signal);
  report('Preparing isolated Python…');
  await run(uv, ['--no-config', 'venv', '--python', 'cpython-3.12-macos-aarch64-none', '--managed-python',
    '--allow-existing', venv], { ...options, message: 'Could not prepare the isolated Python environment.' });
  report('Installing verified Python wheels…');
  await run(uv, ['--no-config', 'pip', 'sync', '--python', install.python, '--require-hashes',
    '--only-binary', ':all:', WHEEL_LOCK], { ...options, message: 'Could not install the verified Sophon dependencies.' });
  await access(install.python, constants.X_OK);
  await atomicWrite(ready, lockDigest);
}

async function installEngine(install, signal) {
  const files = Object.entries(SOPHON_SOURCE);
  const states = await Promise.all(files.map(([file]) => lstatOptional(join(install.app, file))));
  if (states.every(state => state?.isFile())) return; // A full manual install can add a second size.
  for (const [file, sha] of files) {
    const destination = join(install.app, file);
    const existing = await lstatOptional(destination);
    if (existing) {
      if (existing.isFile() && await sha256File(destination, { signal }) === sha) continue;
      throw failure('The existing Sophon program files are incomplete or differ from the pinned engine. Choose a fresh install path.');
    }
    const response = await fetch(SOURCE_URL + SOPHON_REVISION + '/mac/' + file, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(MINUTE)]), redirect: 'error',
    });
    if (!response.ok || Number(response.headers.get('content-length')) > 200_000) throw failure('Could not fetch pinned Sophon program files.', 502);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256Bytes(bytes) !== sha) throw failure('Sophon program file checksum did not match.', 502);
    await atomicWrite(destination, bytes);
  }
}

async function fetchWeights(install, model, options, report) {
  let lastPercent = -1;
  let lastUpdate = 0;
  report(`Downloading Sophon ${install.size} weights…`, 0);
  await run(install.python, sophonDownloadArgs(model, install.models), {
    ...options, timeoutMs: 12 * 60 * MINUTE,
    message: 'Could not finish the Sophon model download. Retry Install to resume.',
    onLine: line => {
      const { event } = parseHfDownloadLine(line);
      if (event?.type !== 'progress' || !model.files.includes(event.file)) return;
      // This is progress across files, not a percentage of total bytes.
      const percent = Math.min(99, Math.floor(event.progress * 100));
      if (lastPercent === percent || Date.now() - lastUpdate < 750) return;
      lastPercent = percent;
      lastUpdate = Date.now();
      report(`Downloading model file ${event.step} of ${event.total}…`, percent);
    },
  });
  for (const file of model.files) {
    const stats = await lstatOptional(join(install.models, file));
    if (!stats?.isFile() || stats.size <= 0) throw failure('The weight download is incomplete. Retry Install to resume.', 502);
  }
  options.signal.throwIfAborted();
  await atomicWrite(join(install.models, '.complete'), model.revision);
}

async function provision(install, { signal, report }) {
  const model = SOPHON_MODELS[install.size];
  const work = join(install.home, '.portos-setup');
  await ensureDirectory(install.home);
  // Initial install includes room for wheels and Python; retries count bytes already on disk.
  const local = await Promise.all(model.files.map(file => lstatOptional(join(install.models, file))));
  if (local.some(file => file && !file.isFile())) throw failure('The model directory contains a symbolic link or non-regular weight file.');
  const resident = local.reduce((sum, file) => sum + (file?.isFile() ? file.size : 0), 0);
  assertDownloadFits(await assessDownloadPreflight({
    destPath: install.home, expectedBytes: Math.max(0, model.diskGB * 1e9 - resident),
  }));
  for (const path of [work, install.app, install.models, join(install.models, '.cache'), join(install.models, '.cache', 'huggingface'), ...new Set(model.files.map(file => dirname(join(install.models, file))))]) {
    await ensureDirectory(path);
  }
  const options = { signal, cwd: work, environment: {
    UV_CACHE_DIR: join(work, 'uv-cache'), UV_PYTHON_INSTALL_DIR: join(work, 'python'), HF_HOME: join(work, 'hf'),
  } };
  await installPython(install, work, options, report);
  report('Verifying pinned Sophon program files…');
  await installEngine(install, signal);
  if (!install.parts.weights) await fetchWeights(install, model, options, report);
}

export function startRealtimeInstall(realtime, { perform = provision, host } = {}) {
  if (isHostShuttingDown()) throw failure('PortOS is shutting down.', 503);
  const install = describeInstall(realtime);
  if (!isAbsolute(install.home) || dirname(install.home) === install.home) throw failure('Choose an absolute Sophon install directory.', 400);
  if (active) {
    if (active.home === install.home && active.size === install.size) return installStatus(install, host);
    throw failure('Another Sophon install is already running.');
  }
  if (install.installed) return installStatus(install, host);
  const reason = availability(SOPHON_MODELS[install.size], host);
  if (reason) throw failure(reason, 400);
  const controller = new AbortController();
  const { signal } = controller;
  active = { home: install.home, size: install.size, controller };
  const publish = (phase, detail, percent = null) => {
    last = { home: install.home, size: install.size, phase, detail, percent };
    emit();
  };
  publish('installing', 'Preparing Sophon installation…');
  const finish = (phase, detail) => { active = null; publish(phase, detail); };
  active.done = Promise.resolve().then(() => perform(install, { signal, report: (detail, percent) => publish('installing', detail, percent) }))
    .then(() => {
      signal.throwIfAborted();
      finish('ready', 'Sophon is installed. Enable realtime calls when you’re ready.');
    })
    .catch(error => finish(signal.aborted ? 'canceled' : 'failed', signal.aborted ? 'Install canceled. Retry to resume.'
      : error instanceof ServerError ? error.message : 'Sophon installation failed. Check the install path and retry.'));
  return installStatus(install, host);
}

export const realtimeInstallStatus = (realtime) => installStatus(describeInstall(realtime));

export function cancelRealtimeInstall() {
  const job = active;
  job?.controller.abort();
  return job?.done;
}
