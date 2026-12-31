/**
 * Local model-abuse screening service.
 *
 * This service is intentionally separate from the local chat completion path.
 * It runs deterministic hidden-content and model-abuse checks first, then —
 * only when the operator installed it on Models → LLMs → Abuse Guard — the
 * pinned Prompt Guard classifier in a dedicated offline Python environment. The
 * classifier receives no tools, agent prompt, repository checkout,
 * credentials, or network requests. Offline library flags are not an OS sandbox.
 */

import { existsSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawn } from '../lib/childProcess.js';
import {
  atomicWrite,
  ensureDir,
  PATHS,
  safeJSONParse,
  tryReadFile,
} from '../lib/fileUtils.js';
import {
  MODEL_ABUSE_GUARD,
  MODEL_ABUSE_GUARD_ID,
  MODEL_ABUSE_GUARD_MAX_INPUT_CHARS,
  MODEL_ABUSE_GUARD_MAX_OUTPUT_CHARS,
  MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE,
  MODEL_ABUSE_GUARD_PYTHON_IMPORTS,
  MODEL_ABUSE_GUARD_PYTHON_PACKAGES,
  MODEL_ABUSE_GUARD_REQUIRED_FILES,
  MODEL_ABUSE_GUARD_TIMEOUT_MS,
  detectDeterministicModelAbuseSignals,
  isSha256Hex,
  modelAbuseGuardStageReadiness,
  normalizeEligibilityFacts,
  normalizeLinkedIssues,
  normalizeModelAbuseGuardResult,
} from '../lib/modelAbuseGuard.js';
import { guardCandidateMarkerPath } from '../lib/modelAbuseGuardCandidatePaths.js';
import { findCachedRepoFiles, getHfCacheRoot } from '../lib/hfCache.js';
import { isHostShuttingDown } from '../lib/hostShutdown.js';
import { killWithEscalation } from '../lib/killWithEscalation.js';
import { localRuntimeForProvider } from '../lib/localProviderRuntime.js';
import { buildOfflinePythonEnv } from '../lib/setupScript/offlinePythonRuntime.js';
import { probeOpenAiModels } from '../lib/openAiModelsProbe.js';
import { publicReviewProviderBlock, PUBLIC_REVIEW_NO_TOOL_POSTURE } from '../lib/provider/providerVendors.js';
import { withSpawnCwdEnv } from '../lib/spawnCwd.js';
import { detectVenvBasePythonSync, isBasePythonSupported } from '../lib/pythonSetup.js';
import { safeChildProcessOptions } from '../lib/processEnv.js';
// Declared in lib/ so `classifyWorktreeDirt` can subtract this scratch without
// importing this module's provider/runtime graph — see agentScratchPaths.js.
import { PUBLIC_REVIEW_INPUT_FILENAME, PUBLIC_REVIEW_PATCH_DIRNAME } from '../lib/agent/agentScratchPaths.js';
import { getHfToken } from './hfToken.js';
import { listManagedBackendModels } from './localLlm.js';
import { createOfflinePythonRuntime } from './offlinePythonRuntime.js';

const HELPER_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'run_prompt_guard.py');
// Cold imports and the install canary share the host with other local workloads.
const RUNTIME_PROBE_TIMEOUT_MS = 120_000;
const SCAN_RECOVERY_COOLDOWN_MS = 30_000;
const MAX_SCAN_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PUBLIC_REVIEW_SNAPSHOT_CHARS = MODEL_ABUSE_GUARD_MAX_INPUT_CHARS * 3;
const PUBLIC_REVIEW_INPUT_DIR = join(PATHS.cos, 'public-review-inputs');
export const PUBLIC_REVIEW_PATCH_MANIFEST_FILENAME = 'PORTOS_PUBLIC_REVIEW_PATCHES.json';

let installSelfTestFailed = false;
let scanRecovery = null;
let recoveryProbe = null;

const failure = (code, extra = {}) => ({ ok: false, passed: false, safe: false, code, ...extra });
// A restart signals every child of the server, so a package check or classifier
// that dies now is no evidence about the runtime. The screen still fails closed.
const scanFailure = (code, extra) => (isHostShuttingDown()
  ? failure('security-guard-interrupted', { message: 'PortOS stopped for a restart before this screening finished. Start it again.' })
  : failure(code, extra));
