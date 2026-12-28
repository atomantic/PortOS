/** Cheap host-load admission for automatic clocked claims, not general agent work. */
import os from 'node:os';
import { OVERLOAD_PER_CORE } from '../hostPerformance.js';
import { isTruthyMeta } from '../metadataFlags.js';
import { normalizeResourceGuard } from './resourceGuardConfig.js';
import { isScheduledClaimBatchTask } from './scheduledClaimBatches.js';

// A recent load twice the available cores is still materially congested.
// Require sustained overload too: a short build burst alone is ordinary work.
const CURRENT_OVERLOAD_PER_CORE = 2;

export function scheduledClaimCpuHoldReason(config, {
  platform = process.platform, loadavg = () => os.loadavg(), cores = () => os.availableParallelism(),
} = {}) {
  const guard = normalizeResourceGuard(config?.resourceGuard);
  if (!guard.enabled || !guard.performanceAlerts || platform === 'win32') return null;
  const parallelism = cores();
  const [one, , fifteen] = loadavg();
  if (!Number.isFinite(parallelism) || parallelism <= 0 || !Number.isFinite(one) || !Number.isFinite(fifteen)) return null;
  const perCore = load => Math.round((load / parallelism) * 100) / 100;
  const current = perCore(one);
  const sustained = perCore(fifteen);
  if (sustained < OVERLOAD_PER_CORE || current < CURRENT_OVERLOAD_PER_CORE) return null;
  return `CPU remains overloaded (1-minute load ${current}/core; 15-minute load ${sustained}/core); waiting for current load to recover before starting another scheduled claim`;
}

/** Clocked claim batches and ordinary scheduled claim queue rows. A manual
 * Run/claim and a perpetual-only drain are not clocked claim admission. */
export function isScheduledClaimTask(task) {
  if (isScheduledClaimBatchTask(task)) return true;
  const meta = task?.metadata;
  if (meta?.analysisType !== 'claim-issue' || typeof meta.app !== 'string' || !meta.app) return false;
  const prefix = `sys-${meta.app.slice(0, 8)}-claim-issue-`;
  if (typeof task.id !== 'string' || !task.id.startsWith(prefix)
    || !/^[0-9a-z]+(?:-dup\d+)?$/.test(task.id.slice(prefix.length))) return false;
  // Clocked ordinary rows created before this marker existed still use the
  // scheduler's ID; only perpetual-only rows are indistinguishable from a
  // historical cron+perpetual task, so leave those old rows alone.
  return Number.isFinite(Date.parse(meta.scheduledClaimCronAt)) || !isTruthyMeta(meta.perpetual);
}
