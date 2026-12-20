/**
 * Loops Service
 *
 * Manages recurring AI CLI loops — the web equivalent of Claude Code's `/loop`.
 * Each loop spawns a headless AI run on a configurable interval via the in-tree aiToolkit,
 * so any configured provider (Claude, Antigravity, Codex, etc.) can power loops.
 * Output streams in real-time via EventEmitter → Socket.IO.
 */

import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { removeLegacyLoopOutput } from '../lib/loops/legacyOutput.js';

import { loopEvents } from './socket/loopEvents.js';
import { join } from 'path';
import { PATHS, atomicWrite, readJSONFile } from '../lib/fileUtils.js';
import { randomUUID } from 'crypto';
import { ServerError } from '../lib/errorHandler.js';
import { MAX_INTERVAL_MS, MIN_INTERVAL_MS, isValidLoopInterval, parseInterval } from '../lib/loopInterval.js';
import { stopRun } from './runner.js';
import { resolveProviderAndModel, runPromptThroughProvider } from './promptRunner.js';
import { listSelectableProviders, getActiveProvider } from './provider/providers.js';
import { schedule, cancel, triggerNow } from './eventScheduler.js';

export { loopEvents };

const LOOPS_FILE = join(PATHS.data, 'loops.json');
const MAX_HISTORY_ENTRIES = 50;
const DEFAULT_TIMEOUT_MS = 300_000;

const activeLoops = new Map();

const INTERVAL_RANGE_MESSAGE = `Interval must be between ${MIN_INTERVAL_MS / 1000} seconds and ${Math.floor(MAX_INTERVAL_MS / 86_400_000)} days`;

// Loops run on the shared event scheduler so shutdown's quiesce stops them, long
// intervals chain past Node's timer limit, and overdue loops catch up once, staggered.
const eventIdFor = (loopId) => `loop:${loopId}`;

function formatInterval(ms) {
  if (ms >= 86_400_000) return `${ms / 86_400_000}d`;
  if (ms >= 3_600_000) return `${ms / 3_600_000}h`;
  if (ms >= 60_000) return `${ms / 60_000}m`;
  return `${ms / 1000}s`;
}

// Serializes load-modify-save cycles to prevent concurrent updates from
// racing each other. Every public mutator that does a read-modify-write must
// go through this tail so writes are always ordered.
const withLoopsTail = createFileWriteQueue();

// Every durable write holds the backup publication lease inside the file tail, so a
// backup cut never observes a half-published store.
const withLoopsWrite = (work) => withLoopsTail(() => withBackupAssetPublication(work));

// A missing file is a genuine empty store; an unreadable or corrupt one throws so no
// mutator can save over the user's loops.
const loadLoops = () => readJSONFile(LOOPS_FILE, [], { strict: true });

async function saveLoops(loops) {
  await atomicWrite(LOOPS_FILE, loops);
}

