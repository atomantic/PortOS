/**
 * Manage the loopback MTPLX server under PM2 and re-adopt its launch after a PortOS restart.
 *
 * Starts use cached checkpoints only. Fetching weights is a separate user
 * action. Upstream's privileged fan-control helper stays outside PortOS.
 */

import { lstat, readFile, rm, unlink } from 'node:fs/promises';
import { release } from 'node:os';
import { join } from 'node:path';
import { sleep } from '../lib/fileUtils.js';
import { ServerError } from '../lib/errorHandler.js';
import { launchArgs, normalizeTuning, tuningSpecsFor } from '../lib/localModelTuning.js';
import { LOCAL_RUNTIMES, localEndpointPort, localRuntimeForProvider, isLocalInstanceEndpoint } from '../lib/localProviderRuntime.js';
import { clearLocalServerKey } from '../lib/localServerKeys.js';
import { keyedMtplxLaunch } from '../lib/mtplxKeyedLaunch.js';
import { listMtplxCachedModels, pickMtplxCachedModel } from '../lib/mtplxModels.js';
import { compareMtplxVersions, describeMtplxRuntime, lockedMtplxVersion, readExternalMtplxVersion, mtplxManagedBinary, mtplxVenvDir, readManagedMtplxVersion, resolveMtplxBinary, setMtplxInstallInProgress } from '../lib/mtplxRuntime.js';
import { LOCK_PROFILES } from '../lib/pythonLockProfiles.js';
import { probeOpenAiModels } from '../lib/openAiModelsProbe.js';
import { createRuntimeDaemon, createRuntimeInstallation, pm2ArgValue, MTPLX_APP } from '../lib/managedDaemon.js';
import { persistDaemonLaunchConfig } from './localDaemonLaunchConfig.js';
import { createMtplxCheckpointRunner } from './mtplxCheckpoints.js';
import { isAppleSilicon, isPortInUse } from '../lib/platform.js';
import { findCommandOnPath } from '../lib/processEnv.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { RUNTIMES_PAGE_BREADCRUMB } from '../lib/navManifest.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import * as pm2 from './pm2.js';

export { MTPLX_APP };

const PROBE_TIMEOUT_MS = 1500;
/** Package-manager installs routinely run for minutes. */
const INSTALL_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * The default loopback endpoint the shipped MTPLX provider presets point at.
 * Read from the runtime table rather than re-declared, so the launcher and the
 * readiness probe cannot drift onto different ports.
 */
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(localEndpointPort(LOCAL_RUNTIMES.mtplx.defaultBaseUrl)) || 8000;

/** MTPLX is an Apple-Silicon MLX runtime — nothing to install anywhere else. */
export const MTPLX_UNSUPPORTED_REASON = 'MTPLX runs only on macOS with Apple Silicon (macOS 14 or newer).';
const supportsMtplxInstall = () => isAppleSilicon() && Number(release().split('.')[0]) >= 23;

/**
 * Why an installed MTPLX still cannot be started. Weights are a multi-gigabyte
 * download and stay the user's decision — so a start never fetches them
 * silently, and this names the in-app control that does instead of a terminal
 * command (`services/mtplxModelManager.js`).
 */
const MTPLX_NO_MODEL_ERROR = 'MTPLX has no model weights cached, so its server exits before it binds a port. Use "Download default checkpoint" on the MTPLX card (or search for another MTP model there) to fetch one — a multi-gigabyte download PortOS will not start without you asking — then start MTPLX again.';

const MTPLX_RUNTIME_BOOTSTRAP_ERROR = 'MTPLX\'s own Python runtime failed to bootstrap because Homebrew\'s Python does not provide a working `ensurepip`. Try `brew reinstall python@3.13` (or `brew reinstall --build-from-source youssofal/mtplx/mtplx` to force a rebuild against a working interpreter), then start MTPLX again.';