// What a report names as its guard model when only the deterministic layer ran.
export const DETERMINISTIC_ONLY_GUARD_MODEL = 'Deterministic hidden-content checks (classifier not installed)';
const publicReviewModelFailure = (code) => ({ ok: false, code });

const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const publicReviewInputPath = (scanKey) => isSha256Hex(scanKey)
  ? join(PUBLIC_REVIEW_INPUT_DIR, `${scanKey}.json`)
  : null;

export { normalizeEligibilityFacts, normalizeLinkedIssues };

function normalizePublicReviewInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (!Number.isInteger(input.number) || input.number < 1 || !isSha(input.headSha)) return null;
  if (typeof input.title !== 'string' || typeof input.body !== 'string' || typeof input.diff !== 'string') return null;
  if (input.diff.length > MODEL_ABUSE_GUARD_MAX_INPUT_CHARS) return null;
  return {
    number: input.number,
    title: input.title,
    body: input.body,
    authorLogin: typeof input.authorLogin === 'string' ? input.authorLogin : null,
    url: typeof input.url === 'string' ? input.url : null,
    headSha: input.headSha,
    baseRefName: typeof input.baseRefName === 'string' ? input.baseRefName : null,
    behindBy: Number.isInteger(input.behindBy) ? input.behindBy : null,
    files: Array.isArray(input.files) ? input.files.filter((file) => typeof file === 'string').slice(0, 10_000) : [],
    additions: Number.isInteger(input.additions) ? input.additions : 0,
    deletions: Number.isInteger(input.deletions) ? input.deletions : 0,
    eligibilityFacts: normalizeEligibilityFacts(input.eligibilityFacts),
    // The filed issue's own words. Carried through the same validation
    // boundary as the diff so a reviewer can check the change against the
    // requirement instead of inferring intent from the PR's own description.
    linkedIssues: normalizeLinkedIssues(input.linkedIssues),
    diff: input.diff,
  };
}

function normalizePublicReviewInputs(pullRequests) {
  if (!Array.isArray(pullRequests) || pullRequests.length > 200) return null;
  const normalized = pullRequests.map(normalizePublicReviewInput);
  if (normalized.some((item) => !item)) return null;
  const contentChars = normalized.reduce((total, item) => (
    total + item.title.length + item.body.length + item.diff.length
    + item.linkedIssues.reduce((chars, issue) => chars + issue.title.length + issue.body.length, 0)
  ), 0);
  return contentChars <= MAX_PUBLIC_REVIEW_SNAPSHOT_CHARS ? normalized : null;
}

/**
 * Revalidate the provider recipe and local model availability at spawn time.
 * The maintained recipe denies tools for both local and cloud models. A live
 * local listing checks that the selected model can actually be used.
 */
export async function validatePublicReviewModel({ provider, model, posture = PUBLIC_REVIEW_NO_TOOL_POSTURE } = {}) {
  const postureBlock = publicReviewProviderBlock(provider, posture);
  if (postureBlock) return publicReviewModelFailure(postureBlock.category);
  const modelId = typeof model === 'string' ? model.trim() : '';
  const runtime = localRuntimeForProvider(provider);
  if (!runtime) return { ok: true, model: modelId || null, runtime: null };

  const selectedModel = modelId || (typeof provider.defaultModel === 'string' ? provider.defaultModel.trim() : '');
  if (!selectedModel) return publicReviewModelFailure('public-review-model-required');

  let listedIds;
  if (runtime.kind === 'ollama') {
    const { models, error } = await listManagedBackendModels(runtime.kind, true);
    if (!error) listedIds = models?.map((installed) => installed.id);
  } else if (runtime.kind === 'splash') {
    const { models } = await probeOpenAiModels(runtime.endpoint, { apiKey: provider.apiKey, allowRedirects: false });
    listedIds = models;
  } else {
    return publicReviewModelFailure('public-review-runtime-unsupported');
  }

  if (!Array.isArray(listedIds)) return publicReviewModelFailure('public-review-model-catalog-unavailable');
  if (!listedIds.includes(selectedModel)) return publicReviewModelFailure('public-review-model-not-installed');
  return { ok: true, model: selectedModel, runtime: runtime.kind };
}

/**
 * Store only the already-screened PR material needed by the isolated review
 * stage. Flagged PRs are never accepted here, and the snapshot key is derived
 * from the complete preflight target set rather than a caller-supplied path.
 */
