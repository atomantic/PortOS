/** Installs the pinned Splash CLI and its model cache in a private per-PortOS runtime directory. */

// Storage: regenerable machine-local cache, not app data. `data/cache` is
// excluded from PortOS backups and these artifacts never federate.
import { constants } from 'node:fs';
import { spawn } from '../lib/childProcess.js';
import { artifactDownloadEnv } from '../lib/processEnv.js';
import { withSpawnCwdEnv } from '../lib/spawnCwd.js';
import { access, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { atomicWrite, dirSize } from '../lib/fileCore.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { PATHS } from '../lib/paths.js';
import { ServerError } from '../lib/errorHandler.js';
import { assessDownloadPreflight, assertDownloadFits, createDownloadSlot, streamResumableDownload } from '../lib/downloadPreflight.js';
import { isLocalSplashModelId, isSplashCacheDiskGib, SPLASH_MODEL, SPLASH_MODELS, splashModelById } from '../lib/splashRuntime.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { localSplashArgs, requireSplashLocalModel, stageSplashLocalModel, recordSplashLocalPrepared } from './splashLocalModels.js';
export { probeSplashEndpoint } from '../lib/splashProbe.js';

export const SPLASH_VERSION = '1.9.0';
const FILE = `splash-${SPLASH_VERSION}-arm64-macos26`;
const ASSET_URL = `https://github.com/incoai/splash/releases/download/${SPLASH_VERSION}/${FILE}.tar.gz`;
// The release's published SHA-256 for this exact asset (GitHub asset digest
// and the release's own .sha256 file agree).
const ASSET_SHA256 = '96a41123b4618e9023dbea8360a407200884be4b99f16c18652344a395a8bfe3';

// Only reviewed table entries may trigger a remote model download.
export function requireSplashModel(id) {
  const model = splashModelById(id);
  if (!model) throw new ServerError('Choose a supported Splash model.', { status: 400, code: 'SPLASH_INVALID_MODEL' });
  return model;
}

// The same target and draft revisions are used to prepare the cache and serve it.
const modelArgs = ({ repo, revision, draftRevision }) => [
  '--model', repo, '--revision', revision,
  ...(draftRevision ? ['--draft-revision', draftRevision] : []),
];

// Registers with the orphaned-partial GC so a live archive pull is never reaped.
const downloads = createDownloadSlot({ codePrefix: 'SPLASH' });
export const splashRoot = () => join(PATHS.data, 'cache', 'runtimes', 'splash');
const releaseDirectory = (version) => join(splashRoot(), `runtime-${version}`);
const activeFile = () => join(splashRoot(), 'active-version');
const python = (directory) => join(directory, 'python', 'bin', 'python3');
export const splashLauncher = (version) => join(releaseDirectory(version), 'install', 'launcher.py');
const VERSION = /^\d+\.\d+\.\d+$/;
const preparedFile = (version) => join(releaseDirectory(version), 'portos-prepared-models.json');
// Hugging Face hub cache directory for a repo (huggingface_hub layout, which
// Splash's install/hub.py uses), so preflight counts only this model's bytes.
const hubCacheDirectory = (repo) => join(splashRoot(), 'home', '.cache', 'huggingface', 'hub', `models--${repo.split(':')[0].replace('/', '--')}`);

export const SPLASH_UNSUPPORTED_REASON = 'Splash requires macOS 26.4 or later and an Apple M3 or newer.';

let productVersion;
function macProductVersion() {
  productVersion ??= promisify(execFile)('/usr/bin/sw_vers', ['-productVersion'], { timeout: 1500 })
    .then(({ stdout }) => stdout.trim()).catch(() => '');
  return productVersion;
}

export async function supportsManagedSplash({ platform = process.platform, arch = process.arch, macVersion, cpuModel } = {}) {
  if (platform !== 'darwin' || arch !== 'arm64') return false;
  const [major, minor] = (macVersion ?? await macProductVersion()).split('.').map(Number);
  if (!(major > 26 || (major === 26 && minor >= 4))) return false;
  // The vendor's device-check remains authoritative for future SoCs.
  return !/^Apple M[12]\b/.test(cpuModel ?? cpus()[0]?.model ?? '');
}

export async function removeSplashRelease(version) {
  if (!VERSION.test(version)) throw new TypeError('Invalid Splash release version');
  await rm(releaseDirectory(version), { recursive: true, force: true });
  await rm(activeFile(), { force: true });
}

export async function readInstalledSplashVersion({ strict = false } = {}) {
  const missing = error => {
    if (strict && error.code !== 'ENOENT') throw error;
    return null;
  };
  const version = (await readFile(activeFile(), 'utf8').catch(missing))?.trim();
  if (!VERSION.test(version)) {
    if (strict && version !== undefined) throw new Error('Unreadable Splash installation version');
    return null;
  }
  const directory = releaseDirectory(version);
  const usable = await Promise.all([
    access(python(directory), constants.X_OK),
    access(splashLauncher(version), constants.R_OK),
  ]).then(() => true).catch(missing);
  return usable ? version : null;
}

// The release's Python subprocesses need a private HOME for Splash's model
// assemblies, cache and process locks. No operator tokens, Splash desktop
// keys, provider configuration or Python injection vars reach the runtime.
function cleanEnvironment() {
  const home = join(splashRoot(), 'home');
  return {
    HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HF_HOME: join(home, '.cache', 'huggingface'), HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
  };
}

export function splashLaunchPrefix(version) {
  const directory = releaseDirectory(version);
  const assignments = Object.entries(cleanEnvironment()).map(([key, value]) => `${key}=${value}`);
  return ['-i', ...assignments, python(directory), splashLauncher(version), 'serve'];
}

export function splashLaunchArgs(version, modelId, context, port, cacheDiskGib = 'auto', localModel = null) {
  if (!isSplashCacheDiskGib(cacheDiskGib)) throw new ServerError('Choose a supported Splash SSD cache quota.', { status: 400, code: 'SPLASH_INVALID_CACHE_DISK' });
  // Splash serve requires an owner/repo identity even with --model-dir.
  // Local weights come only from the verified links, never from this alias.
  const args = localModel?.id === modelId && isLocalSplashModelId(modelId)
    ? ['--model', `local/${modelId}`, ...localSplashArgs(splashRoot(), localModel)]
    : modelArgs(requireSplashModel(modelId));
  return [
    ...splashLaunchPrefix(version), ...args,
    '--host', '127.0.0.1', '--port', String(port), '--served-model-name', modelId,
    '--announce-served-name', '--max-context', String(context), '--offline', '--persistent-cache',
    ...(cacheDiskGib === 'auto' ? [] : ['--max-cache-disk', `${cacheDiskGib}G`]),
  ];
}

async function runInstallStep(command, args, { cwd, timeoutMs, onLine, label, signal, network = false, offline = false }) {
  // Only model preparation needs network settings. Keeping them in env, not
  // argv, also keeps any proxy credentials out of process arguments.
  const env = withSpawnCwdEnv({ ...cleanEnvironment(), ...(network ? artifactDownloadEnv() : {}), ...(offline ? { HF_HUB_OFFLINE: '1' } : {}) }, cwd);
  const result = await runStreamingCommand(command, args, onLine, {
    cwd, timeoutMs, processGroup: true, signal,
    spawnImpl: (file, argv, options) => spawn(file, argv, { ...options, env }),
  });
  signal?.throwIfAborted();
  if (!result.success) throw new ServerError(label, { status: 502, code: 'SPLASH_INSTALL_FAILED' });
}

function downloadProgress(emit, model) {
  const seen = new Map();
  return (line) => {
    const frame = parseJson(line);
    if (!frame || frame.event !== 'download' || !Number.isFinite(frame.total) || frame.total <= 0 || !Number.isFinite(frame.done)) return;
    const stage = frame.repo === model.draftRepo ? 'drafter' : 'model';
    const percent = Math.max(0, Math.min(100, Math.floor(frame.done * 10 / frame.total) * 10));
    if (percent <= (seen.get(stage) ?? -1)) return;
    seen.set(stage, percent);
    emit(`Downloading ${model.label} ${stage}: ${percent}%`);
  };
}

function parseJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

/**
 * Served ids of the models prepared for this installed release with vision
 * enabled. Releases prepared before PortOS recorded `vision: true` ran with
 * `--language-only` (a distinct Splash selection hash without the vision
 * projector), so they return empty and prompt a quick Prepare that reuses the
 * cached weights and fetches only the projector.
 */
export async function readPreparedSplashModels(version) {
  if (!VERSION.test(version ?? '')) return [];
  const raw = await readFile(preparedFile(version), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (raw === null) return [];
  const parsed = parseJson(raw);
  if (parsed?.vision !== true) return [];
  const ids = parsed.models;
  return Array.isArray(ids) ? SPLASH_MODELS.map(({ id }) => id).filter((id) => ids.includes(id)) : [];
}

// Per-model preparation lock prevents concurrent writes to the same model's
// Hugging Face hub cache or local-gguf staging directory while allowing
// distinct models to prepare concurrently.
const activeModelPreparations = new Set();

async function withModelPreparationLock(modelId, run) {
  if (activeModelPreparations.has(modelId)) {
    throw new ServerError('This Splash model is already being prepared.', { status: 409, code: 'SPLASH_CONFLICT' });
  }
  activeModelPreparations.add(modelId);
  try {
    return await run();
  } finally {
    activeModelPreparations.delete(modelId);
  }
}

const queuePreparedModelsWrite = createFileWriteQueue();

export function recordPreparedModel(version, id) {
  return queuePreparedModelsWrite(async () => {
    const existing = await readPreparedSplashModels(version).catch(() => []);
    await atomicWrite(preparedFile(version), `${JSON.stringify({ models: [...new Set([...existing, id])], vision: true })}\n`);
  });
}

export async function installPinnedSplash({ previousVersion, modelId = SPLASH_MODEL, emit, signal }) {
  const local = isLocalSplashModelId(modelId);
  const model = local ? await requireSplashLocalModel(modelId) : requireSplashModel(modelId);
  signal?.throwIfAborted();
  return withModelPreparationLock(model.id, async () => {
    const root = splashRoot();
    const home = join(root, 'home');
    await mkdir(home, { recursive: true, mode: 0o700 });
    // This model's cached and resumable bytes already occupy disk; other
    // prepared models' caches are kept and do not count toward its download.
    if (!local) {
      const cached = (await Promise.all([model.repo, model.draftRepo].map((repo) => dirSize(hubCacheDirectory(repo))))).reduce((a, b) => a + b, 0);
      assertDownloadFits(await assessDownloadPreflight({ destPath: home, expectedBytes: Math.max(0, model.downloadBytes - cached) }));
    } else if (previousVersion !== SPLASH_VERSION) {
      assertDownloadFits(await assessDownloadPreflight({ destPath: home, expectedBytes: 120e6 }));
    }
    const staging = await mkdtemp(join(root, '.install-'));
    try {
      const directory = previousVersion === SPLASH_VERSION ? releaseDirectory(SPLASH_VERSION) : join(staging, FILE);
      if (previousVersion !== SPLASH_VERSION) {
        await stageRelease(staging, emit, signal);
      }
      emit('Checking Splash hardware compatibility.');
      await runInstallStep(join(directory, 'engine', 'splash'), ['device-check'], {
        cwd: directory, timeoutMs: 20_000, label: SPLASH_UNSUPPORTED_REASON, signal,
      });
      if (local) {
        await prepareLocalSplashModel(SPLASH_VERSION, model, { emit, signal, directory });
      } else {
        emit(`Preparing ${model.label} and its DFlash drafter. This can download about ${Math.round(model.downloadBytes / 1e9)} GB.`);
        await runInstallStep(python(directory), ['-E', 'install/models.py', ...modelArgs(model), 'prepare', '--json-progress'], {
          cwd: directory, timeoutMs: 4 * 60 * 60_000, onLine: downloadProgress(emit, model), network: true, signal,
          label: `Splash could not prepare ${model.label}. Check free disk space and access to Hugging Face, then retry.`,
        });
      }
      if (previousVersion !== SPLASH_VERSION) await publishRelease(directory);
      if (!local) await recordPreparedModel(SPLASH_VERSION, model.id);
      if (previousVersion && previousVersion !== SPLASH_VERSION) {
        // An update is refused before reaching here if the previous release is running.
        await rm(releaseDirectory(previousVersion), { recursive: true, force: true }).catch(() => null);
      }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => null);
    }
  });
}

/** Verify and prepare existing GGUFs offline with Splash's native local importer. */
async function prepareLocalSplashModel(version, model, { emit, signal, directory }) {
  emit('Verifying local GGUF digests. No model download is needed.');
  const args = await stageSplashLocalModel(splashRoot(), version, model, { signal });
  // The vendor's local preparation takes a positional target rather than --model-dir.
  const [, target, ...projectorArgs] = args;
  emit('Checking model and projector compatibility with the cached family drafter.');
  await runInstallStep(python(directory), ['-E', 'install/local.py', ...projectorArgs, '--', target], {
    cwd: directory, timeoutMs: 4 * 60 * 60_000, signal, offline: true,
    label: 'Splash could not prepare these local GGUF files. Prepare the reviewed model of the same family first to cache its drafter; if that is already done, this model may be incompatible.',
  });
  await recordSplashLocalPrepared(splashRoot(), version, model);
}

async function stageRelease(staging, emit, signal) {
  // A persistent partial lets a retry resume the release download. Only this
  // version's reviewed official SHA may pass the extraction boundary.
  const archive = join(splashRoot(), `${FILE}.tar.gz`);
  const idle = new AbortController();
  const claim = downloads.claim(archive, { busyMessage: 'The Splash release is already downloading.' });
  emit(`Downloading and verifying Splash ${SPLASH_VERSION}.`);
  try {
    await streamResumableDownload({
      url: ASSET_URL, destPath: archive, expectedSha256: ASSET_SHA256,
      signal: AbortSignal.any([AbortSignal.timeout(20 * 60_000), idle.signal, ...(signal ? [signal] : [])]),
      idleStallTimeoutMs: 60_000,
      onIdleStall: () => idle.abort(new ServerError(
        'The Splash release download stalled for one minute. Retry Install or Update to resume.',
        { status: 504, code: 'SPLASH_DOWNLOAD_STALLED' },
      )),
    });
  } catch (err) {
    // Node's stream pipeline can reject with a generic AbortError (ABORT_ERR)
    // instead of propagating AbortSignal.reason (deterministically on Node 22).
    if (idle.signal.aborted) throw idle.signal.reason;
    throw err;
  } finally {
    claim.release();
  }
  await runInstallStep('/usr/bin/tar', ['-xzf', archive, '-C', staging], {
    cwd: staging, timeoutMs: 120_000, label: 'Splash could not extract the verified release.', signal,
  });
  await rm(archive, { force: true });
}

async function publishRelease(directory) {
  const finalDirectory = releaseDirectory(SPLASH_VERSION);
  // A failed publication may have left this exact version unpacked without
  // selecting it. Do not overwrite any version actually selected by readers.
  await rm(finalDirectory, { recursive: true, force: true });
  await rename(directory, finalDirectory);
  // A fresh release records its own prepared models; none carry over.
  await atomicWrite(preparedFile(SPLASH_VERSION), '{"models":[],"vision":true}\n');
  await atomicWrite(activeFile(), `${SPLASH_VERSION}\n`);
}