/**
 * Why an installed MTPLX still cannot be started, one layer below a missing
 * checkpoint: the Homebrew wrapper on PATH has not built its Python venv yet, so
 * its first act would be a multi-hundred-megabyte pip install — inside an
 * eight-second startup window, reported afterwards as a crashed daemon. Same
 * contract as MTPLX_NO_MODEL_ERROR: a large download is a button the user
 * presses, never something a start does behind them.
 */
const MTPLX_RUNTIME_NOT_BOOTSTRAPPED_ERROR = `MTPLX's Python runtime has not been downloaded yet — Homebrew installs a wrapper that fetches it (several hundred megabytes) on first run, and PortOS will not do that inside a server start. Use "Download MTPLX runtime" on the MTPLX card to install the private locked runtime, then start MTPLX again.`;

const isMtplxRuntimeBootstrapFailure = (output) => {
  const text = String(output ?? '');
  return /runtime is not installed|bootstrapping with pip/i.test(text)
    && /ensurepip/i.test(text)
    && /returned non-zero exit status|no module named ensurepip|ensurepip is not available|failed to bootstrap/i.test(text);
};

const installation = createRuntimeInstallation('MTPLX', (busy) => setMtplxInstallInProgress(busy));
const state = { currentConfig: null };
const daemon = createRuntimeDaemon({
  appName: MTPLX_APP, label: 'MTPLX', codePrefix: 'MTPLX', defaultPort: DEFAULT_PORT,
  state, parseConfigFromArgs, pm2, sleep, isPortInUse: (port) => isPortInUse(port),
  probe: async (endpoint) => (await probeOpenAiModels(endpoint, { timeoutMs: PROBE_TIMEOUT_MS })).reachable,
  start: launchMtplxServer,
  onStopped: () => clearLocalServerKey('mtplx'),
  // A multi-gigabyte MLX process can hold its listener through teardown.
  timings: { portRelease: 30_000 },
  wake: {
    emoji: '🚄',
    readSection: () => import('./settings.js').then((m) => m.getSettings())
      .then((settings) => settings?.localLlm?.mtplx ?? null).catch(() => null),
    resolveLaunch: (current, saved) => ({
      port: current?.port ?? saved.port ?? DEFAULT_PORT,
      model: current?.model ?? saved.model ?? null,
      tuning: current?.tuning ?? normalizeTuning('mtplx', saved.raw?.tuning),
    }),
  },
});
const { appendLog, onDemand } = daemon;

/**
 * Reconstructs the launch config from PM2 process args when PortOS restarted
 * while the PM2 process stayed online — same recovery `llamaServerManager` does,
 * so a restart doesn't report a server it started as "external".
 */
function parseConfigFromArgs(args) {
  if (!args) return null;
  const list = Array.isArray(args) ? args : String(args).split(' ');
  if (!list.includes('serve')) return null;
  const port = pm2ArgValue(list, '--port');
  return {
    port: port ? Number(port) : DEFAULT_PORT,
    // Absent means MTPLX was started on its OWN default checkpoint — don't
    // invent a repo id the launch line never carried.
    model: pm2ArgValue(list, '--model'),
    tuning: parseTuningFromArgs(list),
  };
}

/**
 * Recover the tuning knobs from a launch line PortOS is re-adopting.
 *
 * Walks the CATALOG rather than the argv, so a flag PortOS no longer declares
 * cannot come back as a knob, and every value goes through `normalizeTuning` —
 * argv holds strings, while the status payload and the restore path both expect
 * the coerced shape. Empty when nothing was tuned, which reads the same as a
 * server started before tuning existed.
 *
 * This is a READ of a running process, so a value the catalog cannot represent
 * is DROPPED, never clamped. `normalizeTuning` clamps, which is right for user
 * input (the form offered the range) and wrong here: installs upgrade on their
 * own schedule, so a daemon started before a release that tightened a bound is
 * exactly the case this hits — and clamping would report `--depth 4` on the card
 * and hand `--depth 4` to a restore, while the process is demonstrably running
 * `--depth 8`. Absent at least means "PortOS cannot name this", which is true.
 */