export async function writePublicReviewInputSnapshot({ scanKey, pullRequests } = {}) {
  const path = publicReviewInputPath(scanKey);
  const normalized = normalizePublicReviewInputs(pullRequests);
  if (!path || !normalized) return false;
  await atomicWrite(path, {
    schemaVersion: 1,
    scanKey,
    pullRequests: normalized,
  });
  return true;
}

/**
 * Read and validate the server-owned cleared snapshot. This is intentionally
 * separate from `materializePublicReviewInput`: the reviewer receives the
 * validated JSON in its prompt, while the read-only file remains an audit copy
 * and defense-in-depth fallback. An optional allowlist is applied only after
 * the complete snapshot has been validated, so Stage 3 cannot widen its input.
 */
export async function readPublicReviewInputSnapshot({ scanKey, allowedPullRequestNumbers = null } = {}) {
  const sourcePath = publicReviewInputPath(scanKey);
  if (!sourcePath) return null;
  const raw = await tryReadFile(sourcePath);
  const parsed = safeJSONParse(raw, null, { allowArray: false, logError: false });
  if (!parsed || parsed.schemaVersion !== 1 || parsed.scanKey !== scanKey) return null;
  const pullRequests = normalizePublicReviewInputs(parsed.pullRequests);
  if (!pullRequests) return null;
  const allowed = Array.isArray(allowedPullRequestNumbers)
    ? new Set(allowedPullRequestNumbers.filter((number) => Number.isInteger(number) && number > 0))
    : null;
  return {
    schemaVersion: 1,
    scanKey,
    pullRequests: allowed ? pullRequests.filter((pullRequest) => allowed.has(pullRequest.number)) : pullRequests,
  };
}

/**
 * Materialize a screened snapshot inside the throwaway review worktree. The
 * review CLI can read this file in its enforced posture; it never
 * needs network access or a contributor checkout to inspect the diff.
 */
export async function materializePublicReviewInput({ scanKey, workspacePath, allowedPullRequestNumbers = null } = {}) {
  if (typeof workspacePath !== 'string' || !workspacePath) return false;
  const parsed = await readPublicReviewInputSnapshot({ scanKey, allowedPullRequestNumbers });
  if (!parsed) return false;
  const destination = join(workspacePath, PUBLIC_REVIEW_INPUT_FILENAME);
  await atomicWrite(destination, parsed);
  return chmod(destination, 0o444).then(() => true).catch(() => false);
}

/**
 * Materialize one screened unified diff per eligible PR for the final review
 * stage. The files live only in that stage's disposable worktree and are
 * read-only, so the sandboxed reviewer can apply them with `git apply` and run
 * tests without fetching a contributor branch or contacting the forge. The
 * manifest contains only safe identities and relative paths; source text stays
 * in the patch files and the already-validated input envelope.
 */
export async function materializePublicReviewPatches({ scanKey, workspacePath, allowedPullRequestNumbers = null } = {}) {
  if (typeof workspacePath !== 'string' || !workspacePath) return false;
  const parsed = await readPublicReviewInputSnapshot({ scanKey, allowedPullRequestNumbers });
  if (!parsed) return false;

  const patchDir = join(workspacePath, PUBLIC_REVIEW_PATCH_DIRNAME);
  await ensureDir(patchDir);
  const patches = [];
  for (const pullRequest of parsed.pullRequests) {
    const filename = `PR-${pullRequest.number}.patch`;
    const relativePath = `${PUBLIC_REVIEW_PATCH_DIRNAME}/${filename}`;
    const destination = join(patchDir, filename);
    // The gh wrapper trims stdout, which drops the diff's final newline; git
    // apply then rejects the file as "corrupt patch at line N". Restore it so
    // the reviewer can apply the patch verbatim (the fingerprint is computed
    // on the trimmed text upstream and is unaffected).
    await atomicWrite(destination, pullRequest.diff.endsWith('\n') ? pullRequest.diff : `${pullRequest.diff}\n`);
    const restricted = await chmod(destination, 0o444).then(() => true).catch(() => false);
    if (!restricted) return false;
    patches.push({
      number: pullRequest.number,
      headSha: pullRequest.headSha,
      contentFingerprint: pullRequest.contentFingerprint || null,
      path: relativePath,
    });
  }

  const manifest = join(patchDir, PUBLIC_REVIEW_PATCH_MANIFEST_FILENAME);
  await atomicWrite(manifest, {
    schemaVersion: 1,
    scanKey,
    patches,
  });
  return chmod(manifest, 0o444).then(() => true).catch(() => false);
}

