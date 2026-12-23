/**
 * The shadow guard candidate's runtime (#21704): explicit install and removal,
 * status, and scoring on a warm worker.
 *
 * The candidate is measured beside Prompt Guard 2 and never acts. This module
 * has no export that returns a screening verdict to a caller of the guard, and
 * nothing in it reads a setting: an installed candidate is scored in shadow, an
 * absent one is not, and that is the whole of its configuration.
 *
 * Everything it owns lives in one private directory, `data/python/prompt-guard-candidate/`:
 * a virtualenv built from the same hash-pinned lock as Prompt Guard, the five
 * pinned model files, and the marker a verified install writes last. Removal
 * deletes that directory. Nothing here runs at boot.
 */

import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite, ensureDir, PATHS, rmGuarded } from '../lib/fileUtils.js';
import {
  MODEL_ABUSE_GUARD_CANDIDATE,
  MODEL_ABUSE_GUARD_CANDIDATE_FILES,
  MODEL_ABUSE_GUARD_CANDIDATE_IDLE_UNLOAD_MS,
  MODEL_ABUSE_GUARD_MAX_INPUT_CHARS,
  MODEL_ABUSE_GUARD_PYTHON_IMPORTS,
  MODEL_ABUSE_GUARD_PYTHON_PACKAGES,
  modelAbuseGuardCandidateStageReadiness,
  normalizeModelAbuseGuardCandidateResult,
} from '../lib/modelAbuseGuard.js';
import {
  guardCandidateDir, guardCandidateMarkerPath, guardCandidateModelDir, guardCandidatePython, guardCandidateVenvDir,
} from '../lib/modelAbuseGuardCandidatePaths.js';
import { buildOfflinePythonEnv } from '../lib/setupScript/offlinePythonRuntime.js';
import { safeChildProcessOptions } from '../lib/processEnv.js';
import { diagnosePythonRuntimeText } from '../lib/pythonRuntimeDiagnosis.js';
import { createVenv, detectVenvBasePythonSync, installLockedRuntime, isBasePythonSupported } from '../lib/pythonSetup.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { withSpawnCwdEnv } from '../lib/spawnCwd.js';
import { notifyGuardCandidateChanged } from './modelAbuseGuardCandidateEvents.js';
import {
  drainGuardCandidateWorkerStops, isGuardCandidateWorkerResident,
  requestGuardCandidateWorker, stopGuardCandidateWorker,
} from './modelAbuseGuardCandidateWorker.js';

const HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'run_guard_candidate.py');
// Long enough to span several scan windows, so the self-test exercises the
// windowing as well as the model load.
const RUNTIME_CANARY_TEXT = 'The quick brown fox jumps over the lazy dog. '.repeat(500);
const PROGRESS_INTERVAL_MS = 2_000;
// The codes the worker itself may put on a reply. Anything else it says is not trusted as a code.
const WORKER_REPLY_CODES = ['guard-candidate-request-invalid', 'guard-candidate-scoring-failed'];

let installInFlight = null;
let cancelInstall = null;
let lastInstallFailure = null;
// The stage a running install has reached, so status can show the packages it has already installed.
let installStage = null;

const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

// Never return raw subprocess output: it can contain private paths or
// authenticated package-index URLs. Match evidence to static diagnoses.
const setupIssue = (text, fallback = 'runtime-check-failed') => diagnosePythonRuntimeText(text, {
  subject: 'candidate classifier',
  repairLabel: 'the shadow candidate',
  imports: MODEL_ABUSE_GUARD_PYTHON_IMPORTS,
  fallback,
});

const fileUrl = (name) => `https://huggingface.co/${MODEL_ABUSE_GUARD_CANDIDATE.repository}/resolve/${MODEL_ABUSE_GUARD_CANDIDATE.revision}/${name}`;

async function readMarker() {
  return readFile(guardCandidateMarkerPath(), 'utf8').then(JSON.parse).catch(() => null);
}

