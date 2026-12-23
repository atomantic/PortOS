/**
 * Local entailment ("jev") scoring service.
 *
 * PortOS's decision primitive for CLOSED-SET questions over untrusted external
 * text. Where `untrustedContent.js` asks a chat model to generate an answer,
 * this hands a premise and a fixed list of hypotheses to a pinned NLI
 * cross-encoder and gets back a per-hypothesis entailment distribution. No text
 * generation, no tool surface, no provider quota.
 *
 * Two things distinguish it from `modelAbuseGuard.js`, which it otherwise
 * mirrors file for file:
 *
 *  1. The Python helper is a long-lived SIDECAR on a loopback port, not a
 *     process per item. A 9 GB checkpoint cannot be re-imported per call.
 *  2. It ABSTAINS. `decide()` returns `abstained: true` whenever the top two
 *     hypotheses are too close to separate, and a caller is required to treat
 *     that as "ask something else", never as "take the top one anyway".
 *
 * Nothing here runs at boot. The sidecar starts on the first `scoreHypotheses`
 * call and an idle timer reaps it — see the AI Provider Usage Policy in
 * AGENTS.md.
 */

import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { registerShutdownHook } from '../lib/lifecycle/shutdownHooks.js';
import { notifyJevChanged } from './jevEvents.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from '../lib/childProcess.js';
import { PATHS, safeJSONParse } from '../lib/fileUtils.js';
import { findCachedRepoFiles, getHfCacheRoot } from '../lib/hfCache.js';
import { isHostShuttingDown } from '../lib/hostShutdown.js';
import {
  JEV_IDLE_UNLOAD_MS,
  JEV_MAX_RESPONSE_CHARS,
  JEV_MODEL,
  JEV_PYTHON_IMPORTS,
  JEV_PYTHON_PACKAGES,
  JEV_REQUEST_TIMEOUT_MS,
  JEV_REQUIRED_FILES,
  JEV_SIDECAR_FAILURE_CODES,
  JEV_START_TIMEOUT_MS,
  decideFromScores,
  jevScoreRequestSchema,
  jevStageReadiness,
  normalizeJevScores,
} from '../lib/jev.js';
import { PORTS } from '../lib/ports.js';
import { createChildStopTracker } from '../lib/childStopTracker.js';
import { buildOfflinePythonEnv } from '../lib/setupScript/offlinePythonRuntime.js';
import { safeChildProcessOptions } from '../lib/processEnv.js';
import { detectVenvBasePythonSync, isBasePythonSupported } from '../lib/pythonSetup.js';
import { withSpawnCwdEnv } from '../lib/spawnCwd.js';
import { createOfflinePythonRuntime } from './offlinePythonRuntime.js';
// One path helper, from the leaf that owns the directory. Re-deriving
// `data/jev/heads` here is how the sidecar's `--heads-dir` and the store's
// writes end up pointing at two different directories — and taking it from the
// STORE instead would drag the head schema into this module's static closure.
import { jevHeadsDir } from '../lib/jevPaths.js';

const HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'run_jev.py');
const SIDECAR_ORIGIN = `http://127.0.0.1:${PORTS.JEV}`;
const RUNTIME_PROBE_TIMEOUT_MS = 30_000;
const HEALTH_POLL_INTERVAL_MS = 1_000;
const HEALTH_PROBE_TIMEOUT_MS = 5_000;

// Sidecar state. `startInFlight` is the single-start guard: two concurrent
// first-callers must produce exactly ONE process, not two competing 9 GB loads.
let sidecar = null;
let startInFlight = null;
// Stop invalidates startup even before it has a child handle.
let startGeneration = 0;
let idleTimer = null;
// The child between spawn and its first healthy /health. `sidecar` is not set
// yet, so without this a stop during a cold start (an operator unload, a test
// teardown) would leave a 9 GB load running with nothing holding its handle.
let startingProc = null;
const sidecarStops = createChildStopTracker();

const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