function parseTuningFromArgs(list) {
  const raw = {};
  for (const spec of tuningSpecsFor('mtplx')) {
    if (!spec.cli) continue;
    // `launchArgs` renders a boolean as a BARE flag, so its inverse is presence,
    // not the next token — reading one would recover the NEXT flag's name as
    // this knob's value. No MTPLX knob is boolean today; this is here so adding
    // one cannot silently break re-adoption.
    if (spec.type === 'boolean') {
      if (list.includes(spec.cli)) raw[spec.id] = true;
      continue;
    }
    const value = pm2ArgValue(list, spec.cli);
    if (value === null) continue;
    // Outside the declared range: drop rather than let `normalizeTuning` clamp
    // it into a number the daemon is not running with. (An enum value the
    // catalog no longer lists is already dropped there, for the same reason.)
    if (spec.type === 'number' && !withinDeclaredRange(spec, value)) continue;
    raw[spec.id] = value;
  }
  return normalizeTuning('mtplx', raw);
}

const withinDeclaredRange = (spec, raw) => {
  const num = Number(raw);
  return Number.isFinite(num) && num >= (spec.min ?? -Infinity) && num <= (spec.max ?? Infinity);
};

export const getMtplxServerEndpoint = daemon.getEndpoint;

/**
 * The `--context-window` the running MTPLX server was launched with, or `null`
 * when it was not set (MTPLX then reads the window from the model config, which
 * PortOS cannot see) — no endpoint probe, no PM2 log fetch.
 */
export async function getMtplxContextWindow() {
  if (!usesInstallSidecars()) return null;
  if (!state.currentConfig) await daemon.readLaunch();
  const window = Number(state.currentConfig?.tuning?.contextWindow);
  return Number.isFinite(window) && window > 0 ? Math.floor(window) : null;
}

// Only inspect the cache after the runtime is ready. Invoking the Homebrew
// wrapper earlier could trigger a large bootstrap download on a status read.
export async function getMtplxServerStatus({ includeLogs } = {}) {
  if (!usesInstallSidecars()) return {
    state: 'unavailable', reason: ISOLATED_SIDECARS_REASON, supported: false, unsupportedReason: ISOLATED_SIDECARS_REASON,
    installed: false, running: false, online: false, managed: false, endpoint: null, config: null, recentLogs: [],
  };
  const binaryPath = resolveMtplxBinary();
  const installed = Boolean(binaryPath);
  // The platform gate is about what PortOS may INSTALL, never about what is
  // already there: a binary on PATH (or a server answering) is proof enough that
  // this host runs it, and reporting "macOS only" over a working install would
  // be a false negative.
  const supported = installed || supportsMtplxInstall();

  const base = await daemon.getStatusBase({ installed, includeLogs });

  // Reading the wrapper, never running it — see `lib/mtplxRuntime.js`.
  const runtime = installed ? await describeMtplxRuntime(binaryPath) : null;
  const runtimeReady = runtime ? runtime.ready : false;

  // `models: null` means the cache could NOT be read — deliberately not the same
  // as `[]` (read, and empty). Only the latter blocks a start.
  const cache = installed && runtimeReady ? await listMtplxCachedModels({ reuseProbe: !includeLogs }) : { models: null, error: null };

  // Versions are read from dist-info, never by running the binary. PortOS's private runtime follows
  // the lock exactly, so any difference offers an update. A Homebrew or pip install is the user's own:
  // only an OLDER one is flagged, and the fix is installing the private runtime (which then takes
  // precedence) while leaving theirs untouched. Either way an outdated runtime keeps working.
  const managedRuntime = installed && binaryPath === mtplxManagedBinary();
  const runtimeVersion = !installed ? null
    : managedRuntime ? await readManagedMtplxVersion()
      : await readExternalMtplxVersion(binaryPath, runtime?.venvPath);
  const lockedVersion = installed
    ? lockedMtplxVersion(await readFile(LOCK_PROFILES['mtplx-mlx'].lockFile, 'utf8').catch(() => ''))
    : null;
  const runtimeOutdated = Boolean(runtimeVersion && lockedVersion && (managedRuntime
    ? runtimeVersion !== lockedVersion
    : compareMtplxVersions(runtimeVersion, lockedVersion) < 0));

  return {
    ...base,
    supported,
    unsupportedReason: supported ? null : MTPLX_UNSUPPORTED_REASON,
    // Installed ≠ runnable: the Homebrew binary is a wrapper that downloads the
    // real runtime on first use. The card needs the two apart so it offers the
    // download instead of a Start button that is guaranteed to fail.
    runtimeReady,
    runtimeVersion,
    lockedVersion,
    runtimeManaged: managedRuntime,
    canUninstall: managedRuntime && !installation.busy() && !base.running && base.managed === false,
    runtimeOutdated,
    // A tuning trial can leave flags active. Only report a managed launch.
    tuningFlags: base.managed === true ? launchArgs('mtplx', state.currentConfig?.tuning) : [],
    idleMinutes: await onDemand.idleMinutes(),
    keepLoaded: await onDemand.keepLoaded(),
    // What a lazy start will launch on, so the card's fields show the saved
    // choice rather than resetting to "Auto" on every page load.
    launch: await onDemand.savedLaunch().then(({ model, port, raw }) => ({ model, port, tuning: normalizeTuning('mtplx', raw?.tuning) })),
    cachedModels: (cache.models || []).map((m) => m?.repo_id).filter(Boolean),
    // The same cache, with what the manage-checkpoints UI needs to let a user
    // free the disk: how big each pack is, and whether it is actually servable
    // (an interrupted pull leaves a directory that lists but cannot load).
    cachedModelRows: (cache.models || [])
      .filter((m) => m?.repo_id)
      .map((m) => ({
        repo: m.repo_id,
        sizeBytes: Number.isFinite(Number(m.size_bytes)) ? Number(m.size_bytes) : null,
        hasRuntimeContract: m.has_runtime_contract === true,
        // `validation.ok` absent means an older `mtplx models` that did not
        // report one — treat that as usable rather than flagging every row.
        valid: m.validation?.ok !== false,
      })),
    cacheError: cache.error,
  };
}

