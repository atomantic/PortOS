import { readFile, writeFile, mkdir, access, chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
// Dependency-light shared module (node builtins + pure arg builder only), so
// importing it from this standalone process doesn't pull in the AI toolkit.
// Lets the autofixer honor the user's configured CLI provider/model instead
// of hardcoding `claude -p`.
import { runCliProviderPrompt } from '../server/lib/cliProviderRun.js';
import { signalDetachedGroups } from '../server/lib/credentialBootstrap.js';
import { scrubSecretTokens } from '../server/lib/secretText.js';
import { agentGuardEnv } from '../server/lib/agentGuard/index.js';
import {
  sanitizeChildEnv,
  collectSecretEnvValues,
  buildFixPrompt,
  pickRepairProvider,
  repairWorkspaceHold,
  validateProposedDiff,
  isGitRepo,
  createDisposableWorktree,
  collectWorktreeDiff,
  removeWorktree,
  sweepStaleWorktrees,
  applyDiffToLive,
  revertDiffFromLive,
  runVerifyCommand,
} from './sandbox.js';
import { createStagedFixStore, isAutofixerSessionId, buildAutofixerSessionId, processNameFromSessionId } from './stagedFixes.js';
import { writeHistoryFile, writeHistoryJson } from './historyFiles.js';
import { startAutofixerUi } from './ui.js';
import { execPm2, listProcessesStrict, DATA_DIR, AUTOFIXER_DIR, INDEX_FILE, loadApps } from './shared.js';

// Prepend the guarded pm2 shim to this process's PATH as defense-in-depth. The
// fix agent runs restricted (claude without Bash, or codex's sandbox) in an
// isolated worktree with a sanitized env, so it should never invoke pm2 at all. Our own
// execPm2 calls use an absolute PM2_BIN, so they bypass the shim. sanitizeChildEnv
// preserves this guarded PATH into the agent's env.
Object.assign(process.env, agentGuardEnv());

const stagedFixes = createStagedFixStore({ root: AUTOFIXER_DIR, loadApps, execPm2 });

// Monitor paths
const PROVIDERS_FILE = join(DATA_DIR, 'providers.json');
const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
const SESSIONS_DIR = join(AUTOFIXER_DIR, 'sessions');
const SESSION_HISTORY_LIMIT = 100;
// Disposable worktrees for isolated repair runs (gitignored under data/).
const WORKTREES_DIR = join(AUTOFIXER_DIR, 'worktrees');
// Bound the agent-proposed patch before it can reach the live checkout.
const MAX_DIFF_BYTES = 200 * 1024;

// Track fixed processes to avoid repeated fixes
const recentlyFixed = new Map();
const FIX_COOLDOWN = 30 * 60 * 1000; // 30 minutes
const CHECK_INTERVAL = 15 * 60 * 1000; // 15 minutes
const SHUTDOWN_TIMEOUT_MS = 15_000;
const GROUP_KILL_GRACE_MS = 5_000;
// A live patch may need to finish git apply, a PM2 restart and a rollback.
// Leave time for their existing command bounds, below PM2's 250s kill timeout.
const PATCH_SHUTDOWN_TIMEOUT_MS = 249_000;
let checkTimer = null;
let shuttingDown = false;
const shutdownController = new AbortController();
let stopUi;
let historyTail = Promise.resolve();
// The repair in flight, so a shutdown can record it as interrupted.
let activeRepair = null;

// Parse JSON, returning `fallback` on read OR parse failure. A corrupt config
// file (partial write, hand-edit) must not throw inside fixProcess — this runs
// in the autofixer's interval loop, outside any request lifecycle, where an
// uncaught throw would take the process down.
async function readJsonSafe(file, fallback) {
  const data = await readFile(file, 'utf8').catch(() => null);
  if (data == null) return fallback;
  try {
    return JSON.parse(data);
  } catch (err) {
    console.error(`❌ [Autofixer] Corrupt JSON in ${basename(file)} (${err.code || 'parse error'})`);
    return fallback;
  }
}

// Load PortOS's AI provider registry (shared data file) so the autofixer runs
// through whichever CLI provider the user configured rather than hardcoding
// claude. Returns the on-disk provider map keyed by id.
async function loadProviders() {
  const parsed = await readJsonSafe(PROVIDERS_FILE, { providers: {} });
  return parsed.providers || {};
}

// Load PortOS settings — `settings.autofixer = { providerId, model }` selects
// which CLI provider/model fixes crashed processes.
async function loadSettings() {
  return readJsonSafe(SETTINGS_FILE, {});
}

async function getMonitoredProcesses() {
  const apps = await loadApps();
  const processes = new Set();

  for (const app of apps) {
    for (const procName of app.pm2ProcessNames || []) {
      processes.add(procName);
    }
  }

  return Array.from(processes);
}

// Find app by process name
async function findAppByProcess(processName) {
  const apps = await loadApps();
  return apps.find(app =>
    (app.pm2ProcessNames || []).includes(processName)
  );
}

// History management
// Record a repair that never reached finalize (daemon restarted mid-run).
async function recordInterrupted({ sessionId, processName, app, startTime, prompt = '', output = '' }) {
  const endTime = new Date().toISOString();
  const metadata = {
    sessionId, startTime, endTime,
    duration: new Date(endTime).getTime() - new Date(startTime).getTime(),
    exitCode: -1, success: false, processName,
    appName: app?.name, appId: app?.id, repoPath: app?.repoPath,
    type: 'autofixer', isolated: true, interrupted: true,
    error: 'interrupted: autofixer restarted during repair',
  };
  await saveSession(sessionId, prompt, output, metadata);
}

// Sweep worktrees leaked by repairs a restart interrupted, and record each.
async function sweepInterruptedRepairs() {
  const swept = await sweepStaleWorktrees(WORKTREES_DIR);
  for (const sessionId of swept) {
    // Only autofixer session directories get a history row; anything else in
    // the worktrees dir was never a repair and can't be pruned later.
    if (!isAutofixerSessionId(sessionId)) continue;
    // Shutdown already recorded this repair with its real start time, prompt and
    // partial output; a second empty write would destroy that evidence.
    const alreadyRecorded = await access(join(SESSIONS_DIR, sessionId, 'metadata.json')).then(() => true, () => false);
    if (alreadyRecorded) continue;
    const processName = processNameFromSessionId(sessionId) || 'unknown';
    const now = new Date().toISOString();
    await recordInterrupted({ sessionId, processName, startTime: now }).catch((err) => {
      console.error(`❌ [Autofixer] Could not record interrupted session ${sessionId}: ${err.message}`);
    });
  }
  if (swept.length) console.warn(`🧹 [Autofixer] Swept ${swept.length} worktree(s) left by interrupted repairs`);
}

async function ensureHistoryDir() {
  await mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 });
  // Restrict access to existing session artifacts and abandoned temp files too.
  await chmod(AUTOFIXER_DIR, 0o700);
  await chmod(SESSIONS_DIR, 0o700);
  await chmod(INDEX_FILE, 0o600).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    await writeFile(INDEX_FILE, '[]', { flag: 'wx', mode: 0o600 });
    await chmod(INDEX_FILE, 0o600);
  });
}

