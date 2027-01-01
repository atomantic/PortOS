/**
 * Compatibility shim for PortOS services that import from runner.js
 * Re-exports toolkit runner service functions with local overrides
 */

import { splashHarnessTarget } from '../lib/provider/splashHarnessContext.js';
import { resolveSplashHarnessContext } from '../lib/splashHarnessLaunch.js';
import { runOwnership, runChildIdentity } from '../lib/aiToolkit/internal/runOwnership.js';
import { PRIVATE_RUN_DIR_MODE, PRIVATE_RUN_FILE_MODE, REDACTED_RUN_CONTENT } from '../lib/aiToolkit/internal/createRun.js';
import { publishRuntimeFiles, withRuntimeFileTurn } from '../lib/runtimeFilePublication.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { spawn } from '../lib/childProcess.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { atomicWrite, ensureDir, tryReadFile, PATHS } from '../lib/fileUtils.js';
import { resolveSpawnCwd } from '../lib/spawnCwd.js';
import { hasModelFlag, isClaudeProvider, isOpencodeCommand } from '../lib/provider/providerModels.js';
import { extractBakedModel } from '../lib/aiToolkit/internal/bakedModel.js';
import { buildCliArgs, prepareCliPrompt } from '../lib/cliProviderArgs.js';
import { claudeMessagesOneShotArgs, imageReadOneShotArgs, toolFreeOneShotArgs } from '../lib/provider/providerVendors.js';
import { denyWebOnlyHosts } from '../lib/provider/providerOneShotRecipes.js';
import { buildCliChildEnv } from '../lib/cliChildEnv.js';
import { getClaudeSettingsEnv } from '../lib/claudeSettingsEnv.js';
import { resolveCliSpawn, needsProcessGroup, processGroupKillable, trackDetachedGroup } from '../lib/credentialBootstrap.js';
import { createImmediateFallbackSignalDetector, ERROR_CATEGORIES } from '../lib/aiToolkit/errorDetection.js';
import { killProcessTree, guardChildStdin, deliverChildStdin } from '../lib/bufferedSpawn.js';
import { activityAdvanced, sampleCliActivity } from '../lib/cliRunActivity.js';
import { isHostShuttingDown } from '../lib/hostShutdown.js';
// `./ollamaAgentContext.js` (and the ollama daemon manager behind it) is imported
// lazily inside the predicate-gated branch below, NOT here — see that call site.
import { isOllamaBackedProvider } from './provider/providers.js';
import {
  setAIToolkitInstance,
  getAIToolkitInstance,
  requireToolkit,
} from '../lib/aiToolkitState.js';
import { PROVIDERS_PAGE_BREADCRUMB } from '../lib/navManifest.js';

// Re-exported so `server/services/promptRunner.js` can import via the runner
// (its existing dependency boundary). The canonical home is now
// `server/lib/provider/providerModels.js` — that's where `server/lib/tuiHandshake.js`
// imports from directly (lib→lib, no service layer violation).
export { hasModelFlag, extractBakedModel };

// `buildCliArgs` was extracted to `server/lib/cliProviderArgs.js` (a
// dependency-light module the standalone autofixer + calendar MCP sync can
// import). Re-exported here so its existing importers — and runner.test.js —
// keep resolving it from runner.js unchanged.
export { buildCliArgs };

// Runner-only state. The toolkit singleton itself lives in
// `lib/aiToolkitState.js` and is shared with providers / promptService;
// `runnerConfig` (dataDir + hooks) is captured here because only the runner
// needs it.
let runnerConfig = { dataDir: './data', hooks: {} };
const metadataPatchTails = new Map();

export function setAIToolkit(toolkit, config = {}) {
  setAIToolkitInstance(toolkit);
  runnerConfig = { dataDir: config.dataDir || './data', hooks: config.hooks || {} };
}

// Invoke a completion hook / callback so that a throw is logged but never
// propagates — these run at out-of-request boundaries where an uncaught throw
// is an unhandled rejection that crashes the process. Each call is isolated so
// a throwing hook can't prevent a later `onComplete` from settling the caller.
// Handles both a synchronous throw AND a rejected promise from an async hook —
// the latter would otherwise surface as an unhandled rejection.
function safeSettle(fn, label) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      result.catch(err => console.error(`❌ runner recovery: ${label} threw during recovery: ${err.message}`));
    }
  } catch (err) {
    console.error(`❌ runner recovery: ${label} threw during recovery: ${err.message}`);
  }
}

const settleCompletion = (fn, label) => safeSettle(() => maintenance.continueSettlement(fn), label);

export async function createRun(options) {
  // The toolkit's runner emits its own "🤖 AI run [source]: provider/model"
  // line — don't duplicate it here.
  return requireToolkit().services.runner.createRun(options);
}

/**
 * Returns the configured runs directory. Other execution paths
 * (`server/services/tuiPromptRunner.js`) need this to write output + metadata
 * under the same tree as `createRun` — without it, runs configured with a
 * non-default `dataDir` end up split across two trees and `/runs` replay
 * breaks.
 */
export function getRunsPath() {
  return join(runnerConfig.dataDir, 'runs');
}

/**
 * Read existing metadata.json (written by toolkit createRun), merge in
 * completion fields, optionally run error analysis, write back, fire
 * onRunCompleted / onRunFailed hooks, and write the output buffer. Mirror
 * of the close-handler block in executeCliRun below — extracted so
 * `tuiPromptRunner.js` can produce the same run-record shape (otherwise
 * /runs shows TUI runs stuck with `success: null` forever).
 *
 * `extras` (optional object) is merged into the persisted metadata BEFORE
 * the file is written, so caller-specific fields like `completionReason`
 * (TUI) survive to disk and show up on /runs replay.
 *
 * `identity` (optional `{ providerId, providerName, model }`) fills ONLY keys
 * the stored metadata doesn't already carry — for a caller that spawns against
 * a synthesized run id instead of a toolkit `createRun` record. `extras` still
 * overwrites, so the two are not interchangeable.
 *
 * `reportFailure: false` finalizes the record but skips the `onRunFailed` hook,
 * for a run whose caller owns the failure: a deliberate PROBE of a provider
 * (the failure is the caller's measurement, not evidence that a configured
 * provider is broken), or a bounded completion, which reports its failure
 * through its own status toast (`services/apiCompletionRun.js`). It
 * fires `onRunUnreported` instead, which carries no failure detail and exists so
 * the activity snapshot learns the run ended.
 *
 * `onlyIfRecorded: true` finalizes only a record that still exists when the
 * turn starts, and returns null (no write, no hook) otherwise. Boot recovery
 * uses it: it runs while requests are served, and a run deleted after recovery
 * read it must not be recreated as an anonymous record. Deletion takes the same
 * turn (`serializeRunDeletion`), so the check cannot go stale before the write.
 *
 * `onlyIfOpen: true` finalizes only a record that can be read and has no
 * `endTime`, checked inside the same turn, so a run is never finished twice and
 * a missing or unreadable record is not replaced by an invented one.
 *
 * @returns the merged metadata object (also written to disk), or null when
 *   `onlyIfRecorded` or `onlyIfOpen` skipped the run.
 */