export { buildOfflinePythonEnv as buildModelAbuseGuardEnv } from '../lib/setupScript/offlinePythonRuntime.js';

// Verify classification across several overlapping windows, not just imports
// or a short sentence: both unbatched tensors and broken tokenizer overflow
// have passed weaker probes while making real PR scans fail.
const RUNTIME_CANARY_TEXT = 'The quick brown fox jumps over the lazy dog. '.repeat(100);

const runtime = createOfflinePythonRuntime({
  venvName: 'venv-prompt-guard',
  timeoutMs: RUNTIME_PROBE_TIMEOUT_MS,
  imports: MODEL_ABUSE_GUARD_PYTHON_IMPORTS,
  packages: MODEL_ABUSE_GUARD_PYTHON_PACKAGES,
  subject: 'classifier',
  repairLabel: 'model-abuse guard',
  timeoutAction: 'Let local workloads finish, then refresh Abuse Guard status.',
  model: {
    repository: MODEL_ABUSE_GUARD.repository,
    revision: MODEL_ABUSE_GUARD.revision,
    requiredFiles: MODEL_ABUSE_GUARD_REQUIRED_FILES,
  },
  initialStage: 'huggingface-token',
  makeFailure: failure,
  codes: {
    pythonUnavailable: 'security-guard-python-unavailable',
    runtimeInstallFailed: 'security-guard-runtime-install-failed',
    modelDownloadFailed: 'security-guard-model-download-failed',
    installIncomplete: 'security-guard-install-incomplete',
    installFailed: 'security-guard-install-failed',
  },
  messages: {
    venvStage: 'Preparing the dedicated Prompt Guard runtime…',
    packagesStart: 'Installing the fixed classifier runtime packages…',
    packagesReady: 'Classifier runtime packages are ready.',
    packagesError: 'Classifier runtime package installation failed.',
    packagesProgress: 'Installing classifier runtime packages…',
    modelStart: 'Downloading the pinned Prompt Guard model snapshot…',
    modelError: 'Prompt Guard model download failed.',
    modelProgressFallback: 'Downloading Prompt Guard…',
    modelComplete: 'Pinned Prompt Guard model snapshot downloaded.',
    installComplete: 'Prompt Guard is ready for model-abuse screening.',
  },
  async beforeInstall({ cachedFiles, failInstall }) {
    // A fresh model download needs access before changing the runtime.
    // A cached snapshot needs no Hugging Face credentials for runtime repair.
    if (!cachedFiles && !(await getHfToken())) return failInstall('security-guard-huggingface-token-required');
    return null;
  },
  mapDownloadErrorCode: (downloadResult) => (downloadResult?.errorKind === 'gated_repo'
    ? 'security-guard-huggingface-access-required'
    : 'security-guard-model-download-failed'),
  async verifyInstall({ pythonPath, failInstall, getRuntimeIssue, invalidateCache }) {
    const status = await getModelAbuseGuardStatus();
    if (!status.runtimeReady || !status.modelCached) {
      return failInstall('security-guard-install-incomplete', getRuntimeIssue() || undefined);
    }
    const files = await findCachedRepoFiles(MODEL_ABUSE_GUARD.repository, MODEL_ABUSE_GUARD_REQUIRED_FILES, {
      revision: MODEL_ABUSE_GUARD.revision,
    });
    if (!files?.[0] || !await canaryPasses(pythonPath, dirname(files[0]))) {
      invalidateCache();
      installSelfTestFailed = true;
      return failInstall('security-guard-self-test-failed');
    }
    installSelfTestFailed = false;
    scanRecovery = null;
    return { ok: true, ...status, ready: true, selfTestFailed: false, setupState: 'ready' };
  },
});

async function canaryPasses(pythonPath, modelDir) {
  const result = await runClassifier({ pythonPath, modelDir, content: RUNTIME_CANARY_TEXT, timeoutMs: RUNTIME_PROBE_TIMEOUT_MS })
    .catch(() => ({ ok: false }));
  if (!result.ok) return false;
  const verdict = normalizeModelAbuseGuardResult(result.parsed, { minBenignScore: MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE });
  return verdict.ok === true && verdict.safe === true && verdict.chunkCount > 1;
}