async function loadIndex() {
  const index = await readJsonSafe(INDEX_FILE, null);
  if (index == null) {
    throw new Error('Autofixer history index is unreadable');
  }
  if (!Array.isArray(index)) {
    throw new Error('Autofixer history index must be an array');
  }
  if (index.some(entry => typeof entry?.sessionId !== 'string')) {
    throw new Error('Autofixer history index contains an invalid session entry');
  }
  return index;
}

async function canPruneSession(sessionId) {
  return stagedFixes.canPrune(sessionId).catch(() => {
    console.error('❌ [Autofixer] Could not determine a session’s staged disposition during cleanup');
    return false;
  });
}

async function removeSessionDirectory(sessionId) {
  await rm(join(SESSIONS_DIR, sessionId), { recursive: true, force: true }).catch(() => {
    console.error('❌ [Autofixer] Could not remove a retired session directory');
  });
}

async function sweepOrphanedSessions() {
  const indexed = new Set((await loadIndex()).map(entry => entry.sessionId));
  if (!(await lstat(SESSIONS_DIR)).isDirectory()) return;
  // Remove one session at a time so a legacy backlog cannot fan out I/O.
  for (const entry of await readdir(SESSIONS_DIR, { withFileTypes: true })) {
    if (entry.isDirectory() && isAutofixerSessionId(entry.name)
      && !indexed.has(entry.name) && await canPruneSession(entry.name)) {
      await removeSessionDirectory(entry.name);
    }
  }
}

