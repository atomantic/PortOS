import { spawnBudgetCount as spawnCount } from '../cos/cosSpawnBudget.js';

/** Crash-safe task handoff inside the original completion receipt. No branch discovery. */
const DISPATCH_KEYS = ['claimedBy', 'claimedAt', 'lastSpawnedAt', 'totalSpawnCount'];
const VERSION_KEYS = [...DISPATCH_KEYS, 'updatedAt', 'deliveryRecovery', 'deliveryRecoveryAgentId'];
const entries = (metadata, keys) => keys.map(key => [key, metadata?.[key] ?? null]);
// Dispatch sees the count as a number, while a legacy row or receipt holds its
// text, so counts compare by value (`spawnCount`) and never by identity.
const matches = (metadata, expected) => expected.every(([key, value]) => key === 'totalSpawnCount'
  ? spawnCount(value) !== null && spawnCount(metadata?.[key]) === spawnCount(value)
  : (metadata?.[key] ?? null) === value);

const AUDIT_DISPOSITION_BLOCK = 'audit-disposition-incomplete';

/** One row per claim field. A duplicate or a missing field is not a run identity. */
function dispatchClaimRows(expected) {
  if (!Array.isArray(expected)) return null;
  const rows = {};
  for (const key of DISPATCH_KEYS) {
    const found = expected.filter(row => Array.isArray(row) && row.length === 2 && row[0] === key);
    if (found.length !== 1) return null;
    rows[key] = found[0][1];
  }
  return rows;
}

/**
 * Bind the live claim scalar when it is the same value the finalizer recorded.
 * Spawn count survives the markdown number/text round-trip; the task store's
 * expectedMetadata check does not, so a matching count binds the live scalar.
 * A drifted field binds the receipt, and the guarded write then refuses.
 */
function bindDispatchClaim(expected, metadata) {
  const rows = dispatchClaimRows(expected);
  if (!rows) return null;
  const bound = {};
  for (const key of DISPATCH_KEYS) {
    const value = rows[key];
    const live = metadata?.[key];
    if (key === 'totalSpawnCount') {
      const count = spawnCount(value);
      bound[key] = count !== null && spawnCount(live) === count ? live : value;
    } else {
      bound[key] = (live ?? null) === value ? live : value;
    }
  }
  return bound;
}

/**
 * Fence for completing a task blocked on an unverified audit register once a
 * completion replay verifies it. The finalizer snapshotted the dispatch claim
 * before that block, and `updatedAt` moves on the block write, so only the
 * claim fields identify the run. A task that has since been unblocked, edited,
 * deleted or re-claimed does not match.
 */
export function verifiedAuditTaskFence(agent, task) {
  const intent = agent?.metadata?.completionCleanup?.taskHandoff;
  if (intent?.version !== 1 || intent.taskId !== agent?.taskId || intent.startedAt !== agent?.startedAt) return null;
  if (task && (task.id !== intent.taskId || (task.taskType || 'user') !== (intent.taskType || 'user'))) return null;
  const claim = bindDispatchClaim(intent.expected, task?.metadata);
  if (!claim) return null;
  return {
    taskId: intent.taskId,
    taskType: intent.taskType || 'user',
    expectedStatus: 'blocked',
    expectedMetadata: { blockedCategory: AUDIT_DISPOSITION_BLOCK, ...claim },
  };
}

/** Match the server's dispatch binding, including metadata scalar round-trips. */
export function matchesCompletionTaskDispatch(agent, task) {
  const binding = agent?.metadata?.completionTaskDispatch;
  return !!binding && binding.taskId === task?.id && binding.taskId === agent.taskId
    && binding.taskType === (task.taskType || 'user') && Array.isArray(binding.expected)
    && binding.expected.length === DISPATCH_KEYS.length
    && DISPATCH_KEYS.every(key => binding.expected.filter(row => Array.isArray(row) && row.length === 2 && row[0] === key).length === 1)
    && matches(task.metadata, binding.expected);
}

/**
 * Is `agent` the run that last dispatched `task`? Every dispatch stamps a new
 * `lastSpawnedAt` and raises the store-monotonic count, and only an explicit
 * budget reset lowers it, so a receipt that still agrees with the task on both is
 * its latest dispatch. The claim fields are taken from the receipt rather than
 * the task: they describe the lease, which leaving `in_progress` releases, so
 * the bare binding above can never match a stopped task.
 */
export function matchesLatestTaskDispatch(agent, task) {
  const claim = dispatchClaimRows(agent?.metadata?.completionTaskDispatch?.expected);
  return !!claim && !!task && matchesCompletionTaskDispatch(agent, { ...task,
    metadata: { ...task.metadata, claimedBy: claim.claimedBy, claimedAt: claim.claimedAt } });
}

/**
 * Store fence for a run's own completion write: the task must still be
 * `in_progress` under this run's spawn stamp, with no other live owner, so a
 * completion that outlived its dispatch cannot overwrite the run that replaced
 * it. Null for a run with no receipt (an unpersisted scheduled job).
 */
export function completionDispatchFence(agent) {
  const claim = dispatchClaimRows(agent?.metadata?.completionTaskDispatch?.expected);
  if (!claim?.lastSpawnedAt || !agent.id) return null;
  return { expectedStatus: 'in_progress', expectedMetadata: { lastSpawnedAt: claim.lastSpawnedAt },
    recoveryOwner: { id: agent.id, startedAt: agent.startedAt } };
}