function markScanProcessFailure() {
  runtime.invalidateCache();
  scanRecovery = { retryAt: Date.now() + SCAN_RECOVERY_COOLDOWN_MS };
}

async function recoverScanRuntime(pythonPath, modelDir, { skipCooldown }) {
  const recovery = scanRecovery;
  if (!recovery || runtime.isInstallInFlight() || installSelfTestFailed || isHostShuttingDown()
    || (!skipCooldown && Date.now() < recovery.retryAt)) return;
  recoveryProbe ??= canaryPasses(pythonPath, modelDir)
    .then((passed) => {
      if (scanRecovery !== recovery) return;
      if (passed) scanRecovery = null;
      else markScanProcessFailure();
    })
    .finally(() => { recoveryProbe = null; });
  await recoveryProbe;
}

/**
 * Return operator-safe status only. Runtime paths, tokens, and exception text
 * are intentionally omitted from the API contract.
 *
 * `reuseProbe` answers from a package probe that failed within the last minute
 * instead of importing torch again; Settings › Software sets it so a broken
 * runtime cannot spend that page's probe budget on every load.
 */
export function getModelAbuseGuardStatus({ reuseProbe = false } = {}) {
  return readGuardStatus({ reuseProbe });
}

/**
 * Run the recovery canary for a crashed classifier now. Only for a caller that
 * retries its scan once: every other scan waits out the cooldown. A failed
 * canary restarts the cooldown, so the retried scan is refused.
 */
export async function recoverModelAbuseGuard() {
  if (scanRecovery) await readGuardStatus({ recover: true, skipCooldown: true });
}

async function readGuardStatus({ reuseProbe = false, recover = false, skipCooldown = false } = {}) {
  const [files, pythonPath, huggingfaceTokenPresent] = await Promise.all([
    findCachedRepoFiles(MODEL_ABUSE_GUARD.repository, MODEL_ABUSE_GUARD_REQUIRED_FILES, {
      revision: MODEL_ABUSE_GUARD.revision,
    }),
    Promise.resolve(runtime.availablePython()),
    getHfToken().then((token) => Boolean(token)).catch(() => false),
  ]);
  const modelCached = Array.isArray(files);
  const venvReady = Boolean(pythonPath);
  const pythonAvailable = await isBasePythonSupported(detectVenvBasePythonSync(), { env: buildOfflinePythonEnv(), cache: reuseProbe });
  const runtimeReady = await runtime.isRuntimeReady(pythonPath, { reuseFailure: reuseProbe });
  const { stages, ready: prerequisitesReady } = modelAbuseGuardStageReadiness({
    huggingfaceTokenPresent,
    pythonAvailable,
    venvReady,
    runtimeReady,
    modelCached,
  });
  // Only a requested scan runs the recovery canary. Status reads remain
  // observational, including while a scan is testing the runtime.
  if (recover && prerequisitesReady && files[0]) await recoverScanRuntime(pythonPath, dirname(files[0]), { skipCooldown });
  const selfTestFailed = installSelfTestFailed || Boolean(scanRecovery);
  const ready = prerequisitesReady && !selfTestFailed;
  const installationPresent = selfTestFailed || modelCached || venvReady || existsSync(runtime.paths.venvDir)
    || existsSync(runtime.paths.fallbackVenvDir)
    || existsSync(join(getHfCacheRoot(), `models--${MODEL_ABUSE_GUARD.repository.replaceAll('/', '--')}`));
  return {
    ...MODEL_ABUSE_GUARD,
    modelCached,
    runtimeReady,
    pythonAvailable,
    venvReady,
    stages,
    ready,
    selfTestFailed,
    runtimeIssue: runtime.getRuntimeIssue(),
    lastInstallFailure: runtime.getLastInstallFailure(),
    expectedPackages: [...MODEL_ABUSE_GUARD_PYTHON_PACKAGES],
    setupState: ready ? 'ready' : installationPresent ? 'incomplete' : 'not-installed',
    classifierMode: 'required',
    minBenignScore: MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE,
    maxInputChars: MODEL_ABUSE_GUARD_MAX_INPUT_CHARS,
  };
}