function saveSession(sessionId, prompt, output, metadata, patch) {
  const write = historyTail.then(() => writeSession(sessionId, prompt, output, metadata, patch));
  historyTail = write.catch(() => {});
  return write;
}

async function writeSession(sessionId, prompt, output, metadata, patch) {
  const sessionDir = join(SESSIONS_DIR, sessionId);
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  await chmod(sessionDir, 0o700);

  const scrubbedOutput = scrubSecretTokens(output);
  await writeHistoryFile(join(sessionDir, 'prompt.txt'), prompt);
  await writeHistoryFile(join(sessionDir, 'output.txt'), scrubbedOutput);
  // The staged/applied patch is the human-reviewable artifact of the fix — keep
  // it beside the session so a user can inspect (and, when auto-promote is off,
  // manually apply) exactly what the agent proposed.
  if (typeof patch === 'string' && patch.trim().length > 0) {
    await writeHistoryFile(join(sessionDir, 'fix.patch'), patch);
  }

  // Publish metadata only once the patch is readable.
  await writeHistoryJson(join(sessionDir, 'metadata.json'), metadata);

  const index = await loadIndex();
  const indexEntry = {
    sessionId: metadata.sessionId,
    startTime: metadata.startTime,
    endTime: metadata.endTime,
    duration: metadata.duration,
    success: metadata.success,
    promoted: metadata.promoted || false,
    staged: metadata.staged || false,
    processName: metadata.processName,
    appName: metadata.appName,
    outputSize: scrubbedOutput.length
  };

  // One row per session: a re-save replaces the earlier row instead of duplicating it.
  const existing = index.findIndex(entry => entry.sessionId === sessionId);
  if (existing >= 0) index.splice(existing, 1);
  index.unshift(indexEntry);
  const evicted = new Set();
  if (index.length > SESSION_HISTORY_LIMIT) {
    const overflow = index.splice(SESSION_HISTORY_LIMIT);
    // Metadata reflects manual apply/discard; the staged flag in the index
    // records only the original repair outcome.
    for (const entry of overflow) {
      if (!isAutofixerSessionId(entry.sessionId)) continue;
      if (!await canPruneSession(entry.sessionId)) {
        index.push(entry);
      } else {
        evicted.add(entry.sessionId);
      }
    }
  }

  await writeHistoryJson(INDEX_FILE, index.map(({ promptPreview, ...entry }) => entry));
  if (evicted.size && (await lstat(SESSIONS_DIR)).isDirectory()) {
    const retained = new Set(index.map(entry => entry.sessionId));
    for (const id of evicted) {
      if (!retained.has(id) && await canPruneSession(id)) await removeSessionDirectory(id);
    }
  }
}

