import { isPidConfirmedDead } from '../lib/processLiveness.js';
import { lstat, opendir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getRunOwner } from '../lib/aiToolkit/internal/runOwnership.js';
import { withRuntimeFileTurn } from '../lib/runtimeFilePublication.js';
import { finalizeRunRecord, getRunsPath, isRunActive, removeOpenCodeRunHome } from './runner.js';

const validProcess = (value) => value && Number.isSafeInteger(value.pid) && value.pid > 0
  && typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt));

async function sweepOpenCodeHome(runDir, runId, run, owner, isDead) {
  const home = await lstat(join(runDir, 'opencode')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!home) return;

  await withRuntimeFileTurn(join(runDir, 'output.txt'), async () => {
    if (await isRunActive(runId)) return;
    if (run && run.endTime == null && run.success == null) {
      // Stop drops the registry entry before close. A child from a previous
      // server can also outlive its owner and still be using this home.
      const previous = run.executionOwner;
      const child = run.executionChild;
      if (previous?.id === owner.id || (validProcess(previous) && !isDead(previous.pid))
        || (validProcess(child) && !isDead(child.pid)) || child?.pending === true) return;
    }
    await removeOpenCodeRunHome(runDir);
  });
}

// One streaming pass over existing records. No retries, age inference, provider
// calls or process termination; uncertainty leaves the original record intact.
export async function recoverInterruptedRuns({ owner = getRunOwner(), isDead = isPidConfirmedDead, now = Date.now } = {}) {
  const runsPath = getRunsPath();
  const directory = await opendir(runsPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  let recovered = 0;
  if (!directory) return { recovered };
  for await (const entry of directory) {
    if (!entry.isDirectory()) continue;
    try {
      const runDir = join(runsPath, entry.name);
      const raw = await readFile(join(runDir, 'metadata.json'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      const run = raw === null ? null : JSON.parse(raw);
      await sweepOpenCodeHome(runDir, entry.name, run, owner, isDead).catch(error => {
        console.error(`❌ OpenCode home sweep failed: ${error.code || error.name}`);
      });
      // A directory without metadata has no run record to finalize.
      if (!run || run.id !== entry.name || run.agentId || run.endTime != null || run.success != null) continue;
      const previous = run.executionOwner;
      if (!validProcess(previous) || typeof previous.id !== 'string' || !previous.id
        || previous.id === owner.id || previous.pid === owner.pid || !isDead(previous.pid)) continue;
      const child = run.executionChild;
      if (run.executionKind === 'api') {
        if (child !== null) continue;
      } else if (run.executionKind === 'cli' || run.executionKind === 'tui') {
        if (!validProcess(child) || !isDead(child.pid)) continue;
      } else continue;
      const startTime = Date.parse(run.startTime);
      const observedAt = now();
      if (!Number.isFinite(startTime) || observedAt < startTime) continue;
      const output = await readFile(join(runDir, 'output.txt'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      // The run list stays live during recovery, so the record may be deleted
      // after this read; onlyIfRecorded leaves a deleted run deleted.
      const finalized = await finalizeRunRecord({
        runId: run.id, output, exitCode: null, success: false, startTime, onlyIfRecorded: true,
        error: 'Run interrupted by server exit; end observed during startup recovery',
        reportFailure: false,
        extras: {
          canceled: true, completionReason: 'host-interrupted',
          endTime: new Date(observedAt).toISOString(), duration: observedAt - startTime,
          endTimeSource: 'recovery-observation',
        },
      });
      if (finalized) recovered += 1;
    } catch (error) {
      console.error(`❌ Interrupted run recovery could not inspect or finalize a record: ${error.message}`);
    }
  }
  if (recovered) console.log(`🛟 Closed ${recovered} interrupted in-process runs at their observed end`);
  return { recovered };
}