export async function finalizeRunRecord({ runId, output, exitCode, success, error, startTime, extras, identity, reportFailure = true, onlyIfRecorded = false, onlyIfOpen = false }) {
  const toolkit = requireToolkit();
  const runDir = join(getRunsPath(), runId);
  const outputPath = join(runDir, 'output.txt');
  const metadataPath = join(runDir, 'metadata.json');

  const metadata = await publishRuntimeFiles([outputPath, metadataPath], async () => {
    let recorded = true;
    let readable = true;
    const metadataStr = await readFile(metadataPath, 'utf-8').catch((err) => {
      if (err.code === 'ENOENT') recorded = false;
      readable = false;
      return '{}';
    });
    if (onlyIfRecorded && !recorded) return null;
    let metadata = {};
    try { metadata = JSON.parse(metadataStr); } catch {
      readable = false;
      console.log('⚠️ Corrupted metadata for run');
    }
    if (onlyIfOpen && (!readable || !metadata || metadata.endTime)) return null;
    // A caller that never went through toolkit `createRun` — or whose run record
    // was lost — leaves `{}` here, and the completion fields below then describe a
    // run with no id, provider or model. That anonymous record still reaches the
    // `onRunFailed` hook, which published an investigation task literally titled
    // "Investigate AI provider failure: undefined (undefined)" and keyed its
    // dedupe + circuit breaker on `undefined-undefined` — one bucket every such
    // failure collapses into, suppressing unrelated real ones for the window.
    // Backfill what the caller already handed us.
    if (!metadata.id) metadata.id = runId;
    for (const [key, value] of Object.entries(identity || {})) {
      if (metadata[key] === undefined && value !== undefined) metadata[key] = value;
    }
    metadata.endTime = new Date().toISOString();
    metadata.duration = Date.now() - startTime;
    metadata.exitCode = exitCode;
    metadata.success = success;
    metadata.outputSize = Buffer.byteLength(output);
    if (error) metadata.error = error;
    if (extras && typeof extras === 'object') Object.assign(metadata, extras);
    const canceled = metadata.canceled === true;

    const redactContent = metadata.persistContent === false;
    const writeOpts = redactContent ? { mode: PRIVATE_RUN_FILE_MODE, dirMode: PRIVATE_RUN_DIR_MODE } : undefined;

    if (!success && canceled) {
      // Cancellation is an operator/host lifecycle outcome, not evidence about
      // provider health. Keep it explicit for /runs without scanning story text
      // (which may contain quota-like words) or firing the provider-failure hook.
      metadata.errorCategory = ERROR_CATEGORIES.CANCELED;
    } else if (!success && toolkit.services.errorDetection) {
      // Exit 124 is the host's authoritative wall-clock timeout. Do not scan the
      // model's entire TUI screen/prompt for a competing category in that case:
      // story text can legitimately contain words such as "credit" or
      // "billing", which used to turn a plain timeout into quota-exceeded and
      // bench a healthy provider for an hour. Other failures still analyze the
      // output because their provider banner is often the only useful signal.
      const analyzeError = toolkit.services.errorDetection.analyzeError;
      const analysisInput = exitCode === 124 ? (error || 'Process timed out') : redactContent ? (error || '') : output;
      let errorAnalysis = extras?.errorAnalysis?.category === ERROR_CATEGORIES.CONTENT_REFUSAL
        ? extras.errorAnalysis : analyzeError(analysisInput, exitCode);
      // When that scan lands on nothing, the caller's own `error` is the better
      // evidence — and the run that proved it was a local-LLM playground timeout:
      // the host aborted its OWN deadline, finalized with exit 1 + `Timed out after
      // Nms`, and handed over the partial generation as `output`. Scanning a
      // generation that carries no failure signal returns UNKNOWN with its first
      // line lifted as the "error message", so a plain timeout reached the
      // provider-failure hook as an uncategorized Tier-4 failure titled with the
      // story's own headline. Consulted only as a fallback, so a scan that already
      // found a real category (the CLI/TUI banner case) keeps it.
      if (error && (!errorAnalysis.category || errorAnalysis.category === ERROR_CATEGORIES.UNKNOWN)) {
        const statedAnalysis = analyzeError(error, exitCode);
        if (statedAnalysis.category && statedAnalysis.category !== ERROR_CATEGORIES.UNKNOWN) {
          errorAnalysis = statedAnalysis;
        }
      }
      metadata.error = metadata.error || errorAnalysis.message || `Process exited with code ${exitCode}`;
      metadata.errorCategory = errorAnalysis.category;
      metadata.errorAnalysis = errorAnalysis;
    }

    const write = (path, data) => writeOpts ? atomicWrite(path, data, writeOpts) : atomicWrite(path, data);
    await write(outputPath, redactContent ? REDACTED_RUN_CONTENT : output);
    await write(metadataPath, metadata);
    return metadata;
  }).catch(error => { maintenance.markCurrentUnsettled(); throw error; });
  if (metadata === null) return null;
  const canceled = metadata.canceled === true;

  // Guarded: these hooks are host-supplied, and every caller of this function
  // runs outside the request lifecycle — the /runs route never awaits its
  // executor. An unguarded throw (or rejected promise) from a hook propagates
  // out of finalizeRunRecord, past the caller's own settlement, and lands as an
  // unhandled rejection with the run stuck looking in-flight. The metadata is
  // already persisted by this point, so a failing hook must not un-finalize it.
  if (success) {
    settleCompletion(() => runnerConfig.hooks?.onRunCompleted?.(metadata, output), 'onRunCompleted');
  } else if (canceled) {
    // A Stop is not a provider failure. The hook still has to fire so the
    // shared activity snapshot drops the run; `onRunFailed` stays silent.
    settleCompletion(() => runnerConfig.hooks?.onRunCanceled?.({ runId: metadata.id }), 'onRunCanceled');
  } else if (reportFailure) {
    settleCompletion(() => runnerConfig.hooks?.onRunFailed?.(metadata, metadata.error, output), 'onRunFailed');
  } else {
    // Unreported is not unfinished: with no hook at all the shared activity
    // snapshot kept showing this run as live until some other run ended.
    settleCompletion(() => runnerConfig.hooks?.onRunUnreported?.({ runId: metadata.id }), 'onRunUnreported');
  }

  return metadata;
}