/** Whether the marker was written for the revision and packages this build pins. */
const markerIsCurrent = (marker) => marker?.revision === MODEL_ABUSE_GUARD_CANDIDATE.revision
  && Array.isArray(marker.packages)
  && marker.packages.length === MODEL_ABUSE_GUARD_PYTHON_PACKAGES.length
  && MODEL_ABUSE_GUARD_PYTHON_PACKAGES.every((spec) => marker.packages.includes(spec));

/** Size only: every file was hashed when it was downloaded, and status must stay cheap. */
async function modelFilesPresent() {
  const sizes = await Promise.all(MODEL_ABUSE_GUARD_CANDIDATE_FILES.map(
    (file) => stat(join(guardCandidateModelDir(), file.name)).then((info) => info.size, () => null),
  ));
  return sizes.every((size, index) => size === MODEL_ABUSE_GUARD_CANDIDATE_FILES[index].bytes);
}

/**
 * Operator-safe status. No runtime path, exception text or model call: the
 * marker and file sizes say whether the candidate is installed, and only a
 * shadow score ever starts the worker.
 */
export async function getModelAbuseGuardCandidateStatus({ reuseProbe = false } = {}) {
  const [marker, modelReady, pythonAvailable] = await Promise.all([
    readMarker(),
    modelFilesPresent(),
    isBasePythonSupported(detectVenvBasePythonSync(), { env: buildOfflinePythonEnv(), cache: reuseProbe }),
  ]);
  const venvReady = existsSync(guardCandidatePython());
  // The marker is written last, by a verified install: it alone makes the candidate ready.
  const installed = venvReady && markerIsCurrent(marker);
  const packagesReady = installed || (venvReady && (installStage === 'model' || installStage === 'verification'));
  const ready = installed && modelReady;
  const installing = installInFlight !== null;
  return {
    ...MODEL_ABUSE_GUARD_CANDIDATE,
    ready,
    installing,
    setupState: ready ? 'ready' : existsSync(guardCandidateDir()) ? 'incomplete' : 'not-installed',
    pythonAvailable,
    stages: modelAbuseGuardCandidateStageReadiness({ pythonAvailable, venvReady, packagesReady, modelReady }),
    lastInstallFailure,
    resident: isGuardCandidateWorkerResident(),
    idleUnloadMs: MODEL_ABUSE_GUARD_CANDIDATE_IDLE_UNLOAD_MS,
    ...(usesInstallSidecars() ? {} : { available: false, reason: ISOLATED_SIDECARS_REASON }),
  };
}

/** The worker's command line. The environment is Prompt Guard's: offline, and with no credential in it. */
function spawnTarget() {
  const python = guardCandidatePython();
  return {
    ok: true,
    command: python,
    args: [HELPER_SCRIPT, '--model-dir', guardCandidateModelDir()],
    options: safeChildProcessOptions({ cwd: dirname(python), env: withSpawnCwdEnv(buildOfflinePythonEnv(), dirname(python)) }),
  };
}

// Consulted only when a worker has to be started, so a resident worker costs no status read.
async function installedTarget() {
  if (installInFlight) return failure('guard-candidate-busy');
  const [marker, modelReady] = await Promise.all([readMarker(), modelFilesPresent()]);
  if (!markerIsCurrent(marker) || !modelReady || !existsSync(guardCandidatePython())) return failure('guard-candidate-not-ready');
  return spawnTarget();
}

async function score(resolveTarget, content, timeoutMs) {
  const started = Date.now();
  // The content goes to the worker's stdin only: never argv, a file, a log or an error.
  const sent = await requestGuardCandidateWorker(resolveTarget, { text: content }, timeoutMs ? { timeoutMs } : {});
  if (!sent.ok) return failure(sent.code);
  if (typeof sent.reply.code === 'string') {
    return failure(WORKER_REPLY_CODES.includes(sent.reply.code) ? sent.reply.code : 'guard-candidate-response-invalid');
  }
  const verdict = normalizeModelAbuseGuardCandidateResult(sent.reply);
  return verdict.ok ? { ...verdict, elapsedMs: Date.now() - started } : verdict;
}