/**
 * Caller-triggered install into PortOS's private virtualenv. Never executes a
 * Homebrew wrapper: its deferred pip bootstrap resolves an unconstrained graph.
 * Ready external installs remain usable through resolveMtplxBinary().
 */
export function installMtplx({ onProgress = () => {} } = {}) {
  if (!usesInstallSidecars()) {
    return Promise.reject(new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'SIDECAR_UNAVAILABLE' }));
  }
  if (!supportsMtplxInstall()) {
    return Promise.reject(new ServerError(MTPLX_UNSUPPORTED_REASON, { status: 400, code: 'MTPLX_UNSUPPORTED_PLATFORM' }));
  }
  return installation.change(installLockedMtplx, onProgress);
}

export async function uninstallMtplx() {
  if (!usesInstallSidecars()) throw new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'SIDECAR_UNAVAILABLE' });
  return installation.change(() => onDemand.runStart(removeMtplxVenv));
}

async function removeMtplxVenv() {
  const venv = mtplxVenvDir();
  const stat = await lstat(venv).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isDirectory() || resolveMtplxBinary() !== mtplxManagedBinary()) {
    throw new ServerError('There is no PortOS-managed MTPLX environment to uninstall.', {
      status: 409, code: 'MTPLX_NOT_MANAGED',
    });
  }
  const { port: savedPort } = await onDemand.savedLaunch();
  await daemon.assertStoppedForUninstall(savedPort);
  await rm(venv, { recursive: true });
  return { success: true, message: 'PortOS-managed MTPLX uninstalled. Checkpoints and provider settings were kept.' };
}