// PortOS's own refusals, which say nothing about the provider's health.
const UNREPORTED_PRELAUNCH_CODES = new Set(['EXECUTION_OPTIONS_UNSUPPORTED', 'HTML_PAGES_OPENCODE_INCOMPATIBLE', 'INVALID_IMAGE']);

/**
 * Close the record of a run that failed with no process started, so no terminal
 * event will ever settle it. Never throws: the caller rethrows `error`.
 */
export async function finalizeUnlaunchedRun({ runId, error, startTime, reportFailure = true }) {
  await finalizeRunRecord({
    runId, output: '', exitCode: 1, success: false, error: error?.message || String(error), startTime,
    reportFailure: reportFailure && !UNREPORTED_PRELAUNCH_CODES.has(error?.code), onlyIfOpen: true,
  }).catch((err) => console.error(`❌ Run ${runId} could not be closed after a failed launch: ${err.errors?.[0]?.code || err.code || err.name}`));
}

/**
 * Wrap the toolkit's `deleteRun` so a delete waits for, and is waited on by,
 * `finalizeRunRecord` on the same run. Without the shared turn a finalize that
 * read the record before the delete rewrote it afterwards, recreating the
 * deleted run.
 */
export function serializeRunDeletion(deleteRun) {
  return (runId) => withRuntimeFileTurn(join(getRunsPath(), String(runId), 'output.txt'), () => deleteRun(runId));
}

function logOpenCodeHomeRemovalFailure(error) {
  console.error(`❌ Failed to remove isolated OpenCode home: ${error.code || error.name}`);
}

// Call under the run's output-file turn so scratch removal and Delete cannot overlap.
export function removeOpenCodeRunHome(runDir) {
  return rm(join(runDir, 'opencode'), { recursive: true, force: true }).catch(logOpenCodeHomeRemovalFailure);
}

/**
 * Report a PRE-SPAWN failure through the run record instead of throwing.
 *
 * Extracted from `resolveRunCwd` below so every "we can't even start this run"
 * check shares one settlement path. Both spawning runners invoke their executor
 * WITHOUT awaiting it (the /runs route never does), so a bare throw surfaces
 * only as an unhandled rejection and the UI shows the run hanging forever.
 *
 * @returns the finalized metadata (also handed to `onComplete`).
 */
export async function failRunRecord({ runId, error, exitCode = null, startTime = Date.now(), onData, onComplete, identity, reportFailure = true }) {
  const message = `❌ ${error}`;
  // Settle the caller's callbacks through the same guard the close handler
  // uses. A throwing (or rejecting) onComplete here would reject the caller
  // AFTER the failed run was already persisted — and since /runs never awaits
  // its executor, that lands as the unhandled rejection + hung-looking run
  // this helper exists to prevent.
  safeSettle(() => onData?.(message), 'onData');
  const failure = await finalizeRunRecord({
    runId, output: message, exitCode, success: false, error, startTime, identity, reportFailure,
  });
  settleCompletion(() => onComplete?.(failure), 'onComplete');
  return failure;
}

/**
 * Resolve a run's spawn cwd, turning an unusable workspace into a normal failed
 * run rather than a throw.
 *
 * Shared by both spawning runners (`executeCliRun` here, `executeTuiRun` in
 * `lib/tuiPromptRunner.js`) because the /runs route invokes them WITHOUT
 * awaiting: a bare throw would surface only as an unhandled rejection and the
 * UI would show the run hanging forever. Returning the failure instead keeps
 * the "report it through the run record" contract in one place, so a third
 * runner can't reintroduce the hang by forgetting the try/catch.
 *
 * @returns {Promise<{cwd: string, failure?: undefined} | {cwd?: undefined, failure: object}>}
 *   `cwd` on success; `failure` (the finalized metadata) when the workspace is unusable.
 */
export async function resolveRunCwd({ runId, workspacePath, label, startTime = Date.now(), onData, onComplete, identity, reportFailure = true }) {
  try {
    return { cwd: resolveSpawnCwd(workspacePath, PATHS.root, label) };
  } catch (err) {
    const failure = await failRunRecord({
      runId, error: err.message, exitCode: null, startTime, onData, onComplete, identity, reportFailure,
    });
    return { failure };
  }
}

/**
 * Fire the `onRunStarted` lifecycle hook — used by execution paths that
 * don't go through the toolkit's executeCliRun/executeApiRun (which fire
 * it internally). `tuiPromptRunner.js` calls this on PTY spawn so UI/SSE
 * run tracking sees TUI runs as active.
 */
export function emitRunStarted({ runId, provider, model }) {
  // Fire-and-forget lifecycle notification — a throwing hook must not take
  // down the already-registered PTY run (same orphaned-run shape as #5792).
  safeSettle(
    () => runnerConfig.hooks?.onRunStarted?.({
      runId,
      provider: provider?.name || provider?.id,
      model: model ?? provider?.defaultModel,
    }),
    `Run ${runId} onRunStarted hook`,
  );
}

/**
 * Best-effort merge of `patch` into an existing run's metadata.json.
 * Used by `promptRunner.js` when the toolkit's createRun falls back to a
 * different provider — the original `metadata.model` then claims a model
 * that doesn't belong to the fallback. Patch it post-hoc so /runs
 * attribution matches what actually ran. Silent on read/write failures
 * because the run record is best-effort tracking, not load-bearing. Ownership
 * updates still wait for backup admission before changing the copied record.
 */
export async function patchRunMetadata(runId, patch) {
  if (!patch || typeof patch !== 'object') return;
  const previous = metadataPatchTails.get(runId) || Promise.resolve();
  const operation = previous.then(() => withBackupAssetPublication(async () => {
    const metadataPath = join(getRunsPath(), runId, 'metadata.json');
    const metadataStr = await tryReadFile(metadataPath);
    if (!metadataStr) return;
    let metadata;
    try { metadata = JSON.parse(metadataStr); } catch { return; }
    Object.assign(metadata, patch);
    if (metadata.persistContent === false) {
      await atomicWrite(metadataPath, metadata, { mode: PRIVATE_RUN_FILE_MODE, dirMode: PRIVATE_RUN_DIR_MODE });
    } else {
      await atomicWrite(metadataPath, metadata);
    }
  })).catch(() => {});
  metadataPatchTails.set(runId, operation);
  await operation.finally(() => {
    if (metadataPatchTails.get(runId) === operation) metadataPatchTails.delete(runId);
  });
}

/**
 * A spawn failure phrased for the person reading the run log.
 *
 * Node reports a binary that isn't on PATH as `spawn codex ENOENT` — precise,
 * and meaningless to anyone who doesn't already know that ENOENT is "no such
 * file". Routing now skips a provider whose CLI is known to be absent (#4611),
 * so reaching this line means the probe hadn't caught up yet; name the binary
 * and where to install it rather than leaving the errno as the whole story.
 * Every other spawn failure keeps its raw message.
 *
 * @param {NodeJS.ErrnoException} spawnError
 * @param {string} command — the provider's configured command
 */