async function executeIteration(loopId) {
  const id = loopId;
  const active = activeLoops.get(id);
  if (!active || active.running) return;

  // Claim the slot before the disk read below so a slow read cannot admit a
  // second overlapping iteration through the same guard.
  active.running = true;

  try {
    // Re-read the record on every tick so an edit through updateLoop (prompt,
    // provider, cwd, timeout, name) takes effect on the NEXT iteration instead of
    // at the next restart. Previously the interval closed over the record object
    // it was armed with, so edits persisted to disk but never reached the run.
    const loops = await loadLoops();
    const loop = loops.find(l => l.id === id);
    if (!loop || activeLoops.get(id) !== active) {
      active.running = false;
      return;
    }

    active.iterationCount++;
    const iterationNum = active.iterationCount;

    loopEvents.emit('iteration:start', { id, iteration: iterationNum, timestamp: Date.now() });

    // A missing or disabled chosen provider refuses with a message naming it and where to fix it; any
    // other resolution failure keeps the generic event message (its detail is not for the loop UI).
    let { provider, error } = await resolveProviderAndModel({ providerId: loop.providerId })
      .catch((err) => ({ provider: null, error: err }));
    // Stop/delete/restore during setup must never dispatch a billable run.
    if (activeLoops.get(id) !== active) {
      active.running = false;
      return;
    }
    if (!provider) {
      const msg = ['PROVIDER_DISABLED', 'PROVIDER_NOT_FOUND'].includes(error?.code) ? error.message : 'No AI provider available';
      active.running = false;
      loopEvents.emit('iteration:error', { id, iteration: iterationNum, error: msg, timestamp: Date.now() });
      console.error(`❌ Loop ${id}: ${msg}${error && error.message !== msg ? ` (${error.message})` : ''}`);
      return;
    }

    const outputLines = [];

    const onData = (text) => {
      const lines = text.split('\n').filter(l => l.trim());
      for (const line of lines) {
        outputLines.push(line);
        loopEvents.emit('output', { id, iteration: iterationNum, line, timestamp: Date.now() });
      }
    };

    const onComplete = async (metadata) => {
      const result = outputLines.join('\n');
      const iterResult = {
        iteration: iterationNum,
        exitCode: metadata.exitCode,
        success: metadata.success,
        output: result,
        lineCount: outputLines.length,
        duration: metadata.duration,
        provider: provider.name,
        // The model the central handler actually ran (set by the .then below
        // when the run resolved), with provider.defaultModel as the fallback
        // for the failure path where executedModel is still null.
        model: metadata.model || provider.defaultModel,
        timestamp: Date.now()
      };

      try {
        // A stopped or deleted iteration must not overwrite the next activation's history.
        if (activeLoops.get(id) === active) {
          active.lastResult = iterResult;
          active.history = [...active.history, {
            iteration: iterationNum,
            exitCode: iterResult.exitCode,
            success: iterResult.success,
            summary: result.slice(0, 500),
            duration: iterResult.duration,
            provider: iterResult.provider,
            timestamp: iterResult.timestamp
          }].slice(-MAX_HISTORY_ENTRIES);

          active.running = false;
          active.runId = null;
          await updatePersistedLoop(id, {
            lastRun: iterResult.timestamp,
            iterationCount: active.iterationCount,
            lastExitCode: iterResult.exitCode,
            history: active.history,
          });
        }
      } finally {
        // Notify after persistence settles, including failures: live execution
        // has ended either way, and consumers must leave the running state.
        loopEvents.emit('iteration:complete', { id, ...iterResult });
      }

      console.log(`🔄 Loop ${id} iteration ${iterationNum} complete (${provider.name}, exit ${metadata.exitCode}, ${outputLines.length} lines)`);
    };

    // Adapt the central handler's resolve/reject to the legacy onComplete
    // metadata shape. We can't get the runner's full metadata back from
    // runPromptThroughProvider today — it only resolves `{ text, runId,
    // model }`. Reconstruct the bits onComplete inspects (exitCode + success
    // + duration) from the promise resolution; pass through `model` so
    // iterResult records what actually ran (not just the saved default).
    const startedAt = Date.now();
    // Returned so the scheduler tracks the iteration's true lifetime (overlap, drain on shutdown);
    // the chain below settles every outcome itself and never rejects.
    return runPromptThroughProvider({
      provider,
      // The hub owns run creation and proactive-fallback model/effort selection.
      prompt: loop.prompt, source: 'loop', sourceId: id,
      label: `Loop: ${loop.name} #${iterationNum}`,
      onData, timeout: loop.timeout || DEFAULT_TIMEOUT_MS,
      // The hub creates the record; surface its id so cancellation can find it.
      // A stop issued during admission (before this fires) must still end the run.
      onRunCreated: (createdRunId) => {
        if (activeLoops.get(id) !== active) {
          Promise.resolve().then(() => stopRun(createdRunId))
            .catch(err => console.log(`⏹️ Loop run ${createdRunId} not cancelled: ${err.message}`));
          return;
        }
        active.runId = createdRunId;
      },
      // loop.cwd is a user-facing setting on each loop record — without this
      // pass-through, every loop runs against PortOS's own cwd instead of
      // the directory the user picked.
      cwd: loop.cwd || PATHS.root,
    }).then(({ model: executedModel, provider: ranProvider }) => {
      if (ranProvider) provider = ranProvider;
      // Wrap `onComplete` so a throw inside the success branch doesn't fall
      // through to the chained `.catch` below and get misclassified as
      // `iteration:error`. History/persistence side is best-effort anyway.
      return Promise.resolve()
        .then(() => onComplete({ exitCode: 0, success: true, duration: Date.now() - startedAt, model: executedModel }))
        .catch((err) => {
          console.error(`❌ Loop ${id} onComplete (success branch) threw: ${err?.message || err}`);
        });
    }).catch(err => {
      // Pre-migration `executeCliRun` always invoked `onComplete` — even on
      // non-zero exit — so loop history / persistence / `iteration:complete`
      // observers saw failed runs too. The .then/.catch split here would
      // skip onComplete on failure and only emit `iteration:error`, breaking
      // anything that subscribed to completes (history.push, lastExitCode
      // persistence). Fire onComplete with a failure shape before the error
      // event so the history + persistence side stays consistent.
      const failureMetadata = {
        exitCode: 1,
        success: false,
        duration: Date.now() - startedAt,
        error: err.message,
        model: provider.defaultModel,
      };
      onComplete(failureMetadata).catch(() => { /* history write is best-effort */ });
      loopEvents.emit('iteration:error', { id, iteration: iterationNum, error: err.message, timestamp: Date.now() });
      console.error(`❌ Loop ${id} run failed: ${err.message}`);
    });
  } catch (err) {
    // Early rejection before the main run execution (e.g. loadLoops, provider
    // resolution, or createRun) — ensure active.running is reset so the next
    // scheduled tick can proceed without being permanently wedged.
    active.running = false;
    loopEvents.emit('iteration:error', {
      id,
      iteration: active.iterationCount,
      error: err?.message || String(err),
      timestamp: Date.now()
    });
    console.error(`❌ Loop ${id} iteration setup failed: ${err?.message || String(err)}`);
  }
}