// A SEPARATE virtualenv from Prompt Guard's, on purpose: two independent
// boundaries must not share one dependency resolution, and repairing one must
// never be able to break the other.
const runtime = createOfflinePythonRuntime({
  venvName: 'venv-jev',
  timeoutMs: RUNTIME_PROBE_TIMEOUT_MS,
  imports: JEV_PYTHON_IMPORTS,
  packages: JEV_PYTHON_PACKAGES,
  subject: 'scorer',
  repairLabel: 'jev',
  timeoutAction: 'Let local workloads finish, then refresh jev status.',
  model: {
    repository: JEV_MODEL.repository,
    revision: JEV_MODEL.revision,
    requiredFiles: JEV_REQUIRED_FILES,
  },
  codes: {
    pythonUnavailable: 'jev-python-unavailable',
    runtimeInstallFailed: 'jev-runtime-install-failed',
    modelDownloadFailed: 'jev-model-download-failed',
    installIncomplete: 'jev-install-incomplete',
    installFailed: 'jev-install-failed',
  },
  messages: {
    venvStage: 'Preparing the dedicated jev runtime…',
    packagesStart: 'Installing the fixed scorer runtime packages…',
    packagesReady: 'Scorer runtime packages are ready.',
    packagesError: 'Scorer runtime package installation failed.',
    packagesProgress: 'Installing scorer runtime packages…',
    modelStart: 'Downloading the pinned jev model snapshot…',
    modelError: 'jev model download failed.',
    modelProgressFallback: 'Downloading jev…',
    modelComplete: 'Pinned jev model snapshot downloaded.',
    installComplete: 'jev is ready for closed-set scoring.',
  },
  // No token stage: openjev is ungated and MIT-licensed.
  async verifyInstall({ failInstall, getRuntimeIssue }) {
    const status = await getJevStatus();
    if (!status.ready) return failInstall('jev-install-incomplete', getRuntimeIssue() || undefined);
    return { ok: true, ...status };
  },
  onInstallFinally: () => notifyJevChanged('status'),
});

export { buildOfflinePythonEnv as buildJevEnv } from '../lib/setupScript/offlinePythonRuntime.js';

/**
 * How to run Python inside the dedicated jev venv, or null when it is absent.
 *
 * Returns `{ pythonPath, options }` — the interpreter AND the hardened spawn
 * options together, because that pairing IS the guarantee: no API keys, no
 * forge token, no MCP or provider variables, no arbitrary PYTHONPATH, and
 * `HF_HUB_OFFLINE=1` so a missing file fails rather than downloading.
 *
 * One function rather than exporting `jevPythonPath` and `buildJevEnv` for a
 * caller to recompose: `startSidecar` below and `services/jevTraining.js` both
 * use it, so a future change to the hardening cannot land in one and leave the
 * other describing a process that is not the one running.
 */
export function jevVenvSpawnTarget(overrides = {}) {
  const pythonPath = runtime.availablePython();
  if (!pythonPath) return null;
  const cwd = dirname(pythonPath);
  return {
    pythonPath,
    options: safeChildProcessOptions({
      cwd,
      env: withSpawnCwdEnv(buildOfflinePythonEnv(), cwd),
      ...overrides,
    }),
  };
}

/**
 * Operator-safe status only. Runtime paths and exception text are
 * intentionally omitted from the API contract.
 *
 * Observational: importing packages is permitted here, but no model is loaded
 * and no download runs. A status refresh never starts the sidecar.
 *
 * `reuseProbe` answers from a package probe that failed within the last minute
 * instead of importing torch again; Settings › Software sets it so a broken
 * runtime cannot spend that page's probe budget on every load.
 */
export async function getJevStatus({ reuseProbe = false } = {}) {
  if (!usesInstallSidecars()) return { ...JEV_MODEL, ready: false, resident: false, available: false, reason: ISOLATED_SIDECARS_REASON };
  const files = await findCachedRepoFiles(JEV_MODEL.repository, JEV_REQUIRED_FILES, {
    revision: JEV_MODEL.revision,
  });
  const pythonPath = runtime.availablePython();
  const modelCached = Array.isArray(files);
  const venvReady = Boolean(pythonPath);
  const pythonAvailable = await isBasePythonSupported(detectVenvBasePythonSync(), { env: buildOfflinePythonEnv(), cache: reuseProbe });
  const runtimeReady = await runtime.isRuntimeReady(pythonPath, { reuseFailure: reuseProbe });
  const { stages, ready } = jevStageReadiness({ pythonAvailable, venvReady, runtimeReady, modelCached });
  const installationPresent = modelCached || venvReady || existsSync(runtime.paths.venvDir)
    || existsSync(runtime.paths.fallbackVenvDir)
    || existsSync(join(getHfCacheRoot(), `models--${JEV_MODEL.repository.replaceAll('/', '--')}`));
  return {
    ...JEV_MODEL,
    modelCached,
    runtimeReady,
    pythonAvailable,
    venvReady,
    stages,
    ready,
    runtimeIssue: runtime.getRuntimeIssue(),
    lastInstallFailure: runtime.getLastInstallFailure(),
    resident: sidecar !== null,
    port: PORTS.JEV,
    expectedPackages: [...JEV_PYTHON_PACKAGES],
    setupState: ready ? 'ready' : installationPresent ? 'incomplete' : 'not-installed',
  };
}

/**
 * Install the fixed scorer and its private runtime. There are no request
 * parameters for repository, revision, package, or destination: all of those
 * are owned by the static contract in `lib/jev.js`.
 */
export function installJev({ onEvent } = {}) {
  return runtime.install({ onEvent });
}