async function installLockedMtplx(onProgress) {
  const emit = (message) => onProgress({ event: 'progress', message });
  const { resolvePatchedUv } = await import('../lib/pythonSetup.js');
  const resolved = await resolvePatchedUv(({ message }) => emit(message));
  if (!resolved.ok) throw new ServerError(resolved.reason, { status: 400, code: 'MTPLX_INSTALLER_UNAVAILABLE' });
  emit('Installing the hash-pinned MTPLX runtime in a private environment…');
  const python = join(mtplxVenvDir(), 'bin', 'python3');
  const steps = [
    // Native managed Python avoids an ambient 3.15 or Rosetta interpreter
    // selecting a different dependency marker set from the arm64 lock.
    ['venv', '--python', 'cpython-3.11-macos-aarch64-none', '--managed-python', '--allow-existing', mtplxVenvDir()],
    // sync consumes the complete set without dependency resolution, and removes
    // packages left over from an older runtime. Reinstall MTPLX so retries also
    // restore an entry point removed after a failed sync. Builders never run.
    ['pip', 'sync', '--python', python, '--require-hashes', '--only-binary', ':all:', '--reinstall-package', 'mtplx', LOCK_PROFILES['mtplx-mlx'].lockFile],
  ];
  for (const args of steps) {
    const result = await runStreamingCommand(resolved.uv, args, emit, { timeoutMs: INSTALL_TIMEOUT_MS });
    if (!result.success) {
      // A failed sync may have written the entry point before all dependencies.
      // Do not advertise that partial runtime as installed on the next poll.
      if (args[0] === 'pip') await unlink(mtplxManagedBinary()).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      throw new ServerError(`MTPLX install failed: ${result.error}`, { status: 502, code: 'MTPLX_INSTALL_FAILED' });
    }
  }
  if (!findCommandOnPath(mtplxManagedBinary())) {
    throw new ServerError('MTPLX installation did not create an executable. Retry the runtime installation.', { status: 502, code: 'MTPLX_INSTALL_FAILED' });
  }
  return { success: true, message: 'MTPLX installed' };
}

/**
 * Resolve which cached checkpoint `mtplx serve` should be started on.
 *
 * `mtplx serve` defaults `--model` to ONE hard-coded repo id and exits 1 before
 * binding when that repo is not cached — even on a machine holding a different
 * MTP model that would have served fine. So ask the cache first and name what is
 * actually there.
 *
 * Returns `{ model }` (possibly `null` = fall through to MTPLX's own default
 * because the cache could not be READ) or `{ error }`.
 */
async function resolveStartModel(requested, emit) {
  if (requested) return { model: requested };
  const cache = await listMtplxCachedModels();
  if (cache.models === null) {
    emit(`Could not read MTPLX's model cache (${cache.error}) — starting with its default model.`);
    return { model: null };
  }
  if (cache.models.length === 0) return { error: MTPLX_NO_MODEL_ERROR };
  const model = pickMtplxCachedModel(cache.models);
  if (!model) {
    const count = cache.models.length;
    return { error: `MTPLX's cache holds ${count} model${count === 1 ? '' : 's'}, but none passed its own file check — an interrupted download leaves a partial pack behind. Remove it on the MTPLX card and download the checkpoint again, then try again.` };
  }
  return { model };
}

// Share the wake slot so an explicit start cannot delete an in-flight launch.
export const startMtplxServer = (options = {}) => onDemand.runStart(() => launchMtplxServer(options));