async function getProcessLogs(processName) {
  const { stdout: errLogs } = await execPm2(['logs', processName, '--lines', '100', '--nostream', '--err']).catch(() => {
    throw new Error(`PM2 stderr logs unavailable for ${processName.replace(/[\r\n]/g, ' ').slice(0, 120)} — skipping repair`);
  });
  const { stdout: outLogs } = await execPm2(['logs', processName, '--lines', '50', '--nostream', '--out']).catch(() => {
    throw new Error(`PM2 stdout logs unavailable for ${processName.replace(/[\r\n]/g, ' ').slice(0, 120)} — skipping repair`);
  });
  return { errLogs, outLogs };
}

// Cooldown management
function isOnCooldown(processName) {
  const lastFix = recentlyFixed.get(processName);
  if (!lastFix) return false;
  return (Date.now() - lastFix) < FIX_COOLDOWN;
}

function markAsFixed(processName) {
  recentlyFixed.set(processName, Date.now());
}

async function loadRepairConfig() {
  // Resolve the configured CLI provider/model (settings.autofixer), falling
  // back to claude-code when unset, restricted to CLIs with an enforced
  // restricted mode. `autoPromote` and `verifyCommand` come from the same slice.
  const providers = await loadProviders();
  const settings = await loadSettings();
  const autofixerCfg = settings.autofixer || {};
  const picked = pickRepairProvider(providers, autofixerCfg);
  const autoPromote = autofixerCfg.autoPromote === true; // default OFF — stage only
  const verifyCommand = typeof autofixerCfg.verifyCommand === 'string' ? autofixerCfg.verifyCommand.trim() : '';
  // Explicit opt-in under Settings > Features > Docker containment.
  const docker = {
    enabled: settings.instanceFeatures?.['docker-containment']?.enabled === true,
    settings: settings.dockerContainment ?? {},
  };
  return { picked, autoPromote, verifyCommand, docker };
}

function runRepairAgent({ processName, picked, prompt, worktreePath, childEnv, outputBuffer }) {
  console.log(`🤖 [Autofixer] Repairing ${processName} in isolated worktree via ${picked.provider.id}${picked.model ? ` (${picked.model})` : ''} [${picked.mode}]`);

  return runCliProviderPrompt({
    provider: picked.provider,
    model: picked.model,
    prompt,
    cwd: worktreePath,
    baseEnv: childEnv,
    signal: shutdownController.signal,
    timeoutMs: 600000, // 10 min — a fix may need several read/edit cycles
    onData: (chunk, stream) => {
      if (stream === 'stderr') {
        outputBuffer.push(`[STDERR] ${chunk}`);
        process.stderr.write(chunk);
      } else {
        outputBuffer.push(chunk);
        process.stdout.write(chunk);
      }
    },
  });
}

function validateRepair(result, diff, childEnv, provider) {
  const agentOk = !result.error && result.partial === false && result.exitCode === 0;
  // The live env's provider-auth values (incl. runner-injected provider.envVars
  // keys) — reject any diff that tries to write one into the repo (agent
  // read-then-promote exfil backstop).
  const secretValues = collectSecretEnvValues(childEnv, provider?.envVars);
  return agentOk
    ? validateProposedDiff(diff, { maxBytes: MAX_DIFF_BYTES, secretValues })
    : { ok: false, reason: `agent did not complete: ${result.error || 'repair process returned incomplete output or an unsuccessful exit'}`, files: [] };
}

async function verifyRepair(processName, verifyCommand, worktreePath, docker, outputBuffer) {
  console.log(`🧪 [Autofixer] Verifying ${processName} fix: ${verifyCommand}`);
  const verifyPromise = runVerifyCommand(verifyCommand, worktreePath, {
    dataDir: DATA_DIR, docker, signal: shutdownController.signal,
  });
  activeRepair.verifyPromise = verifyPromise;
  const verify = await verifyPromise;
  if (!shuttingDown) {
    if (!verify.contained) console.warn(`🛑 [Autofixer] ${verify.output}`);
    outputBuffer.push(`\n[VERIFY exit ${verify.code}]\n${verify.output}`);
  }
  return verify;
}