const describeSpawnFailure = (spawnError, command) =>
  spawnError?.code === 'ENOENT'
    ? `${command || 'The provider CLI'} is not installed on PortOS's PATH — install it from ${PROVIDERS_PAGE_BREADCRUMB}, then re-run`
    : `Spawn failed: ${spawnError.message}`;

/**
 * Override executeCliRun.
 *
 * Runs without `shell:true` (never set it here): npm-installed CLI providers
 * (opencode, codex, claude, …) are .cmd/.bat shims on Windows, but
 * `shell:true` + an args array does NOT escape arguments — it just
 * space-joins them (the literal DEP0190 warning) — so any arg or prompt
 * content containing a space or a cmd.exe metacharacter would silently
 * corrupt or be shell-injectable. The fix for #1865 instead resolves the
 * bare command to its explicit-extension path (`resolveWindowsExecutable`)
 * and, when that's a `.cmd`/`.bat` shim, spawns it via Node's own documented
 * safe pattern — `cmd.exe /c <path> <args>` — instead of targeting it
 * directly (`prepareWindowsSafeSpawn`; see its docstring for why a direct
 * `.cmd`/`.bat` spawn under `shell:false` fails outright post-CVE-2024-27980,
 * and why the `cmd.exe` wrapper avoids DEP0190's unescaped-join hazard).
 */
export async function executeCliRun(options) {
  const permit = maintenance.admit('cli-run', options.runId, { continuation: true });
  const prelaunch = { spawned: false, recordClosed: false, release: null };
  const startTime = Date.now();
  try { return await permit.run(() => executeAdmittedCliRun(options, permit, prelaunch)); }
  catch (err) {
    if (!prelaunch.spawned) {
      await prelaunch.release?.();
      if (!prelaunch.recordClosed) {
        await finalizeUnlaunchedRun({ runId: options.runId, error: err, startTime, reportFailure: options.reportFailure });
      }
    }
    await permit.finish(); throw err;
  }
}