// Called only under the start slot. MTPLX serves on loopback, with no host
// argument. Keep the normalized tuning in the snapshot for exact rollback.
async function launchMtplxServer(options = {}) {
  if (!usesInstallSidecars()) throw new ServerError(ISOLATED_SIDECARS_REASON, { status: 503, code: 'SIDECAR_UNAVAILABLE' });
  const { port = DEFAULT_PORT, model: requestedModel = null, tuning = null, temporary = false, waitMs, onProgress = () => {} } = options;
  const normalizedTuning = normalizeTuning('mtplx', tuning);
  const emit = (line) => { appendLog(line); onProgress(line); };

  const binaryPath = resolveMtplxBinary();
  if (!binaryPath) {
    throw new ServerError(
      'The `mtplx` binary was not found on PATH. Install it from this card, then try again.',
      { status: 400, code: 'MTPLX_NOT_INSTALLED' }
    );
  }

  // A start never performs a large silent download — the same limit that keeps
  // it off model weights. Launching the wrapper before its venv exists would
  // hand PM2 a process whose first act is a pip install, judged (and killed) by
  // an eight-second startup window and reported as a crashed daemon.
  if (!(await describeMtplxRuntime(binaryPath)).ready) {
    throw new ServerError(MTPLX_RUNTIME_NOT_BOOTSTRAPPED_ERROR, { status: 400, code: 'MTPLX_RUNTIME_NOT_BOOTSTRAPPED' });
  }

  const endpoint = await daemon.assertPortFree({
    host: DEFAULT_HOST,
    port,
    portAdvice: 'Point MTPLX at a different port before starting it.',
  });

  daemon.resetLogs();

  const resolved = await resolveStartModel(requestedModel, emit);
  if (resolved.error) throw new ServerError(resolved.error, { status: 400, code: 'MTPLX_NO_CACHED_MODEL' });
  const model = resolved.model;
  if (model) emit(`Serving the cached MTPLX model ${model}.`);

  // `mtplx start` is interactive (it prompts for a model); `serve` is the
  // API-only server, which is the half PortOS talks to. The daemon must bind
  // where the PROVIDER points — a user who moved MTPLX to 8010 would otherwise
  // get a second server on 8000 that nothing talks to.
  const tuningArgs = launchArgs('mtplx', normalizedTuning);
  const args = ['serve', '--port', String(port), ...(model ? ['--model', model] : []), ...tuningArgs];
  state.currentConfig = { port, model, tuning: normalizedTuning };
  appendLog(`Starting: mtplx ${args.join(' ')}`);

  console.log(`🚄 MTPLX starting on ${DEFAULT_HOST}:${port}${model ? ` (model ${model})` : ' (MTPLX default model)'}${tuningArgs.length ? ` with ${tuningArgs.join(' ')}` : ''}`);

  // Keep the tuning so an on-demand restart after an idle stop replays the
  // assessed launch line (#8105). An older saved launch without it is untuned.
  const launch = await keyedMtplxLaunch({ binaryPath, args, port });
  return daemon.launch({
    ...launch, endpoint, waitMs,
    describeExit: (lines) => isMtplxRuntimeBootstrapFailure(lines.join('\n'))
      ? MTPLX_RUNTIME_BOOTSTRAP_ERROR
      : null,
    onStarted: temporary ? undefined : () => persistDaemonLaunchConfig({ key: 'mtplx', label: 'MTPLX', launch: { port, model, tuning: normalizedTuning } }),
  }).catch(async (error) => {
    // Only a dead process: a later failure can leave the server running with this key.
    if (error.code === 'MTPLX_EXITED') await clearLocalServerKey('mtplx');
    throw error;
  });
}

export const stopMtplxServer = () => onDemand.runStart(() => daemon.stop());

/** Relaunch only a managed, named checkpoint. A null model could select different weights on restart. */
export async function relaunchMtplxServerWithTuning(tuning = {}) {
  if (!usesInstallSidecars()) return { applied: false, reason: ISOLATED_SIDECARS_REASON, config: null };
  const normalized = normalizeTuning('mtplx', tuning);
  const knobs = Object.entries(normalized);
  if (knobs.length === 0) {
    return { applied: false, reason: 'no launch knobs were requested', config: state.currentConfig };
  }
  // Gated on the RENDERED flags, not the knob count: a knob can normalize to a
  // value that renders nothing (a boolean set to false — a CLI has no spelling
  // for "explicitly off"). Relaunching on that would run daemon defaults while
  // the caller records `tuningApplied: true`, which is the un-applied-but-claimed
  // reading this whole path exists to prevent.
  if (launchArgs('mtplx', normalized).length === 0) {
    return { applied: false, reason: 'that tuning renders no `mtplx serve` flag, so there is nothing to relaunch with', config: state.currentConfig };
  }

  // The status read sits inside the slot too, so a relaunch queued behind a
  // wake reads the configuration that wake brought up (#12723).
  return onDemand.runStart(() => relaunchWithTuning(normalized, knobs));
}