async function inspectRepair({ result, processName, worktreePath, childEnv, provider, verifyCommand, docker, outputBuffer }) {
  // Collect the agent's edits as a diff BEFORE tearing down the worktree. A
  // spawn failure / timeout can leave a partial edit — don't promote or stage
  // work from an agent that didn't finish cleanly.
  if (shuttingDown) return null;
  const diff = await collectWorktreeDiff(worktreePath);
  if (shuttingDown) return null;
  const validation = validateRepair(result, diff, childEnv, provider);
  const verify = validation.ok && verifyCommand
    ? await verifyRepair(processName, verifyCommand, worktreePath, docker, outputBuffer)
    : null;
  return { diff, validation, verify };
}

function promoteRepair(processName, repoPath, diff, completeRepair) {
  return stagedFixes.serializePatch(async () => {
    const applied = await applyDiffToLive(repoPath, diff, AUTOFIXER_DIR);
    if (!applied.ok) {
      console.error(`❌ [Autofixer] Promotion blocked: ${applied.error}`);
      return completeRepair(false, false, applied.error, true);
    }
    const restart = await execPm2(['restart', processName]).catch(error => ({ error: error.message }));
    if (restart.error) {
      const reverted = await revertDiffFromLive(repoPath, diff, AUTOFIXER_DIR);
      const error = `${restart.error}${reverted.error ? ` (rollback also failed: ${reverted.error})` : ''}`;
      console.error(`❌ [Autofixer] Restart failed for ${processName}: ${error}`);
      return completeRepair(false, false, error, true);
    }
    console.log(`🚀 [Autofixer] Promoted + restarted ${processName}`);
    return completeRepair(true, false, null, true);
  });
}