/** Called by the trusted dispatcher after its task write, before provider launch. */
export async function bindCompletionTaskDispatch(agentId, task, previousTask = null) {
  if (task?.status !== 'in_progress' || !task.metadata?.lastSpawnedAt || !task.metadata?.claimedBy
    || spawnCount(task.metadata.totalSpawnCount) === null) return false;
  const { updateAgent } = await import('../cos/cosAgentLifecycle.js');
  const runtime = previousTask?.metadata?.runtimeVerification;
  // Only the first dispatch directly released by the runtime sweep can carry
  // this evidence. A later generic retry retains metadata but has a new count.
  const runtimeContinuation = previousTask?.id === task.id && previousTask.status === 'pending'
    && runtime?.version === 1 && runtime.status === 'resumed' && runtime.taskId === task.id
    && previousTask.metadata.runtimeVerificationId === `${task.id}:${runtime.agentId}`
    && previousTask.metadata.resumedFromAgentId === runtime.agentId
    && previousTask.metadata.lastSpawnedAt === runtime.lastSpawnedAt
    && spawnCount(runtime.totalSpawnCount) !== null
    && spawnCount(previousTask.metadata.totalSpawnCount) === spawnCount(runtime.totalSpawnCount)
    && spawnCount(task.metadata.totalSpawnCount) === spawnCount(runtime.totalSpawnCount) + 1;
  return !!await updateAgent(agentId, { metadata: { completionTaskDispatch: {
    taskId: task.id, taskType: task.taskType || 'user', expected: entries(task.metadata, DISPATCH_KEYS),
    ...(task.metadata.repoRepairContract ? { repoRepairContract: structuredClone(task.metadata.repoRepairContract) } : {}),
    ...(task.metadata.gitConflictTarget ? { gitConflictTarget: structuredClone(task.metadata.gitConflictTarget) } : {}),
    ...(runtimeContinuation ? { runtimeContinuation: structuredClone({
      prerequisite: runtime, description: task.description, priority: task.priority,
    }) } : {}),
  } } });
}

/** Persist BEFORE terminal agent publication; the two stores are not atomic. */
export async function prepareCompletionTaskHandoff(agent, metadataPatch = {}) {
  const binding = agent?.metadata?.completionTaskDispatch;
  if (!binding || binding.taskId !== agent.taskId || agent.status !== 'running') return false;
  const { getTaskById } = await import('../cos/cosTaskStore.js');
  const task = await getTaskById(agent.taskId);
  if (task?.status !== 'in_progress' || (task.taskType || 'user') !== binding.taskType || !matches(task.metadata, binding.expected)) return false;
  const { updateAgent } = await import('../cos/cosAgentLifecycle.js');
  const saved = await updateAgent(agent.id, { metadata: { completionCleanup: { ...agent.metadata.completionCleanup, taskHandoff: {
    version: 1, taskId: task.id, taskType: task.taskType || 'user', startedAt: agent.startedAt,
    expected: entries(task.metadata, VERSION_KEYS),
    metadataPatch: Object.entries(metadataPatch).filter(([key]) => !VERSION_KEYS.includes(key))
      .map(([key, value]) => value === undefined ? { key, remove: true } : { key, value }),
  } } } });
  return saved?.status === 'running';
}

/** Replay only the missing task write, never finalization/hooks or another owner's work. */
export async function recoverCompletionTaskHandoff(agent) {
  const { getTaskById, updateTask } = await import('../cos/cosTaskStore.js');
  const current = await getTaskById(agent.taskId);
  if (current?.status === 'in_progress' && current.metadata?.deliveryRecovery === 'cleanup'
    && current.metadata.deliveryRecoveryAgentId === agent.id) return current;
  const intent = agent.metadata?.completionCleanup?.taskHandoff;
  if (!agent.result?.cleanupPending || intent?.version !== 1 || intent.taskId !== agent.taskId
    || intent.startedAt !== agent.startedAt || current?.status !== 'in_progress'
    || !matches(current.metadata, intent.expected)) return null;
  const { readAgentsStateForSafetyCheck } = await import('../cos/cosState.js');
  const owners = await readAgentsStateForSafetyCheck();
  if (!owners.trusted || Object.values(owners.agents).some(owner => owner.id !== agent.id
    && owner.taskId === agent.taskId && owner.status === 'running')) return null;
  const { activeAgents, runnerAgents } = await import('./agentState.js');
  for (const map of [activeAgents, runnerAgents]) {
    if ([...map].some(([id, owner]) => id !== agent.id && (owner.taskId || owner.task?.id) === agent.taskId)) return null;
  }
  const saved = await updateTask(current.id, { status: 'in_progress', metadata: {
    ...Object.fromEntries((intent.metadataPatch || []).map(({ key, value, remove }) => [key, remove ? undefined : value])),
    deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: agent.id, taskOutcome: agent.result.taskOutcome,
  } }, intent.taskType, { expectedStatus: 'in_progress',
    expectedMetadata: Object.fromEntries(intent.expected.map(([key]) => [key, current.metadata?.[key]])) });
  return saved?.error || saved?.statusChanged ? null : saved;
}