/**
 * Fire-and-forget wrapper: iterations run outside the request lifecycle, so an
 * escaping rejection would become an unhandled rejection.
 */
function runIteration(loopId) {
  executeIteration(loopId).catch(err => {
    console.error(`❌ [loops] iteration error for loop ${loopId}: ${err?.stack || err?.message || String(err)}`);
  });
}

async function updatePersistedLoop(id, updates) {
  await withLoopsWrite(async () => {
    const loops = await loadLoops();
    const idx = loops.findIndex(l => l.id === id);
    if (idx >= 0) {
      Object.assign(loops[idx], updates);
      await saveLoops(loops);
    }
  });
}

export async function createLoop({ prompt, interval, name, cwd, providerId, timeout, runImmediately = true }) {
  const intervalMs = typeof interval === 'number' ? interval : parseInterval(interval);
  if (!isValidLoopInterval(intervalMs)) {
    throw new ServerError(INTERVAL_RANGE_MESSAGE, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const trimmedPrompt = prompt?.trim();
  if (!trimmedPrompt) {
    throw new ServerError('Prompt is required', { status: 400, code: 'VALIDATION_ERROR' });
  }

  const id = randomUUID().slice(0, 8);
  const loop = {
    id,
    name: name || trimmedPrompt.slice(0, 60),
    prompt,
    intervalMs,
    cwd: cwd || null,
    providerId: providerId || null,
    timeout: timeout || null,
    status: 'running',
    createdAt: Date.now(),
    lastRun: null,
    iterationCount: 0,
    lastExitCode: null
  };

  await withLoopsWrite(async () => {
    const loops = await loadLoops();
    loops.push(loop);
    await saveLoops(loops);
  });

  armLoop(loop);

  loopEvents.emit('created', { loop });
  console.log(`🔄 Loop ${id} created: "${loop.name}" every ${formatInterval(intervalMs)}`);
  if (runImmediately) runNow(id);

  return loop;
}

// (Re)registers the loop's interval on the scheduler, replacing any prior registration.
// A loop with no lastRunAt waits one full interval; a persisted lastRun resumes the cadence,
// with an overdue loop catching up once after the scheduler's boot grace, staggered.
function armLoop(loop, lastRunAt = null) {
  const active = activeLoops.get(loop.id) || {
    runId: null,
    running: false,
    iterationCount: loop.iterationCount || 0,
    lastResult: null,
    history: loop.history ?? []
  };
  active.iterationCount = loop.iterationCount || active.iterationCount;
  activeLoops.set(loop.id, active);
  schedule({
    id: eventIdFor(loop.id),
    type: 'interval',
    intervalMs: loop.intervalMs,
    lastRunAt,
    handler: () => executeIteration(loop.id),
    metadata: { source: 'loops', description: `Loop: ${loop.name}` }
  });
}

// Start an iteration now through the scheduler, which refuses once shutdown has quiesced it.
function runNow(loopId) {
  triggerNow(eventIdFor(loopId)).catch(err => {
    console.error(`❌ [loops] immediate run failed for loop ${loopId}: ${err?.message || String(err)}`);
  });
}

// Stop the provider run behind an in-flight iteration so Stop/Delete actually halt the AI work.
function cancelActiveIteration(active) {
  if (!active?.running || !active.runId) return;
  const { runId } = active;
  Promise.resolve()
    .then(() => stopRun(runId))
    .catch(err => console.log(`⏹️ Loop run ${runId} not cancelled: ${err.message}`));
}

export async function stopLoop(id) {
  const active = activeLoops.get(id);
  if (!active) throw new ServerError(`Loop ${id} is not running`, { status: 409, code: 'INVALID_STATE' });

  // Persist first: a failed save leaves the loop active and stoppable instead of
  // wedged as 'running' on disk with no in-memory owner.
  await withLoopsWrite(async () => {
    const loops = await loadLoops();
    const idx = loops.findIndex(l => l.id === id);
    if (idx >= 0) {
      loops[idx].status = 'stopped';
      loops[idx].stoppedAt = Date.now();
      await saveLoops(loops);
    }
  });

  cancel(eventIdFor(id));
  cancelActiveIteration(active);
  if (activeLoops.get(id) === active) activeLoops.delete(id);

  loopEvents.emit('stopped', { id });
  console.log(`⏹️ Loop ${id} stopped`);
}

export async function resumeLoop(id) {
  if (activeLoops.has(id)) throw new ServerError(`Loop ${id} is already running`, { status: 409, code: 'INVALID_STATE' });

  const loopRecord = await withLoopsWrite(async () => {
    if (activeLoops.has(id)) throw new ServerError(`Loop ${id} is already running`, { status: 409, code: 'INVALID_STATE' });
    const loops = await loadLoops();
    const loop = loops.find(l => l.id === id);
    if (!loop) throw new ServerError(`Loop ${id} not found`, { status: 404, code: 'NOT_FOUND' });
    loop.status = 'running';
    loop.stoppedAt = null;
    await saveLoops(loops);
    armLoop(loop);
    return loop;
  });

  loopEvents.emit('resumed', { id });
  console.log(`▶️ Loop ${id} resumed`);
  runNow(id);
  return loopRecord;
}

export async function deleteLoop(id) {
  await withLoopsWrite(async () => {
    const loops = await loadLoops();
    const filtered = loops.filter(l => l.id !== id);
    await removeLegacyLoopOutput(PATHS.data, { loopId: id });
    await saveLoops(filtered);

    const active = activeLoops.get(id);
    if (active) {
      cancel(eventIdFor(id));
      cancelActiveIteration(active);
      activeLoops.delete(id);
    }
  });

  loopEvents.emit('deleted', { id });
  console.log(`🗑️ Loop ${id} deleted`);
}

function presentLoop(loop) {
  const active = activeLoops.get(loop.id);
  return {
    ...loop,
    isRunning: !!active,
    isExecuting: active?.running || false,
    currentIteration: active?.iterationCount || loop.iterationCount || 0,
    lastResult: active?.lastResult || null,
    history: active?.history ?? loop.history ?? []
  };
}

export async function getLoops() {
  const loops = await loadLoops();
  return loops.map(presentLoop);
}

export async function getLoop(id) {
  const loops = await getLoops();
  return loops.find(l => l.id === id) || null;
}

export async function triggerLoop(id) {
  const loops = await loadLoops();
  const loop = loops.find(l => l.id === id);
  if (!loop) throw new ServerError(`Loop ${id} not found`, { status: 404, code: 'NOT_FOUND' });
  const active = activeLoops.get(id);
  if (!active) throw new ServerError(`Loop ${id} is not running`, { status: 409, code: 'INVALID_STATE' });
  if (active.running) throw new ServerError('An iteration is already running', { status: 409, code: 'INVALID_STATE' });

  runIteration(id);
  return { triggered: true };
}

export async function updateLoop(id, updates) {
  const updatedRecord = await withLoopsWrite(async () => {
    const loops = await loadLoops();
    const loop = loops.find(l => l.id === id);
    if (!loop) throw new ServerError(`Loop ${id} not found`, { status: 404, code: 'NOT_FOUND' });

    const { name, prompt, interval, cwd, providerId, timeout } = updates;
    const previousIntervalMs = loop.intervalMs;
    if (interval !== undefined) {
      const ms = typeof interval === 'number' ? interval : parseInterval(interval);
      if (!isValidLoopInterval(ms)) throw new ServerError(INTERVAL_RANGE_MESSAGE, { status: 400, code: 'VALIDATION_ERROR' });
      loop.intervalMs = ms;
    }
    if (prompt !== undefined) loop.prompt = prompt;
    if (name !== undefined) loop.name = name || loop.prompt.trim().slice(0, 60);
    if (cwd !== undefined) loop.cwd = cwd;
    if (providerId !== undefined) loop.providerId = providerId;
    if (timeout !== undefined) loop.timeout = timeout;

    await saveLoops(loops);
    const active = activeLoops.get(id);
    if (active && loop.intervalMs !== previousIntervalMs) {
      armLoop(loop);
    }
    return loop;
  });

  loopEvents.emit('updated', { loop: updatedRecord });
  return presentLoop(updatedRecord);
}

export async function getAvailableProviders() {
  const providers = await listSelectableProviders();
  const active = await getActiveProvider().catch(() => null);
  return {
    providers: providers
      .filter(p => p?.enabled !== false || active?.id === p.id)
      .map(p => ({
        id: p.id,
        name: p.name,
        type: p.type,
        command: p.command,
        defaultModel: p.defaultModel,
        enabled: p.enabled !== false,
        models: Array.isArray(p.models) ? p.models : [],
        harnessId: p.harnessId,
        method: p.method,
        serviceId: p.serviceId,
        gatewayBacked: p.gatewayBacked,
        ollamaBacked: p.ollamaBacked,
        effortLevels: p.effortLevels,
        effortLevelsByModel: p.effortLevelsByModel,
        hardwareCompatibility: p.hardwareCompatibility,
        modelHardwareCompatibility: p.modelHardwareCompatibility,
        unavailableReason: p.unavailableReason,
        isActive: active?.id === p.id
      })),
    activeProviderId: active?.id || null
  };
}

export async function restoreLoops() {
  const loops = await loadLoops();
  let restored = 0;
  for (const loop of loops) {
    if (loop.status !== 'running') continue;
    // The persisted lastRun keeps a restart from pushing the next iteration out by a full interval.
    armLoop(loop, loop.lastRun);
    restored++;
  }
  if (restored > 0) {
    console.log(`🔄 Restored ${restored} active loop(s)`);
  }
}

/**
 * Live-restore fence for data/loops.json: holds the file tail, disarms every timer
 * and in-flight iteration before the transfer, and re-arms from the restored file
 * once it settles. The reload callback lets the restore re-arm inside its fence;
 * a restore that never reaches it (refused or failed early) still re-arms here.
 */
export function withLiveRestore(restore) {
  return withLoopsTail(async () => {
    for (const [id, active] of activeLoops) {
      cancel(eventIdFor(id));
      cancelActiveIteration(active);
    }
    activeLoops.clear();
    let rearmed = false;
    const reload = async () => {
      rearmed = true;
      await restoreLoops();
    };
    try {
      return await restore(reload);
    } finally {
      if (!rearmed) {
        await restoreLoops().catch(err => console.error(`❌ [loops] re-arm after restore failed: ${err.message}`));
      }
    }
  });
}