// Run an autonomous repair, ISOLATED from the live checkout.
//
// The crash logs handed to this agent are untrusted (a payload reflected into a
// process's stderr can carry injected instructions), so we never let the agent
// touch the live repository or inherit host credentials. The flow:
//   1. Require a git checkout and cut a disposable, detached worktree at HEAD.
//   2. Sanitize the child env down to system + AI-provider auth only.
//   3. Run the agent against the worktree with a fenced, untrusted-log prompt,
//      only on a provider with an enforced restricted mode (pickRepairProvider).
//   4. Collect + validate the resulting diff (size/scope/forbidden paths).
//   5. Optionally verify it against a user-configured test command, contained.
//   6. Promotion gate: only when the user opted into `autoPromote` do we apply
//      the diff to the live checkout and restart the process; otherwise the
//      validated patch is staged beside the session for manual review.
async function fixProcess(processName, app, errorLogs, outputLogs) {
  const sessionId = buildAutofixerSessionId(processName);
  const startTime = new Date().toISOString();

  console.log(`🔧 [Autofixer] Starting isolated fix for ${processName}: ${sessionId}`);

  await ensureHistoryDir();

  const prompt = buildFixPrompt({ processName, app, errorLogs, outputLogs });
  const outputBuffer = [];

  const { picked, autoPromote, verifyCommand, docker } = await loadRepairConfig();

  // Single completion path — write the session record + return the result.
  const finalize = async ({ success, exitCode, error, extra = {}, patch, cooldown }, promotionStarted = false) => {
    if (shuttingDown && !promotionStarted) return { success: false, sessionId };
    const endTime = new Date().toISOString();
    const duration = new Date(endTime).getTime() - new Date(startTime).getTime();
    const output = outputBuffer.join('') + (error ? `\n[ERROR] ${error}` : '');

    const log = success ? console.log : console.error;
    log(`${success ? '✅ [Autofixer] Fix produced' : '❌ [Autofixer] Fix failed'} for ${processName} (exit code: ${exitCode})`);

    const metadata = {
      sessionId,
      startTime,
      endTime,
      duration,
      exitCode,
      success,
      processName,
      appName: app.name,
      appId: app.id,
      repoPath: app.repoPath,
      type: 'autofixer',
      isolated: true,
      autoPromote,
      provider: picked.provider?.id || null,
      model: picked.model || null,
      restriction: picked.mode || null,
      ...extra,
      ...(error ? { error } : {}),
    };

    // Cool down whenever a usable fix was produced (promoted, staged, OR
    // applied-but-restart-failed) — not just on full success — so a crash the
    // agent already addressed doesn't re-trigger the LLM every 15-min cycle.
    // Set before persisting: a failed history write must not disable the cooldown.
    if (cooldown ?? success) markAsFixed(processName);
    activeRepair = null;
    await saveSession(sessionId, prompt, output, metadata, patch);
    console.log(`💾 [Autofixer] Saved session: ${sessionId}`);
    return { success, sessionId, output, ...(error ? { error } : {}) };
  };

  if (picked.error) {
    outputBuffer.push(`[ERROR] ${picked.error}`);
    console.warn(`🛑 [Autofixer] Not repairing ${processName}: ${picked.error}`);
    return finalize({ success: false, exitCode: -1, error: picked.error });
  }

  // ISOLATION REQUIREMENT: no git checkout ⇒ no rollback boundary ⇒ we refuse
  // to run an autonomous, file-editing agent driven by untrusted logs.
  if (!(await isGitRepo(app.repoPath))) {
    const reason = `refusing autonomous repair for ${processName}: app checkout is not a git repository (no rollback boundary)`;
    console.error(`🛑 [Autofixer] ${reason}`);
    return finalize({ success: false, exitCode: -1, error: reason, extra: { isolated: false } });
  }

  const wt = await createDisposableWorktree(app.repoPath, WORKTREES_DIR, sessionId);
  if (wt.error) {
    console.error(`🛑 [Autofixer] Could not isolate ${processName}: ${wt.error}`);
    return finalize({ success: false, exitCode: -1, error: `worktree isolation failed: ${wt.error}`, extra: { isolated: false } });
  }
  const worktreePath = wt.path;
  activeRepair = { sessionId, processName, app, startTime, prompt, outputBuffer, worktreePath };
  // A removal attempt is made once, either after the diff is collected or on an error exit.
  let worktreeRemoved = false;
  const removeDisposableWorktree = async () => {
    if (worktreeRemoved) return;
    worktreeRemoved = true;
    await removeWorktree(app.repoPath, worktreePath);
  };
  try {
    const workspaceHold = await repairWorkspaceHold(picked.mode, app.repoPath, worktreePath);
    if (shuttingDown) return;
    if (workspaceHold) {
      console.warn(`🛑 [Autofixer] ${workspaceHold}`);
      await removeDisposableWorktree();
      return finalize({ success: false, exitCode: -1, error: workspaceHold, extra: { isolated: true } });
    }
    // Strip host credentials the agent has no business seeing — it keeps only
    // system + AI-provider auth. provider.envVars still overlays inside the runner.
    const childEnv = sanitizeChildEnv(process.env);

    const result = await runRepairAgent({ processName, picked, prompt, worktreePath, childEnv, outputBuffer });

    const repair = await inspectRepair({ result, processName, worktreePath, childEnv, provider: picked.provider, verifyCommand, docker, outputBuffer });
    if (!repair || shuttingDown) return;
    const { diff, validation, verify } = repair;

    // The worktree is disposable once its diff and verification result are in memory.
    await removeDisposableWorktree();
    if (shuttingDown) return;

    const producedFix = validation.ok && (!verifyCommand || verify?.ok);
    const completeRepair = (promoted, staged, promotionError, promotionStarted = false) => finalize({
      success: producedFix && (autoPromote ? promoted : true),
      cooldown: producedFix,
      exitCode: result.exitCode ?? -1,
      error: result.error || promotionError || (!validation.ok ? validation.reason : null) || null,
      patch: validation.ok ? diff : undefined,
      extra: {
        promoted,
        staged,
        diffBytes: Buffer.byteLength(diff || '', 'utf8'),
        changedFiles: validation.files,
        diffValid: validation.ok,
        ...(validation.ok ? {} : { diffRejectedReason: validation.reason }),
        ...(verify ? { verify: { ran: true, ok: verify.ok, exitCode: verify.code, contained: verify.contained } } : { verify: { ran: false } }),
      },
    }, promotionStarted);

    if (!producedFix) {
      console.warn(`⚠️ [Autofixer] Fix not promotable: ${validation.reason || (verify && `verify exit ${verify.code}`) || 'unknown'}`);
      return completeRepair(false, false, null);
    }
    if (!autoPromote) {
      console.log(`📋 [Autofixer] Fix staged for review (auto-promote off): ${sessionId}`);
      return completeRepair(false, true, null);
    }

    return await promoteRepair(processName, app.repoPath, diff, completeRepair);
  } finally {
    // Shutdown keeps activeRepair and the worktree so the interrupted record and the next startup sweep see them.
    if (!shuttingDown) {
      activeRepair = null;
      await removeDisposableWorktree().catch(() => {});
    }
  }
}