export function cancelJevInstall() {
  runtime.cancelInstall();
}

// ── Sidecar lifecycle ─────────────────────────────────────────────────────

function clearIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

/**
 * Stop the sidecar and free its weights. Safe to call when nothing is running.
 *
 * Exported because the idle reaper, an explicit operator unload, and test
 * teardown all need exactly this, and a module that keeps a 9 GB process alive
 * with no way to end it is a resource leak with a UI.
 */
export function stopJevSidecar() {
  if (!usesInstallSidecars()) return false;
  startGeneration += 1;
  clearIdleTimer();
  const running = sidecar;
  const starting = startingProc;
  sidecar = null;
  startingProc = null;
  startInFlight = null;
  sidecarStops.stop(running?.proc, 'JEV sidecar');
  sidecarStops.stop(starting, 'JEV sidecar');
  if (running !== null || starting !== null) notifyJevChanged('status');
  return running !== null || starting !== null;
}

export const isJevSidecarRunning = () => sidecar !== null;
export const drainJevSidecarStops = sidecarStops.drain;

function armIdleReaper() {
  clearIdleTimer();
  // Outside the request lifecycle: an uncaught throw here would take the whole
  // Node process down, so the callback owns its failures (Code Conventions).
  idleTimer = setTimeout(() => {
    try {
      stopJevSidecar();
      console.log('💤 jev sidecar unloaded after idle timeout');
    } catch (error) {
      console.error(`❌ jev idle unload failed: ${error.message}`);
    }
  }, JEV_IDLE_UNLOAD_MS);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

async function probeHealth(timeoutMs = HEALTH_PROBE_TIMEOUT_MS) {
  const response = await fetch(`${SIDECAR_ORIGIN}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    .catch(() => null);
  if (!response?.ok) return null;
  const parsed = await response.json().catch(() => null);
  return parsed?.ready === true ? parsed : null;
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * Spawn the sidecar and wait for it to report a loaded model.
 *
 * Wrapped by `ensureSidecar`'s single-flight promise, so this never runs twice
 * concurrently — two 9 GB loads racing for the same port would leave one of
 * them bound to nothing and the other reaped by a caller that never saw it.
 */
async function startSidecar(generation) {
  const target = jevVenvSpawnTarget({ stdio: ['ignore', 'pipe', 'pipe'] });
  if (!target) return failure('jev-not-installed');
  const files = await findCachedRepoFiles(JEV_MODEL.repository, JEV_REQUIRED_FILES, { revision: JEV_MODEL.revision });
  if (generation !== startGeneration || isHostShuttingDown()) return failure('jev-start-failed');
  if (!files?.[0]) return failure('jev-not-installed');
  // Every required file sits in the pinned subfolder, so its parent IS the
  // directory `from_pretrained` loads.
  const modelDir = dirname(files[0]);
  // Where adopted project heads live. Passed as a path, never created here: the
  // head store owns that directory, and the sidecar resolves a head inside it
  // per request rather than latching its existence at start-up — so a head
  // adopted while the sidecar is resident is reachable without a cold start.
  const headsDir = jevHeadsDir();

  const proc = spawn(
    target.pythonPath,
    [
      HELPER_SCRIPT,
      '--model-dir', modelDir,
      '--port', String(PORTS.JEV),
      '--host', '127.0.0.1',
      '--model-id', JEV_MODEL.id,
      '--revision', JEV_MODEL.revision,
      '--heads-dir', headsDir,
    ],
    target.options,
  );
  startingProc = proc;
  let exited = false;
  // Outside the request lifecycle: these handlers must not throw.
  proc.on('error', () => { exited = true; });
  proc.on('close', (code) => {
    exited = true;
    if (startingProc === proc) startingProc = null;
    if (sidecar?.proc === proc) {
      sidecar = null;
      clearIdleTimer();
      notifyJevChanged('status');
    }
    if (code) console.error(`❌ jev sidecar exited with code ${code}`);
  });
  // Drained, never retained: a dependency exception can carry the premise or a
  // private path, and stderr would otherwise fill the pipe buffer and wedge
  // the child once it exceeded it.
  proc.stdout?.resume();
  proc.stderr?.resume();

  const deadline = Date.now() + JEV_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // `startingProc` moving off this child means a stop landed mid-start.
    if (exited || generation !== startGeneration || startingProc !== proc) return failure('jev-start-failed');
    const health = await probeHealth();
    // Stop, exit, or a replacement start may have won while health was pending.
    if (exited || generation !== startGeneration || startingProc !== proc) return failure('jev-start-failed');
    if (health) {
      startingProc = null;
      sidecar = { proc, device: typeof health.device === 'string' ? health.device : null };
      armIdleReaper();
      notifyJevChanged('status');
      console.log(`🧮 jev sidecar ready on 127.0.0.1:${PORTS.JEV} (${sidecar.device || 'unknown device'})`);
      return { ok: true };
    }
    await delay(HEALTH_POLL_INTERVAL_MS);
  }
  if (startingProc === proc) {
    startingProc = null;
    sidecarStops.stop(proc, 'JEV sidecar');
  }
  return failure('jev-start-failed');
}

function ensureSidecar() {
  if (!usesInstallSidecars()) return Promise.resolve(failure('jev-unavailable', { reason: ISOLATED_SIDECARS_REASON }));
  if (isHostShuttingDown()) return Promise.resolve(failure('jev-start-failed'));
  if (sidecar) { armIdleReaper(); return Promise.resolve({ ok: true }); }
  // Single in-flight start. Cleared in `finally` so a failed start does not
  // pin every later caller to the same rejection.
  if (!startInFlight) {
    const pending = startSidecar(startGeneration).finally(() => {
      if (startInFlight === pending) startInFlight = null;
    });
    startInFlight = pending;
  }
  return startInFlight;
}

// ── Scoring ───────────────────────────────────────────────────────────────

/**
 * Score a premise against a list of hypotheses.
 *
 * Returns the per-hypothesis entailment distribution in REQUEST ORDER, or a
 * failure code. Never a Python traceback, never the premise, never a path.
 *
 * `head` names an adopted project-specific head (`services/jevHeads.js`) to
 * apply in place of the checkpoint's own classifier, on the SAME frozen
 * encoder. It is a slug the server resolved, never a caller-supplied path, and
 * it is deliberately absent from `jevScoreRequestSchema`: which classifier
 * answers a decision is an install-level adoption, not something an HTTP body
 * may choose. The response shape is identical either way, so everything
 * downstream — margins, abstention floors — is unchanged.
 */
export async function scoreHypotheses({ premise, hypotheses, head = null, timeoutMs = JEV_REQUEST_TIMEOUT_MS, warmOnly = false } = {}) {
  const parsed = jevScoreRequestSchema.safeParse({ premise, hypotheses });
  if (!parsed.success) {
    // The one length failure an operator can act on gets its own code; every
    // other malformed input is a caller bug.
    const tooLarge = typeof premise === 'string' && parsed.error.issues.some((issue) => issue.path[0] === 'premise' && issue.code === 'too_big');
    return failure(tooLarge ? 'jev-premise-too-large' : 'jev-request-invalid');
  }

  // Shadow consumers must not start the model or renew its idle lease.
  const started = warmOnly
    ? sidecar && usesInstallSidecars() && !isHostShuttingDown() ? { ok: true } : failure('jev-unavailable')
    : await ensureSidecar();
  if (!started.ok) return started;

  const response = await fetch(`${SIDECAR_ORIGIN}/score`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      premise: parsed.data.premise,
      hypotheses: parsed.data.hypotheses,
      ...(typeof head === 'string' && head ? { head } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error) => (error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : null));

  if (response === 'timeout') return failure('jev-timeout');
  if (!response) return failure('jev-start-failed');
  if (!warmOnly) armIdleReaper();

  const body = await response.text().catch(() => null);
  if (typeof body !== 'string' || body.length > JEV_MAX_RESPONSE_CHARS) return failure('jev-response-invalid');
  // The sidecar's own codes are already operator-safe; anything else it could
  // say is not, so an unrecognized body collapses to one code.
  if (!response.ok) return failure(safeErrorCode(body));
  const wire = safeJSONParse(body, null, { allowArray: false, logError: false });
  return normalizeJevScores(wire, { hypotheses: parsed.data.hypotheses });
}

function safeErrorCode(body) {
  const parsed = safeJSONParse(body, null, { allowArray: false, logError: false });
  return JEV_SIDECAR_FAILURE_CODES.includes(parsed?.error) ? parsed.error : 'jev-response-invalid';
}

/**
 * Ask the scorer to pick one of `options`, or to abstain.
 *
 * `abstained: true` means the top two options were within `minMargin` of each
 * other. The caller MUST fall back (ask a chat model, do nothing) — picking
 * the top option anyway discards the only signal this service adds over a
 * coin flip.
 */
export async function decide({ premise, options, minMargin, head = null } = {}) {
  // Checked BEFORE scoring: a single option has no runner-up, so there is no
  // margin to compute and no reason to pay for a forward pass to learn that.
  if (!Array.isArray(options) || options.length < 2) return failure('jev-request-invalid');
  const scored = await scoreHypotheses({ premise, hypotheses: options, head });
  if (!scored.ok) return scored;
  return decideFromScores(scored.scores, minMargin);
}

registerShutdownHook('jev:stop', stopJevSidecar);
registerShutdownHook('jev:drain', drainJevSidecarStops);