async function executeAdmittedCliRun({
  runId, provider, prompt, workspacePath, screenshots = [], onData, onComplete, timeout, stallTimeoutMs = 0,
  reportFailure = true, toolFree = false, webOnly = false, isolateMtplxOpenCode = false, beforeExecute, maxTokens, captureClaudeOutputLimit = false,
}, permit, prelaunch) {
  const toolkit = requireToolkit();
  await patchRunMetadata(runId, runOwnership('cli'));

  const runsPath = join(runnerConfig.dataDir, 'runs');
  const runDir = join(runsPath, runId);
  await ensureDir(runDir);
  const outputPath = join(runDir, 'output.txt');
  const metadataPath = join(runDir, 'metadata.json');

  const startTime = Date.now();
  if (provider?.executionOptions && !provider.executionOptionAttribution) {
    const { prepareExecutionOptions } = await import('../lib/provider/providerExecutionOptions.js');
    const prepared = await prepareExecutionOptions(provider, provider.defaultModel, undefined, 'provider', { cwd: workspacePath });
    provider = prepared.provider;
    await patchRunMetadata(runId, { executionOptions: prepared.attribution, model: prepared.provider.defaultModel });
  }

  let output = '';
  // Track the stdout reply separately from the combined run transcript.
  let assistantOutput = '';
  const isClaude = isClaudeProvider(provider);
  // Screenshots and tool-free runs build their argv elsewhere, without the web-only recipe.
  if (webOnly && (toolFree || screenshots.length)) throw new Error('A web-only run takes text only');
  const toolFreeOpenCode = toolFree && isOpencodeCommand(provider.command);
  if (isolateMtplxOpenCode && (!toolFreeOpenCode || screenshots.length)) {
    throw new Error('The isolated MTPLX recipe requires a tool-free OpenCode text request');
  }
  const signInWarningPrefix = '\nWarning: this sign-in ends between ';
  let stderrTail = '\n';
  let claudeSignInExpiring = false;
  let immediateFallbackAnalysis = null;
  let childProcess = null;
  let spawnCommand;
  // True when the child is a credential-bootstrap WRAPPER supervising the real
  // harness, so every stop/timeout/cancel below must signal the whole process
  // group rather than the wrapper's pid alone (#7496). Set at spawn time; false
  // for every unwrapped provider, which keeps their teardown byte-identical.
  let processGroup = false;
  // Set by the wall-clock timeout below so the close handler can classify the
  // kill as a timeout instead of scanning the model's output for a category.
  let timeoutError = null;
  const detectImmediateFallbackSignal = createImmediateFallbackSignalDetector();

  const abortForImmediateFallbackSignal = (text) => {
    if (immediateFallbackAnalysis || childProcess.killed) return;
    const analysis = detectImmediateFallbackSignal(text);
    if (!analysis) return;
    immediateFallbackAnalysis = analysis;
    console.log(`⚡ Run ${runId} detected fallback signal (${analysis.category}); stopping ${provider.name || provider.id || provider.command}`);
    killProcessTree(childProcess, 'SIGTERM', { processGroup });
  };

  // Resolve (and log) the working directory before spawning, so a supplied-but-
  // missing workspace fails the run with an actionable message instead of
  // silently spawning in the PortOS checkout, where relative file writes from
  // the prompt would land in the wrong repo (#3180). Placed ahead of
  // prepareCliPrompt so a bad workspace short-circuits before any temp-file I/O.
  const { cwd: effectiveCwd, failure } = await resolveRunCwd({
    runId, workspacePath, label: `Run ${runId}`, startTime, onData, onComplete, reportFailure,
  });
  if (failure) { await permit.finish(); return; }
  let restrictedOpenCodeCommand;
  if (isolateMtplxOpenCode) {
    const { incompatibleOpenCodeError, restrictedOpenCodeExecutable } = await import('../lib/provider/restrictedOpenCodeCli.js');
    restrictedOpenCodeCommand = await restrictedOpenCodeExecutable(provider.command, effectiveCwd);
    if (!restrictedOpenCodeCommand) throw incompatibleOpenCodeError();
  }

  const prepareVision = screenshots.length > 0 ? await import('./visionCli.js') : null;
  const vision = prepareVision
    ? await prepareVision.prepareCliVisionRun({
        provider,
        imagePaths: screenshots,
        prompt,
        model: provider.defaultModel || null,
        effort: provider.effort || null,
      })
    : null;
  const cleanupVisionFiles = vision?.cleanup || (() => Promise.resolve());
  let cleanupPromptFile = () => {};
  let releaseOllamaWork = null;
  let egress = null;
  let openCodeCwd;
  const removeOpenCodeCwd = async () => {
    if (openCodeCwd) await rm(openCodeCwd, { recursive: true, force: true }).catch((error) => {
      console.error(`❌ Failed to remove restricted OpenCode workspace: ${error.code || error.name}`);
    });
  };
  // Everything staged for a child that never starts. The terminal handlers own it after the spawn.
  prelaunch.release = async () => {
    releaseOllamaWork?.();
    await egress?.close();
    cleanupPromptFile();
    await cleanupVisionFiles().catch(() => {});
    if (isolateMtplxOpenCode) {
      await removeOpenCodeCwd();
      await withRuntimeFileTurn(outputPath, () => removeOpenCodeRunHome(runDir)).catch(logOpenCodeHomeRemovalFailure);
    }
  };
  // Build provider-specific args for prompt delivery
  // `toolFree`: a one-shot over caller-supplied text gets no approval bypass
  // and no tools where the vendor can disable them (#9008). A vision run keeps
  // only the read tool its vendor opens the staged image with (#15576); a vendor
  // with no such posture gets the tool-free argv and fails closed rather than
  // running with its tools on.
  let builtArgs = vision
    ? (toolFree ? (imageReadOneShotArgs(provider, vision.invocation.args) ?? toolFreeOneShotArgs(provider, vision.invocation.args)).args : vision.invocation.args)
    : buildCliArgs(provider, { toolFree, webOnly });
  const launchModel = extractBakedModel(builtArgs) || provider.defaultModel;
  const useClaudeMessages = captureClaudeOutputLimit && toolFree && !vision
    && splashHarnessTarget(provider, launchModel)?.kind === 'claude';
  const claudeMessages = useClaudeMessages
    ? await import('./claudeCodeMessages.js').then(({ createClaudeCodeMessages }) => createClaudeCodeMessages())
    : null;
  const stdoutDecoder = claudeMessages ? new StringDecoder('utf8') : null;
  if (claudeMessages) builtArgs = claudeMessagesOneShotArgs(builtArgs);
  // Rewrite the argv for prompt delivery and learn whether to still write stdin:
  //   - Antigravity (`agy`): prompt spliced in as the --print VALUE (agy doesn't
  //     read stdin) → useStdin=false.
  //   - Grok: `--prompt-file /dev/stdin` on POSIX (fed by the stdin write below),
  //     rewritten to a temp file on Windows → useStdin=false.
  //   - Every other provider: unchanged, prompt over stdin → useStdin=true.
  // cleanupPromptFile removes any temp file after the run (no-op otherwise).
  const promptInput = vision ? vision.invocation.stdin : prompt;
  const prepared = (vision && vision.invocation.stdin == null)
    ? { args: builtArgs, useStdin: false, cleanup: () => {} }
    : prepareCliPrompt(provider.command, builtArgs, promptInput, { cwd: effectiveCwd });
  const { args, useStdin } = prepared;
  cleanupPromptFile = prepared.cleanup;
  console.log(`🚀 Executing CLI: ${provider.command} (${prompt.length} chars via ${useStdin ? 'stdin' : 'argv'}${vision ? `, ${screenshots.length} images` : ''})`);

  // Ollama-backed CLIs (claude-ollama, opencode-ollama) reach the daemon
  // themselves, so the toolkit's per-request `num_ctx` never applies to them —
  // hold the daemon at the provider's configured window (or warn) first. See
  // services/ollamaAgentContext.js.
  // Gated on the predicate here (not just inside the helper) so a cloud-provider
  // run — the overwhelmingly common case — takes no async hop at all, and the
  // import sits INSIDE that gate so it never instantiates the daemon manager's
  // subtree either. ~160 suites reach runner.js and none of them run ollama.
  const ollamaContext = isOllamaBackedProvider(provider)
    ? await import('./ollamaAgentContext.js')
      .then(({ ensureOllamaAgentContext }) => ensureOllamaAgentContext(provider, { model: launchModel ?? null }))
    : null;
  if (ollamaContext?.warning) onData?.(`${ollamaContext.warning}\n`);

  // Shared composition (provider.envVars + OpenCode models map + PWD pin +
  // CLAUDECODE strip) — see buildCliChildEnv. `guard: true` prepends the pm2
  // shim onto the final PATH so an unrestricted agent can't `pm2 kill` the
  // shared daemon.
  // Restricted Claude runs (image reads, web-only) ignore settings files. Carry only the user's
  // configured environment forward so Bedrock/gateway authentication still works.
  const restrictedSettingsEnv = ((vision && toolFree) || webOnly) && isClaude
    ? await getClaudeSettingsEnv()
    : null;
  const launchProvider = await resolveSplashHarnessContext(provider, launchModel);

  // Hold the daemon's window for the child's life. Finish this asynchronous
  // preparation before admission so a cancel while waiting still prevents spawn.
  releaseOllamaWork = isOllamaBackedProvider(provider)
    ? await import('./ollamaAgentContext.js').then(({ beginOllamaAgentWork }) => beginOllamaAgentWork(provider))
    : null;
  let runCwd = effectiveCwd;
  // OpenCode can import project plugins during discovery even with --pure.
  // Use a fresh cwd outside the workspace as well as private home and XDG roots.
  if (restrictedOpenCodeCommand) openCodeCwd = await mkdtemp(join(tmpdir(), 'portos-opencode-run-'));
  runCwd = openCodeCwd || vision?.invocation.cwd || effectiveCwd;
  // A web-only run reaches the network only through its own egress guard. A guard
  // that cannot start throws here, so the run does not start either.
  if (webOnly) {
    const { startWebOnlyEgress } = await import('../lib/egress/webOnlyEgress.js');
    egress = await startWebOnlyEgress([launchProvider.envVars, restrictedSettingsEnv, process.env]);
  }
  const childEnv = buildCliChildEnv({
    before: restrictedSettingsEnv, provider: launchProvider, cwd: runCwd, guard: true,
    model: launchModel,
    ...(toolFreeOpenCode ? { toolFree: true } : {}),
    ...(webOnly ? { webOnly: true, webOnlyProxyUrl: egress.url } : {}),
    ...(toolFree && maxTokens != null ? { splashClaudeMaxTokens: maxTokens } : {}),
    ...(isolateMtplxOpenCode ? {
      openCodeIsolationDir: resolve(runDir, 'opencode'),
      openCodeNpmCache: resolve(runnerConfig.dataDir, 'cache', 'opencode-isolated-npm'),
    } : {}),
  });
  // Resolve against the child PATH and apply any credential wrapper after
  // preparing prompt delivery. The restricted recipe uses the probed binary.
  const runCommand = restrictedOpenCodeCommand || vision?.invocation.command || provider.command;
  const launch = resolveCliSpawn(provider, runCommand, egress ? denyWebOnlyHosts(args, egress.endpointHosts) : args, childEnv);
  spawnCommand = launch.command;
  // A web-only run is stopped as a group too, so nothing the CLI started outlives a cancel.
  processGroup = needsProcessGroup(launch.wrapped || webOnly);
  if (beforeExecute) {
    try { await beforeExecute(); }
    catch (error) {
      // A refusal is a cancel, not a provider failure: do not let the outer catch record it again.
      prelaunch.recordClosed = true;
      await finalizeRunRecord({ runId, output: '', exitCode: 1, success: false, error: error.message, startTime,
        extras: { canceled: true, completionReason: 'canceled' } })
        .catch((err) => console.error(`❌ Run ${runId} could not record its refusal: ${err.errors?.[0]?.code || err.code || err.name}`));
      throw error;
    }
  }
  childProcess = spawn(spawnCommand, launch.args, {
    cwd: runCwd,
    env: childEnv,
    // Own process group ONLY for a bootstrap-wrapped spawn — see
    // needsProcessGroup. Never `unref()`ed: the child must still keep this
    // run's lifecycle observable exactly as a non-detached one does.
    detached: processGroup,
  });
  prelaunch.spawned = true;
  // A failed spawn leaves `pid` unset and may never emit `exit`.
  for (const release of [releaseOllamaWork, egress?.close].filter(Boolean)) {
    if (childProcess.pid == null) release();
    else childProcess.once('exit', release);
  }

  // Remember the detached group so the graceful-shutdown sweep can reach it:
  // detaching moved this child out of the server's own process group, and a
  // shutdown driven by a signal to THAT group would otherwise orphan it (#7496).
  trackDetachedGroup(childProcess, processGroup);

  // Claim the child's 'error' event in the SAME tick as spawn(). Everything
  // between here and the terminal handlers below — stdin delivery, the
  // external-run registration, the onRunStarted hook — can throw, and a throw
  // there leaves a live registered child whose 'error' has no listener; Node
  // re-throws an unhandled ChildProcess 'error' and kills the server process.
  // Buffer until the real handler is wired, then replay it exactly once
  // (same shape as `spawnDirectly` in agentCliSpawning.js).
  let pendingSpawnError = null;
  let handleSpawnError = null;
  childProcess.on('error', (err) => {
    if (handleSpawnError) handleSpawnError(err);
    else pendingSpawnError = err;
  });

  // Guard the stdin pipe BEFORE writing: a child that exits before reading it
  // (bad flag, missing CLI) emits EPIPE, and an unlistened stream 'error' out
  // here crashes the server. The 'error'/'close' handlers below settle the run.
  guardChildStdin(childProcess);

  // Pass prompt via stdin to avoid OS argv limits. When grok is delivered via a
  // Windows temp file (useStdin === false) the prompt is already on disk, so
  // just close stdin.
  deliverChildStdin(childProcess, useStdin ? promptInput : null, `run ${runId}`);

  // Track active run via the toolkit's declared external-run registry so its
  // stopRun/isRunActive/deleteRun account for this host-spawned child process.
  // A wrapped child registers a group-aware killable so /runs Stop signals
  // the whole process group (#7496).
  toolkit.services.runner.registerExternalRun(runId, processGroupKillable(childProcess, processGroup));

  // Call hooks — isolated like every other hook invocation here: a throw would
  // otherwise reject executeCliRun with the child already spawned and
  // registered, leaving the run permanently non-terminal.
  safeSettle(
    () => runnerConfig.hooks?.onRunStarted?.({ runId, provider: provider.name, model: launchModel }),
    `Run ${runId} onRunStarted hook`,
  );

  // Set timeout (default 5 min, guard against undefined which would fire immediately).
  // A caller can pass 0 to refuse that wall clock and, with stallTimeoutMs, stop
  // only after a stretch with no output and no process or workspace activity.
  const effectiveTimeout = timeout ?? provider.timeout ?? 300000;
  const stallMs = !(effectiveTimeout > 0) && Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs) : 0;
  // Probe at most every 30s, or half of stallMs for shorter timeouts, so a silent phase after
  // stream output can collect two comparable samples before stallMs elapses.
  const stallProbeMs = stallMs > 0 ? Math.min(30_000, Math.max(1, Math.floor(stallMs / 2))) : 0;
  let lastProgressAt = Date.now();
  let streamProgressSeq = 0;
  let clockStopped = false;
  let stallSample = null;
  let stallHandle = null;
  const noteProgress = () => { lastProgressAt = Date.now(); };
  const noteStreamProgress = () => {
    noteProgress();
    streamProgressSeq += 1;
    stallSample = null;
  };
  const killForClock = (message) => {
    if (!childProcess || childProcess.killed) return;
    console.log(`⏱️ Run ${runId} ${message}`);
    // Record the verdict BEFORE the kill: the close handler cannot otherwise
    // tell this SIGKILL apart from a provider failure, and killProcessTree
    // leaves `exitCode: null` — not the 124 the TUI runner synthesizes for
    // the same condition.
    timeoutError = message;
    killProcessTree(childProcess, 'SIGTERM', { processGroup });
  };
  const timeoutHandle = effectiveTimeout > 0 ? setTimeout(() => {
    killForClock(`CLI run timed out after ${effectiveTimeout}ms`);
  }, effectiveTimeout) : null;
  const scheduleStallCheck = (delayMs) => {
    if (clockStopped || stallProbeMs <= 0) return;
    stallHandle = setTimeout(() => {
      stallHandle = null;
      if (clockStopped) return;
      const silentMs = Math.max(0, Date.now() - lastProgressAt);
      if (silentMs < stallProbeMs) {
        scheduleStallCheck(Math.max(1, stallProbeMs - silentMs));
        return;
      }
      const probeStreamSeq = streamProgressSeq;
      const pid = childProcess?.pid;
      void sampleCliActivity(pid, runCwd).then((sample) => {
        if (clockStopped || streamProgressSeq !== probeStreamSeq || !sample) return;
        const hasComparableBaseline = Boolean(stallSample) && (stallSample.cpu != null || sample.cpu == null);
        if (activityAdvanced(stallSample, sample)) noteProgress();
        stallSample = sample;
        if (hasComparableBaseline && Date.now() - lastProgressAt >= stallMs) {
          killForClock(`CLI run timed out after ${stallMs}ms with no output or process activity (stalled)`);
        }
      }).catch(() => { /* a failed probe is not a stall */ }).finally(() => {
        if (clockStopped) return;
        const nextDelay = streamProgressSeq !== probeStreamSeq
          ? Math.max(1, stallProbeMs - Math.max(0, Date.now() - lastProgressAt))
          : stallProbeMs;
        scheduleStallCheck(nextDelay);
      });
    }, delayMs);
    stallHandle?.unref?.();
  };
  if (stallProbeMs > 0) scheduleStallCheck(stallProbeMs);

  childProcess.stdout?.on('data', (data) => {
    noteStreamProgress();
    if (claudeMessages) {
      claudeMessages.push(stdoutDecoder.write(data));
      return;
    }
    const text = data.toString();
    output += text;
    assistantOutput += text;
    onData?.(text);
    abortForImmediateFallbackSignal(text);
  });

  childProcess.stderr?.on('data', (data) => {
    noteStreamProgress();
    const text = data.toString();
    output += text;
    if (isClaude && !claudeSignInExpiring) {
      // Carry enough stderr across pipe chunks to detect a split notice.
      const stderr = stderrTail + text;
      claudeSignInExpiring = stderr.includes(signInWarningPrefix);
      stderrTail = stderr.slice(1 - signInWarningPrefix.length);
    }
    onData?.(text);
    abortForImmediateFallbackSignal(text);
  });

  // Node emits `error` for a spawn failure and commonly follows it with `close`.
  // Funnel both events through one promise so terminal persistence + hooks run
  // exactly once. The finalizer always merges into createRun's metadata instead
  // of replacing attribution fields on the spawn-error path.
  const childIdentitySaved = patchRunMetadata(runId, { executionChild: runChildIdentity(childProcess.pid) });
  let finalizationPromise = null;
  const settleRunFailure = (metadata) => {
    if (reportFailure) {
      settleCompletion(() => runnerConfig.hooks?.onRunFailed?.(metadata, metadata.error, output), `Run ${runId} onRunFailed hook`);
    } else {
      settleCompletion(() => runnerConfig.hooks?.onRunUnreported?.({ runId }), `Run ${runId} onRunUnreported hook`);
    }
  };

  const finalizeTerminal = async ({ exitCode, signal = null, spawnError = null }) => {
    await childIdentitySaved;
    const metadataStr = await readFile(metadataPath, 'utf-8').catch(() => '{}');
    let metadata = {};
    try {
      const parsed = JSON.parse(metadataStr);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch {
      console.log('⚠️ Corrupted metadata for run, using fresh');
    }

    // Direct callers may not have gone through createRun. Fill only absent
    // attribution fields; never overwrite the persisted provider/workspace.
    metadata.id ??= runId;
    if (metadata.providerId == null && provider.id) metadata.providerId = provider.id;
    if (metadata.providerName == null && (provider.name || provider.id)) metadata.providerName = provider.name || provider.id;
    if (metadata.model == null && provider.defaultModel) metadata.model = provider.defaultModel;
    // Record the resolved workspace for replay. A restricted run's temporary
    // cwd is private to this invocation and is removed on settlement.
    metadata.workspacePath ??= effectiveCwd;

    // Consume before unregistering: unregisterExternalRun deliberately clears
    // stale markers, while this close event is the one place that can turn the
    // marker into a canceled terminal outcome.
    const stopRequested = toolkit.services.runner.consumeExternalRunStop?.(runId) === true;
    // Codex handles the shutdown signal itself and exits 1, so Node may report
    // no signal. Preserve a graceful exit 0 while classifying that failure as
    // interruption before echoed prompt text can be mistaken for quota output.
    const hostInterrupted = isHostShuttingDown() && (!!signal || (exitCode != null && exitCode !== 0));
    const canceled = !spawnError && !immediateFallbackAnalysis && (stopRequested || hostInterrupted);

    try {
      clockStopped = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (stallHandle) clearTimeout(stallHandle);
      toolkit.services.runner.unregisterExternalRun(runId);
      cleanupPromptFile();
      await cleanupVisionFiles().catch((error) => console.error(`❌ Failed to clean CLI vision files: ${error.code || error.name}`));
      if (openCodeCwd) await removeOpenCodeCwd();
      if (spawnError) console.error(`❌ Run ${runId} spawn error: ${spawnError.message}`);

      metadata.endTime = new Date().toISOString();
      metadata.duration = Date.now() - startTime;
      metadata.exitCode = exitCode;
      metadata.success = spawnError ? false : exitCode === 0 && !immediateFallbackAnalysis && !canceled;
      let reasoningOutputLimit;
      if (claudeMessages) {
        claudeMessages.push(stdoutDecoder.end());
        const reply = claudeMessages.finish();
        assistantOutput = reply.text;
        output += assistantOutput;
        reasoningOutputLimit = reply.reasoningOutputLimit;
      }
      metadata.outputSize = Buffer.byteLength(output);
      if (claudeSignInExpiring) metadata.claudeSignInExpiring = true;

      if (spawnError) {
        // Name whatever was ACTUALLY spawned — for a credential-bootstrap
        // provider that's the bootstrap CLI, not the harness `provider.command`
        // names, and an ENOENT there means the bootstrap binary is missing.
        metadata.error = describeSpawnFailure(spawnError, spawnCommand);
        metadata.errorCategory = 'spawn_error';
      } else if (canceled) {
        metadata.canceled = true;
        metadata.completionReason = hostInterrupted ? 'host-shutdown' : 'canceled';
        metadata.error = hostInterrupted
          ? `CLI interrupted by PortOS shutdown${signal ? ` (signal ${signal})` : ''}`
          : `CLI canceled${signal ? ` (signal ${signal})` : ''}`;
        metadata.errorCategory = ERROR_CATEGORIES.CANCELED;
      } else if (!metadata.success && toolkit.services.errorDetection) {
        // A mid-stream fallback signal (e.g. usage-limit hit) SIGTERM-kills the
        // child; even an exit 0 must remain a failure so fallback can run.
        //
        // Our own wall-clock timeout is authoritative about WHY the child died,
        // so analyze that message rather than the output — the same guard
        // `finalizeRunRecord` applies to exit 124 for TUI runs. Codex echoes the
        // whole prompt to stdout, so scanning `output` for a category let one
        // word of story prose ("…without demanding credit.") match the
        // billing/credit pattern and file a plain 5-minute timeout as
        // `quota-exceeded`: a healthy provider benched and an investigation task
        // spawned over a run that simply needed longer (#3726).
        // A mid-stream signal outranks the clock in both places: it names a
        // specific provider condition, where the timeout only says the run ran
        // out of time — and the two can coexist if the deadline lands between
        // the signal's kill and the child's close.
        const timedOut = !!timeoutError && !immediateFallbackAnalysis;
        if (timedOut) metadata.completionReason = 'timeout';
        const errorAnalysis = immediateFallbackAnalysis
          || toolkit.services.errorDetection.analyzeError(
            metadata.persistContent === false
              ? (timedOut ? timeoutError : (metadata.error || ''))
              : (timedOut ? timeoutError : output),
            exitCode,
            metadata.persistContent === false ? undefined : { prompt: promptInput }
          );
        metadata.error = errorAnalysis.message || `Process exited with code ${exitCode}`;
        metadata.errorCategory = errorAnalysis.category;
        metadata.errorAnalysis = errorAnalysis;
      }

      await publishRuntimeFiles([outputPath, metadataPath], async () => {
        if (isolateMtplxOpenCode) {
          // Delete can win the turn while the child is winding down. Keep the
          // deleted record absent, then settle the caller as usual.
          const runExists = await stat(runDir).then(() => true, error => error.code !== 'ENOENT');
          if (!runExists) return;
          await removeOpenCodeRunHome(runDir);
        }
        const redactContent = metadata.persistContent === false;
        const writeOpts = redactContent ? { mode: PRIVATE_RUN_FILE_MODE, dirMode: PRIVATE_RUN_DIR_MODE } : undefined;
        const write = (path, data) => writeOpts ? atomicWrite(path, data, writeOpts) : atomicWrite(path, data);
        await write(outputPath, redactContent ? REDACTED_RUN_CONTENT : output);
        await write(metadataPath, metadata);
      });

      // Isolate lifecycle hooks from onComplete so a hook failure never changes
      // the terminal result or prevents the caller from settling.
      if (metadata.success) {
        settleCompletion(() => runnerConfig.hooks?.onRunCompleted?.(metadata, output), `Run ${runId} onRunCompleted hook`);
      } else if (canceled) {
        settleCompletion(() => runnerConfig.hooks?.onRunCanceled?.({ runId }), `Run ${runId} onRunCanceled hook`);
      } else {
        settleRunFailure(metadata);
      }
      settleCompletion(() => onComplete?.(metadata.success
        ? { ...metadata, text: assistantOutput || output, ...(reasoningOutputLimit ? { reasoningOutputLimit } : {}) }
        : metadata), `Run ${runId} onComplete`);
      permit.finish();
      return metadata;
    } catch (err) {
      const handler = spawnError ? 'error' : 'close';
      console.error(`❌ Run ${runId} ${handler} handler error: ${err.message}`);
      const failMetadata = {
        ...metadata,
        endTime: new Date().toISOString(),
        duration: Date.now() - startTime,
        exitCode,
        success: false,
        error: `Run finalization failed: ${err.message}`,
        errorCategory: 'finalization_error',
        outputSize: Buffer.byteLength(output),
        ...(canceled ? { canceled: true, completionReason: hostInterrupted ? 'host-shutdown' : 'canceled' } : {}),
      };
      if (canceled) {
        settleCompletion(() => runnerConfig.hooks?.onRunCanceled?.({ runId }), `Run ${runId} onRunCanceled hook`);
      } else {
        settleRunFailure(failMetadata);
      }
      settleCompletion(() => onComplete?.(failMetadata), `Run ${runId} onComplete`);
      return failMetadata;
    }
  };
  const finalizeOnce = (terminal) => {
    if (!finalizationPromise) finalizationPromise = finalizeTerminal(terminal);
    return finalizationPromise;
  };

  let terminalSpawnError = null;
  handleSpawnError = (err) => {
    terminalSpawnError = err;
    // With no pid there was no child. Otherwise close owns physical exit.
    if (!childProcess.pid) void finalizeOnce({ exitCode: -1, spawnError: err });
  };

  childProcess.on('close', (code, signal) => {
    void finalizeOnce({ exitCode: code, signal, spawnError: terminalSpawnError });
  });

  // A failed spawn emits 'error' and commonly 'close' after it; finalizeOnce
  // is idempotent, so replaying the buffered error here settles the run and
  // the later 'close' is a no-op.
  if (pendingSpawnError) handleSpawnError(pendingSpawnError);

  return runId;
}