async function relaunchWithTuning(normalized, knobs) {
  const status = await getMtplxServerStatus();
  if (!status.running) {
    return { applied: false, reason: 'MTPLX is not running, so PortOS has no checkpoint to relaunch with', config: null };
  }
  // `null` is "PM2 could not be read", NOT "someone else started it". Collapsing
  // the two would tell a user their own managed daemon is external — a
  // misdiagnosis that points them at the wrong fix. Refusing is still right:
  // PortOS must not stop a process it cannot prove it owns.
  if (status.managed === null) {
    return {
      applied: false,
      reason: 'PortOS could not read PM2, so it cannot tell whether it owns this MTPLX server',
      config: status.config || null,
    };
  }
  if (!status.managed) {
    return {
      applied: false,
      reason: `MTPLX was started outside PortOS — start it from ${RUNTIMES_PAGE_BREADCRUMB} to let PortOS apply tuning`,
      config: status.config || null,
    };
  }
  if (!status.config?.model) {
    return {
      applied: false,
      reason: `MTPLX is serving its own default checkpoint, which PortOS cannot name — restart it on a chosen checkpoint from ${RUNTIMES_PAGE_BREADCRUMB} to let PortOS apply tuning`,
      config: status.config || null,
    };
  }

  const previous = status.config;
  // Replace tuning so each measurement uses exactly its labelled knobs.
  // Merging would carry flags forward from the preceding trial.
  const next = { ...previous, tuning: normalized };
  console.log(`🚄 MTPLX: relaunching to apply tuning (${knobs.map(([k, v]) => `${k}=${v}`).join(', ')})`);

  const result = await daemon.relaunch(next, previous, { describeFailure: launchFailureReason, rememberFailure: true });
  return { applied: result.ok, reason: result.reason ?? null, config: result.config };
}

export const runOnMtplxCheckpoint = createMtplxCheckpointRunner({
  onDemand, getMtplxServerStatus, endpointFor: daemon.endpointFor, defaultPort: DEFAULT_PORT, probeTimeoutMs: PROBE_TIMEOUT_MS,
  stopMtplxServer: daemon.stop, waitForPortRelease: daemon.waitForPortRelease, launchMtplxServer,
  restorePrevious: (previous, failure, options) => daemon.restorePrevious({ ...previous, ...options }, failure),
});

// A pre-launch guard (for example a busy port) never exercised the flags.
const launchFailureReason = (err) => (err?.code === 'MTPLX_EXITED'
  ? `MTPLX rejected that tuning: ${err.message}`
  : `PortOS could not start MTPLX with that tuning: ${err?.message || 'relaunch failed'}`);

export const _resetMtplxServerStateForTests = daemon.resetForTests;
export const waitForMtplxReady = daemon.waitForReady;
export const ensureMtplxRunning = daemon.ensureRunning;
export const getMtplxSavedLaunch = onDemand.savedLaunch;

export function isMtplxProvider(provider) {
  // API providers reach MTPLX directly, while OpenCode TUI providers carry
  // the same local endpoint and need the exact same lazy wake-up before the
  // TUI is spawned.
  if (!provider || !['api', 'cli', 'tui'].includes(provider.type)) return false;
  const localRuntime = localRuntimeForProvider(provider);
  if (localRuntime?.kind === 'mtplx') return true;
  if (!isLocalInstanceEndpoint(provider.endpoint)) return false;
  // Only a live managed port identifies this daemon. Other local APIs
  // routinely use MTPLX's default port too.
  return onDemand.servesPort(provider, state.currentConfig?.port);
}

// Only inference refreshes idle time. A status read must never wake the daemon.
export async function ensureMtplxProviderReady(provider) {
  if (!isMtplxProvider(provider)) return { success: true };
  const { ready, reason } = await ensureMtplxRunning();
  return ready ? { success: true } : { success: false, error: reason };
}