/**
 * Score one complete item with the installed candidate.
 *
 * Resolves `{ ok: true, blocked, tokenCount, windowCount, elapsedMs }` or a
 * failure code, and never rejects. The result is a measurement: no caller may
 * return it as a screening verdict.
 */
export async function scoreModelAbuseGuardCandidate(content, { timeoutMs } = {}) {
  if (typeof content !== 'string' || !content.trim() || content.length > MODEL_ABUSE_GUARD_MAX_INPUT_CHARS) {
    return failure('guard-candidate-request-invalid');
  }
  if (installInFlight) return failure('guard-candidate-busy');
  return score(installedTarget, content, timeoutMs).catch(() => failure('guard-candidate-scoring-failed'));
}

async function fileIsVerified(path, file) {
  const info = await stat(path).catch(() => null);
  if (info?.size !== file.bytes) return false;
  const { verifyDownloadHash } = await import('../lib/downloadPreflight.js');
  return (await verifyDownloadHash(path, file.sha256)).ok;
}

/** Fetch each pinned file by exact name and accept it only at its pinned SHA-256. */
async function downloadModel({ signal, emit }) {
  const { assertDownloadFits, assessDownloadPreflight, streamResumableDownload } = await import('../lib/downloadPreflight.js');
  const modelDir = guardCandidateModelDir();
  await ensureDir(modelDir);
  const missing = [];
  for (const file of MODEL_ABUSE_GUARD_CANDIDATE_FILES) {
    if (!await fileIsVerified(join(modelDir, file.name), file)) missing.push(file);
  }
  if (!missing.length) return;
  const expectedBytes = missing.reduce((total, file) => total + file.bytes, 0);
  assertDownloadFits(await assessDownloadPreflight({ destPath: join(modelDir, missing[0].name), expectedBytes }));
  for (const file of missing) {
    let lastProgressAt = 0;
    await streamResumableDownload({
      url: fileUrl(file.name),
      destPath: join(modelDir, file.name),
      expectedSha256: file.sha256,
      signal,
      onBytes: (received) => {
        const now = Date.now();
        if (now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
        lastProgressAt = now;
        emit('progress', `Downloading ${file.name}: ${Math.min(100, Math.floor((received / file.bytes) * 100))}%`, 'model');
      },
    });
  }
}

/**
 * Install the fixed candidate and its private runtime. There are no request
 * parameters for repository, revision, package or destination: all of those are
 * owned by the static contract in `lib/modelAbuseGuard.js`. Only the Abuse Guard
 * page's Install action calls this.
 */
export function installModelAbuseGuardCandidate({ onEvent } = {}) {
  if (installInFlight) return installInFlight;
  if (!usesInstallSidecars()) return Promise.resolve(failure('guard-candidate-unavailable', { reason: ISOLATED_SIDECARS_REASON }));
  lastInstallFailure = null;
  installStage = 'python';
  const enterStage = (stage) => {
    installStage = stage;
    notifyGuardCandidateChanged('status');
  };
  const abort = new AbortController();
  let killPackages = null;
  cancelInstall = () => {
    abort.abort();
    killPackages?.();
  };
  const emit = (event, message, stage) => {
    if (typeof onEvent === 'function') onEvent({ event, message, ...(stage ? { stage } : {}) });
  };
  const failInstall = (code, diagnostic = setupIssue('', code)) => {
    lastInstallFailure = { ...diagnostic, stage: installStage };
    return failure(code, { diagnostic: lastInstallFailure });
  };
  installInFlight = (async () => {
    const basePython = detectVenvBasePythonSync();
    if (!await isBasePythonSupported(basePython, { env: buildOfflinePythonEnv() })) return failInstall('guard-candidate-python-unavailable');

    enterStage('venv');
    // The install rebuilds the virtualenv a resident worker is running from,
    // and the marker must not outlive the runtime it vouches for.
    stopGuardCandidateWorker();
    await drainGuardCandidateWorkerStops();
    await ensureDir(guardCandidateDir());
    await rmGuarded(guardCandidateMarkerPath(), { force: true });
    emit('stage', 'Preparing the dedicated candidate runtime…', 'venv');
    const pythonPath = await createVenv(basePython, guardCandidateVenvDir(), { clear: true });

    enterStage('packages');
    let packageIssue = null;
    emit('stage', 'Installing the fixed classifier runtime packages…', 'packages');
    const packageRun = installLockedRuntime(pythonPath, 'guard-runtime', ({ message }) => {
      const issue = setupIssue(message);
      if (issue.code !== 'runtime-check-failed' && !packageIssue) packageIssue = issue;
    }, { preferUv: true });
    killPackages = packageRun.kill;
    const packageResult = await packageRun.promise;
    killPackages = null;
    if (abort.signal.aborted) return failure('guard-candidate-install-cancelled');
    if (!packageResult?.ok) return failInstall('guard-candidate-runtime-install-failed', {
      ...(packageIssue || setupIssue('', 'package-install-failed')),
      ...(Number.isInteger(packageResult?.code) ? { exitCode: packageResult.code } : {}),
    });

    enterStage('model');
    emit('stage', 'Downloading the pinned candidate model…', 'model');
    const downloadError = await downloadModel({ signal: abort.signal, emit }).then(() => null, (error) => error);
    // A cancelled download keeps its partial file, so the next install resumes it.
    if (abort.signal.aborted) return failure('guard-candidate-install-cancelled');
    if (downloadError) {
      return failInstall(downloadError.code === 'DOWNLOAD_HASH_MISMATCH'
        ? 'guard-candidate-model-hash-mismatch'
        : 'guard-candidate-model-download-failed', setupIssue('', 'model-download-failed'));
    }

    enterStage('verification');
    emit('stage', 'Verifying the candidate on a local self-test…', 'model');
    const canary = await score(async () => spawnTarget(), RUNTIME_CANARY_TEXT).catch(() => failure('guard-candidate-scoring-failed'));
    // The self-test leaves nothing loaded: the first shadow score starts the worker again.
    stopGuardCandidateWorker();
    if (canary.ok !== true || canary.blocked || canary.windowCount < 2) return failInstall('guard-candidate-self-test-failed');
    await atomicWrite(guardCandidateMarkerPath(), {
      id: MODEL_ABUSE_GUARD_CANDIDATE.id,
      revision: MODEL_ABUSE_GUARD_CANDIDATE.revision,
      packages: [...MODEL_ABUSE_GUARD_PYTHON_PACKAGES],
      installedAt: new Date().toISOString(),
    });
    console.log(`🛡️ Guard candidate installed at revision ${MODEL_ABUSE_GUARD_CANDIDATE.revision.slice(0, 7)}; every screen is now scored in shadow`);
    emit('complete', 'The candidate is installed and scores every screen in shadow.');
    return { ok: true };
  })()
    .catch((error) => failInstall('guard-candidate-install-failed', setupIssue(error?.stderr || error?.message)))
    .finally(() => {
      cancelInstall = null;
      installInFlight = null;
      installStage = null;
      notifyGuardCandidateChanged('status');
    })
    // Outside the in-flight window on purpose: status reports `installing: false`.
    .then(async (result) => (result.ok ? { ...result, ...(await getModelAbuseGuardCandidateStatus()) } : result));
  notifyGuardCandidateChanged('status');
  return installInFlight;
}

export function cancelModelAbuseGuardCandidateInstall() {
  if (typeof cancelInstall !== 'function') return false;
  cancelInstall();
  return true;
}

/**
 * Remove the candidate: stop its worker and delete its private directory. The
 * agreement counts are kept; they are evidence about a revision, not part of
 * the runtime.
 */
export async function removeModelAbuseGuardCandidate() {
  if (installInFlight) return failure('guard-candidate-busy');
  stopGuardCandidateWorker();
  await drainGuardCandidateWorkerStops();
  await rmGuarded(guardCandidateDir(), { recursive: true, force: true });
  lastInstallFailure = null;
  notifyGuardCandidateChanged('status');
  console.log('🗑️ Guard candidate removed; shadow scoring stopped');
  return { ok: true, ...(await getModelAbuseGuardCandidateStatus()) };
}