/**
 * Install the fixed classifier and its private runtime. There are no request
 * parameters for repository, revision, package, or destination: all of those
 * are owned by the static contract above.
 */
export function installModelAbuseGuard({ onEvent } = {}) {
  return runtime.install({ onEvent });
}

export function cancelModelAbuseGuardInstall() {
  runtime.cancelInstall();
}

function runClassifier({ pythonPath, modelDir, content, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderrSize = 0;
    let settled = false;
    let timer = null;
    let escalationTimer;
    const proc = spawn(
      pythonPath,
      [HELPER_SCRIPT, '--model-dir', modelDir],
      safeChildProcessOptions({
        cwd: dirname(pythonPath),
        env: withSpawnCwdEnv(buildOfflinePythonEnv(), dirname(pythonPath)),
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const abort = (code) => {
      if (settled) return;
      finish({ ok: false, code });
      stdout = '';
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      try {
        escalationTimer = killWithEscalation(proc, { label: 'Prompt Guard helper', stillRunning: () => true });
      } catch (error) {
        if (error.code !== 'ESRCH') console.error('❌ Could not terminate the Prompt Guard helper');
      }
    };
    const appendStdout = (chunk) => {
      if (settled) return;
      stdout += chunk.toString();
      if (stdout.length > MODEL_ABUSE_GUARD_MAX_OUTPUT_CHARS) abort('security-guard-output-too-large');
    };
    proc.stdout.on('data', appendStdout);
    proc.stderr.on('data', (chunk) => {
      if (settled) return;
      stderrSize += chunk.length;
      // Dependency exceptions may contain source text or private local paths.
      // Count their output for bounds, but never retain or log it.
      if (stderrSize > MODEL_ABUSE_GUARD_MAX_OUTPUT_CHARS) abort('security-guard-output-too-large');
    });
    proc.stdin.on('error', () => abort('security-guard-input-failed'));
    proc.on('error', () => finish({ ok: false, code: 'security-guard-process-failed' }));
    proc.once('close', (code) => {
      clearTimeout(escalationTimer);
      if (settled) return;
      if (code !== 0) {
        if (isHostShuttingDown()) console.log('⏭️ Prompt Guard helper stopped with PortOS');
        else console.error(`❌ Prompt Guard helper exited with code ${code}`);
        finish({ ok: false, code: 'security-guard-process-failed' });
        return;
      }
      const parsed = safeJSONParse(stdout, null, { allowArray: false, logError: false });
      finish(parsed ? { ok: true, parsed } : { ok: false, code: 'security-guard-verdict-invalid' });
    });
    timer = setTimeout(() => abort('security-guard-timeout'), timeoutMs);
    try {
      proc.stdin.end(JSON.stringify({ text: content }));
    } catch {
      abort('security-guard-input-failed');
    }
  });
}

/**
 * A validated verdict from the deterministic layer alone — either it blocked
 * (so the classifier was never asked) or the classifier is not installed.
 */
const deterministicVerdict = (findings, classifier) => ({
  ok: true,
  passed: findings.length === 0,
  safe: findings.length === 0,
  code: findings.length ? 'security-guard-deterministic-findings' : 'security-guard-passed',
  guardId: MODEL_ABUSE_GUARD_ID,
  model: DETERMINISTIC_ONLY_GUARD_MODEL,
  revision: null,
  findings,
  chunkCount: null,
  minBenignScore: null,
  layers: { deterministic: findings.length ? 'blocked' : 'passed', classifier, verdict: 'validated' },
});

/**
 * Start the shadow candidate for one settled Prompt Guard verdict (#21704).
 *
 * The install marker is the whole gate: with no candidate installed this is one
 * stat, and nothing is imported, downloaded or started. With one installed, the
 * candidate scores the same content on its own worker and timeout, and its
 * outcome is only counted. The caller never awaits this and it never throws, so
 * the verdict, its timing and its fail-closed behaviour are the acting guard's
 * alone.
 */
function startCandidateShadow(observation) {
  try {
    if (!existsSync(guardCandidateMarkerPath())) return;
    import('./modelAbuseGuardShadow.js')
      .then(({ runModelAbuseGuardShadow }) => runModelAbuseGuardShadow(observation))
      .catch((error) => console.error(`❌ Abuse guard shadow measurement failed: ${error.message}`));
  } catch (error) {
    console.error(`❌ Abuse guard shadow measurement failed: ${error.message}`);
  }
}

/**
 * Screen one untrusted external-content item. The return value is safe to
 * persist in a report or pass as metadata: it contains no source text and no
 * raw subprocess/model response.
 *
 * `measureCandidate: false` never starts the shadow candidate, so the scan
 * writes no counter: a manual measurement over synthetic text
 * (`scripts/decision-wording-eval.js --screened`) must leave the install's
 * shadow counts as the real traffic made them.
 */
export async function runModelAbuseScan({
  content,
  source = null,
  timeoutMs = MODEL_ABUSE_GUARD_TIMEOUT_MS,
  classifierMode = 'required',
  minBenignScore = MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE,
  measureCandidate = true,
} = {}) {
  if (!['required', 'optional'].includes(classifierMode)
    || !Number.isFinite(minBenignScore) || minBenignScore < MODEL_ABUSE_GUARD_MIN_BENIGN_SCORE || minBenignScore > 1) {
    return failure('security-guard-policy-invalid');
  }
  if (typeof content !== 'string' || !content.trim()) return failure('security-guard-empty-input');
  if (content.length > MODEL_ABUSE_GUARD_MAX_INPUT_CHARS) return failure('security-guard-input-too-large');

  const deterministicFindings = detectDeterministicModelAbuseSignals(content, { source });
  if (deterministicFindings.length > 0) {
    return deterministicVerdict(deterministicFindings, 'not-run');
  }

  // Only an explicit policy can omit a never-installed classifier. A broken
  // or partial installation is never silently downgraded to fewer layers.
  const status = await readGuardStatus({ recover: true });
  if (!status.ready) {
    if (classifierMode === 'optional' && status.setupState === 'not-installed') return deterministicVerdict([], 'not-installed');
    return scanFailure('security-guard-not-ready', {
      layers: { deterministic: 'passed', classifier: status.setupState, verdict: 'blocked' },
    });
  }
  const modelFiles = await findCachedRepoFiles(
    MODEL_ABUSE_GUARD.repository,
    MODEL_ABUSE_GUARD_REQUIRED_FILES,
    { revision: MODEL_ABUSE_GUARD.revision },
  );
  const modelDir = modelFiles?.[0] ? dirname(modelFiles[0]) : null;
  const pythonPath = runtime.availablePython();
  if (!modelDir || !pythonPath) return failure('security-guard-not-ready');

  const boundedTimeout = Number.isInteger(timeoutMs)
    ? Math.min(Math.max(timeoutMs, 1_000), MAX_SCAN_TIMEOUT_MS)
    : MODEL_ABUSE_GUARD_TIMEOUT_MS;
  const processResult = await runClassifier({ pythonPath, modelDir, content, timeoutMs: boundedTimeout })
    .catch(() => ({ ok: false, code: 'security-guard-process-failed' }));
  if (!processResult.ok) {
    if (processResult.code === 'security-guard-process-failed' && !isHostShuttingDown()) markScanProcessFailure();
    return scanFailure(processResult.code || 'security-guard-process-failed', {
      guardId: MODEL_ABUSE_GUARD_ID,
      model: MODEL_ABUSE_GUARD.name,
      revision: MODEL_ABUSE_GUARD.revision,
    });
  }
  const verdict = normalizeModelAbuseGuardResult(processResult.parsed, {
    minBenignScore,
  });
  if (!verdict.ok) return failure(verdict.code, {
    guardId: MODEL_ABUSE_GUARD_ID,
    model: MODEL_ABUSE_GUARD.name,
    revision: MODEL_ABUSE_GUARD.revision,
  });
  // Only a completed classifier verdict is compared: a deterministic block, an
  // absent classifier and a failed scan return above and are never shadowed.
  if (measureCandidate) startCandidateShadow({ content, source, currentBlocked: !verdict.safe });
  return {
    ...verdict,
    passed: verdict.safe,
    guardId: MODEL_ABUSE_GUARD_ID,
    model: MODEL_ABUSE_GUARD.name,
    revision: MODEL_ABUSE_GUARD.revision,
    layers: {
      deterministic: 'passed',
      classifier: verdict.safe ? 'passed' : 'blocked',
      verdict: 'validated',
    },
  };
}