// Main check function
async function checkAndFixProcesses() {
  console.log(`🔍 [Autofixer] Checking PM2 processes...`);

  const monitoredProcesses = await getMonitoredProcesses();

  if (monitoredProcesses.length === 0) {
    console.log(`⚠️ [Autofixer] No apps registered in PortOS`);
    return;
  }

  // `listProcessesStrict()` returns `null` when the read itself FAILED (vs `[]`
  // for a successful read with no processes) — the absent-vs-empty contract
  // from issue #968, now shared with `server/services/pm2.js` (#8164). A
  // failed read must not be reported as "no PM2 processes found": that would
  // silently skip repair on the exact cycle a crashed process most needs it.
  const pm2List = await listProcessesStrict();

  if (pm2List === null) {
    console.error(`❌ [Autofixer] PM2 process read failed — skipping this check cycle`);
    return;
  }

  if (pm2List.length === 0) {
    console.log(`⚠️ [Autofixer] No PM2 processes found`);
    return;
  }

  const crashedProcesses = pm2List.filter(proc => {
    const status = proc.pm2_env?.status;
    // The combined process is the watchdog. It cannot repair itself, and
    // awaiting its own PM2 restart would block the shutdown drain.
    return proc.name !== 'portos-autofixer' && status === 'errored' && monitoredProcesses.includes(proc.name);
  });

  if (crashedProcesses.length === 0) {
    console.log(`✅ [Autofixer] All monitored processes healthy`);
    return;
  }

  console.log(`🚨 [Autofixer] Found ${crashedProcesses.length} crashed process(es)`);

  for (const proc of crashedProcesses) {
    if (shuttingDown) break;
    const processName = proc.name;

    if (isOnCooldown(processName)) {
      console.log(`⏳ [Autofixer] ${processName} is on cooldown, skipping`);
      continue;
    }

    // One unreadable process must not abort the cycle for the others.
    try {
      const app = await findAppByProcess(processName);
      if (!app) {
        console.log(`⚠️ [Autofixer] No app found for process ${processName}, skipping`);
        continue;
      }

      console.log(`🔧 [Autofixer] Attempting to fix ${processName} (${app.name})...`);

      const { errLogs, outLogs } = await getProcessLogs(processName);
      if (!shuttingDown) await fixProcess(processName, app, errLogs, outLogs);
    } catch (error) {
      if (!shuttingDown) console.error(`❌ [Autofixer] Repair cycle failed for ${processName}: ${error?.message || String(error)}`);
    }
  }
}

function scheduleNextCheck() {
  if (shuttingDown) return;

  checkTimer = setTimeout(() => {
    checkTimer = null;
    void runCheckCycle();
  }, CHECK_INTERVAL);
}