export async function executeApiRun(options) {
  return requireToolkit().services.runner.executeApiRun(options);
}

/**
 * Register an in-flight run's killable process (ChildProcess or IPty) in the
 * toolkit's declared external-run registry the toolkit `stopRun`/`isRunActive`/
 * `deleteRun` consult. Used by `executeTuiRun` so TUI runs can be stopped from
 * /runs the same way CLI runs can. Both ChildProcess and node-pty IPty expose
 * `.kill(signal?)`.
 */
export function registerActiveRun(runId, killable) {
  requireToolkit().services.runner.registerExternalRun(runId, killable);
}

export function unregisterActiveRun(runId) {
  // No-throw read: cleanup paths may run after the toolkit is gone (e.g.
  // shutdown), so use `getAIToolkitInstance()` rather than `requireToolkit()`.
  getAIToolkitInstance()?.services?.runner?.unregisterExternalRun?.(runId);
}

/**
 * Consume the toolkit's one-shot marker that says stopRun initiated this
 * external child/PTY exit. The TUI runner reads it inside onExit before its
 * normal cleanup unregisters the run.
 */
export function consumeRunStopRequested(runId) {
  return getAIToolkitInstance()?.services?.runner?.consumeExternalRunStop?.(runId) === true;
}

export async function stopRun(runId) {
  // The toolkit's stopRun now consults the external-run registry first (it kills
  // the registered child/pty before falling back to its own activeRuns map), so
  // this is a thin pass-through.
  return requireToolkit().services.runner.stopRun(runId);
}

