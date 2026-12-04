// PortOS-owned provisioning for the fixed Sophon Mac runtime and model revisions.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { release, totalmem } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { assessDownloadPreflight, assertDownloadFits } from '../../lib/downloadPreflight.js';
import { atomicWrite, sha256File } from '../../lib/fileCore.js';
import { ensureLockedVenv } from '../../lib/lockedPythonEnv.js';
import { PATHS } from '../../lib/paths.js';
import { isAppleSilicon } from '../../lib/platform.js';
import {
  createRuntimeInstallJob, ensureInstallDirectory, lstatOptional, runInstallStep, scrubbedInstallEnv,
} from '../../lib/runtimeInstallJob.js';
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
const ERROR_CODE = 'VOICE_REALTIME_INSTALL';
const failure = (message, status = 409) => new ServerError(message, { status, code: ERROR_CODE });

const job = createRuntimeInstallJob({
  name: 'Sophon', errorCode: ERROR_CODE, onProgress: () => emitToOperators('voice:realtime:install-changed'),
});
// The client reads these phase spellings.
const PHASES = { idle: 'idle', running: 'installing', succeeded: 'ready', failed: 'failed', cancelled: 'canceled' };
const SETTLED_DETAIL = {
  succeeded: () => 'Sophon is installed. Enable realtime calls when you’re ready.',
  cancelled: () => 'Install canceled. Retry to resume.',
  failed: error => (error instanceof ServerError ? error.message : 'Sophon installation failed. Check the install path and retry.'),
};
const sameTarget = (context, install) => context?.home === install.home && context?.size === install.size;

function availability(model, { apple = isAppleSilicon(), darwin = Number.parseInt(release(), 10), memory = totalmem() } = {}) {
  if (!apple || darwin < 23) return 'Installing Sophon requires an Apple Silicon Mac with macOS 14 or later.';
  if (memory < model.ramGiB * GiB) return `This model requires at least ${model.ramGiB} GiB of unified memory.`;
  return null;
}

function installStatus(install, host) {
  const reason = availability(SOPHON_MODELS[install.size], host);
  const { state, detail, percent, error, context, busy } = job.status();
  const target = sameTarget(context, install);
  return { supported: !reason, reason, busy, phase: target ? PHASES[state] : 'idle',
    detail: target ? SETTLED_DETAIL[state]?.(error) ?? detail : '', percent: target ? percent : null };
}

const ensureDirectory = path => ensureInstallDirectory(path, () => failure('The install path contains a symbolic link or non-directory.'));

export function sophonDownloadArgs(model, destination) {
  return ['-I', '-u', HF_HELPER, '--repo', model.repo, '--revision', model.revision, '--local-dir', destination,
    ...model.files.flatMap(file => ['--only', file])];
}

const run = (bin, args, { environment, message, ...options }) => runInstallStep(bin, args, {
  ...options, message, fail: text => failure(text, 502),
  env: scrubbedInstallEnv({ ...environment, HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', HF_ENDPOINT: 'https://huggingface.co' }),
});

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
  await ensureLockedVenv({
    uv, dir: venv, interpreter: install.python, python: 'cpython-3.12-macos-aarch64-none', venvFlags: ['--allow-existing'],
    lockFile: WHEEL_LOCK, signal, report, cwd: options.cwd, env: scrubbedInstallEnv(options.environment),
    fail: message => failure(message, 502), messages: { sync: 'Could not install the verified Sophon dependencies.' },
  });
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
  job.assertCanStart();
  const install = describeInstall(realtime);
  if (!isAbsolute(install.home) || dirname(install.home) === install.home) throw failure('Choose an absolute Sophon install directory.', 400);
  const current = job.status();
  if (current.busy) {
    if (sameTarget(current.context, install)) return installStatus(install, host);
    throw failure('Another Sophon install is already running.');
  }
  if (install.installed) return installStatus(install, host);
  const reason = availability(SOPHON_MODELS[install.size], host);
  if (reason) throw failure(reason, 400);
  job.start({
    context: { home: install.home, size: install.size }, detail: 'Preparing Sophon installation…',
    steps: ({ signal, report }) => perform(install, { signal, report }),
  });
  return installStatus(install, host);
}

export const realtimeInstallStatus = (realtime) => installStatus(describeInstall(realtime));

export function cancelRealtimeInstall() {
  return job.cancel();
}