// Schedule from completion rather than wall-clock time so a long-running fix
// cannot overlap the next process scan. Errors are contained here because this
// loop runs outside a request lifecycle and must keep retrying autonomously.
async function runCheckCycle() {
  try {
    if (!stopUi) {
      // Keep monitoring when the dashboard port is busy. The next cycle also
      // retries the listener, so resolving the port conflict needs no restart.
      stopUi = await startAutofixerUi(stagedFixes).catch(error => {
        console.error(`❌ [Autofixer] Dashboard startup failed: ${error.message}`);
        return null;
      });
      if (shuttingDown) {
        await stopUi?.();
        return;
      }
    }
    await checkAndFixProcesses();
  } catch (error) {
    if (!shuttingDown) console.error(`❌ [Autofixer] Process check failed: ${error?.message || String(error)}`);
  } finally {
    scheduleNextCheck();
  }
}

// Main loop
async function main() {
  console.log(`🚀 [Autofixer] Starting PortOS Autofixer daemon`);
  console.log(`⏱️ [Autofixer] Check interval: ${CHECK_INTERVAL / 60000} minutes`);
  console.log(`⏳ [Autofixer] Fix cooldown: ${FIX_COOLDOWN / 60000} minutes per process`);

  await ensureHistoryDir();
  if (shuttingDown) return;
  await sweepInterruptedRepairs().catch((err) => {
    console.error(`❌ [Autofixer] Worktree sweep failed: ${err.message}`);
  });
  if (shuttingDown) return;
  await sweepOrphanedSessions().catch(() => {
    console.error('❌ [Autofixer] Could not sweep orphaned session directories');
  });

  if (shuttingDown) return;
  // Run immediately, then wait a full interval after each pass completes.
  await runCheckCycle();
}

// Graceful shutdown
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownController.abort();
  if (checkTimer) {
    clearTimeout(checkTimer);
    checkTimer = null;
  }

  const forceExit = () => {
    console.error('❌ [Autofixer] Shutdown timed out, forcing exit');
    process.exit(1);
  };
  const patchInProgress = stagedFixes.hasActivePatch();
  const timeout = patchInProgress ? PATCH_SHUTDOWN_TIMEOUT_MS : SHUTDOWN_TIMEOUT_MS;
  const deadline = performance.now() + timeout;
  let timer = setTimeout(forceExit, timeout).unref();

  console.log('🛑 [Autofixer] Shutting down...');
  // Keep the daemon alive through the grace period even if history is flushed.
  // The group registry drops children that close before the escalation.
  const detachedGroupsStopped = signalDetachedGroups('SIGTERM') > 0
    ? new Promise(resolve => setTimeout(() => {
      signalDetachedGroups('SIGKILL');
      resolve();
    }, GROUP_KILL_GRACE_MS))
    : undefined;

  const drain = async () => {
    await stagedFixes.stopMutations();
    if (patchInProgress) {
      clearTimeout(timer);
      const remaining = Math.min(SHUTDOWN_TIMEOUT_MS, deadline - performance.now());
      timer = setTimeout(forceExit, remaining).unref();
    }
    // Worktree removal is left to the next startup's sweep.
    if (activeRepair) {
      const { outputBuffer, verifyPromise, ...repair } = activeRepair;
      await recordInterrupted({ ...repair, output: outputBuffer.join('') }).catch((err) => {
        console.error(`❌ [Autofixer] Could not record interrupted session: ${err.message}`);
      });
      // The verifier settles only after its containment cleanup finishes.
      await verifyPromise?.catch(() => {});
    }
    await historyTail;
  };
  const results = await Promise.allSettled([drain(), Promise.resolve().then(() => stopUi?.()), detachedGroupsStopped]);
  clearTimeout(timer);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) console.error(`❌ [Autofixer] Shutdown drain failed: ${failure.reason.message}`);
  process.exit(failure ? 1 : 0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Start
main().catch(error => {
  console.error('💥 [Autofixer] Fatal error:', error?.message || String(error), error?.stack);
  process.exit(1);
});