export async function getRun(runId) {
  return requireToolkit().services.runner.getRun(runId);
}

export async function getRunOutput(runId) {
  return requireToolkit().services.runner.getRunOutput(runId);
}

export async function getRunPrompt(runId) {
  return requireToolkit().services.runner.getRunPrompt(runId);
}

export async function listRuns(limit, offset, source) {
  return requireToolkit().services.runner.listRuns(limit, offset, source);
}

export async function deleteRun(runId) {
  return requireToolkit().services.runner.deleteRun(runId);
}

export async function deleteFailedRuns() {
  return requireToolkit().services.runner.deleteFailedRuns();
}

export async function deleteRunsBySource(sourceMatcher, filter) {
  return requireToolkit().services.runner.deleteRunsBySource(sourceMatcher, filter);
}

export async function isRunActive(runId) {
  return requireToolkit().services.runner.isRunActive(runId);
}

/**
 * Count of in-flight LLM/pipeline runs the toolkit is tracking right now —
 * counts and lifecycle only, never a prompt or a response. Feeds the
 * system-idle gate (`server/lib/systemIdle.js`) so a live run blocks the
 * unattended updater the same way a CoS agent or a Persistent Mind turn does.
 * `null` (not 0) when the toolkit isn't loaded to read from — a boot-race
 * absence must not manufacture the zero that unlocks a restart.
 */
export async function getActiveRunCount() {
  return getAIToolkitInstance()?.services?.runner?.getActiveRunCount?.() ?? null;
}

/** Bounded, content-free detail for the system activity inspector. */
export async function getActiveRunSummaries() {
  return getAIToolkitInstance()?.services?.runner?.getActiveRunSummaries?.() ?? null;
}
