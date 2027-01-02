/** Read CoS task lists, bounded queue views, and individual tasks from either source. */
import { completionStamp } from '../../lib/cos/cosTaskRows.js';
import { firstLine } from '../../lib/textUtils.js';
import { groupTasksByStatus, getAutoApprovedTasks, getAwaitingApprovalTasks } from '../../lib/taskParser.js';
import { countCompletedTasks, getStoredTask, pageCompletedTasks } from './cosTaskRepository.js';
import { TASK_SOURCES, findTaskInFile, readTaskFile, readTaskSnapshot } from './cosTaskWorkingSet.js';

export async function getUserTasks() {
  return sourceShape('user', await readTaskFile('user'));
}

export async function getCosTasks() {
  return sourceShape('internal', await readTaskFile('internal'));
}

/**
 * Get all tasks (user + internal)
 */
export async function getAllTasks() {
  const [userTasks, cosTasks] = await Promise.all([getUserTasks(), getCosTasks()]);
  return { user: userTasks, cos: cosTasks };
}

// ── Bounded task views (#9677) ──────────────────────────────────────────────
//
// `GET /api/cos/tasks` returns the open queue plus at most one page of completed
// history, yet `getAllTasks()` structured-clones the whole working set (recent
// completed prompt bodies included) from BOTH queues first. These readers select
// from the private snapshot, or page completed history straight from the table,
// and clone only what the response carries. Nothing returned here aliases the cache.
const COMPLETED_FIRST_PAGE = 25;
const ACTIVE_TASK_STATUSES = new Set(['pending', 'in_progress', 'blocked']);
const isCompleted = (task) => task.status === 'completed';

// Per-snapshot derivations, dropped with the snapshot on any version change.
function snapshotPartitions(snapshot) {
  if (!snapshot.partitions) {
    const open = [];
    const completed = [];
    for (const task of snapshot.tasks) (isCompleted(task) ? completed : open).push(task);
    snapshot.partitions = { open, completed };
  }
  return snapshot.partitions;
}

// Shape of getUserTasks()/getCosTasks() over an already-selected task subset.
// Callers pass CLONED tasks; grouped/derived lists share those clones.
function sourceShape(type, tasks) {
  const shape = { tasks, grouped: groupTasksByStatus(tasks), type };
  if (type === 'internal') {
    shape.autoApproved = getAutoApprovedTasks(tasks);
    shape.awaitingApproval = getAwaitingApprovalTasks(tasks);
  }
  return shape;
}

/**
 * One page of completed history from ONE queue, newest id first, straight from
 * the table. `nextCursor` is the last id of a full page when more remain.
 */
async function pageCompleted(type, { cursor = null, limit }) {
  const rows = await pageCompletedTasks(type, { before: cursor, limit: limit + 1 });
  const items = rows.slice(0, limit);
  return { items, total: await countCompletedTasks(type), nextCursor: rows.length > limit ? items[limit - 1].id : null };
}

/**
 * Open queue (every non-completed task, plus the `selected` historical task)
 * for both queues. `completedCount` carries the completed total.
 */
async function readQueueView(selected) {
  const read = async (type) => {
    const snapshot = await readTaskSnapshot(type);
    const { open } = snapshotPartitions(snapshot);
    const refs = selected === undefined ? open : snapshot.tasks.filter((task) => !isCompleted(task) || task.id === selected);
    const tasks = structuredClone(refs);
    // A selected historical task older than the working set is fetched by id.
    if (selected !== undefined && !refs.some((task) => task.id === selected)) {
      const stored = await getStoredTask(selected, type);
      if (stored) tasks.push(stored.task);
    }
    return { ...sourceShape(type, tasks), completedCount: await countCompletedTasks(type) };
  };
  const [user, cos] = await Promise.all([read('user'), read('internal')]);
  return { user, cos };
}

/** Open queue plus the first completed page; the rest of the history stays in the table. */
async function readBareView() {
  const read = async (type) => {
    const { open } = snapshotPartitions(await readTaskSnapshot(type));
    const page = await pageCompleted(type, { limit: COMPLETED_FIRST_PAGE });
    const shape = sourceShape(type, [...structuredClone(open), ...page.items]);
    // Completed rows leave `grouped`; only the page inside `tasks` carries them.
    return { ...shape, grouped: { ...shape.grouped, completed: [] }, completedCount: page.total, completedNextCursor: page.nextCursor };
  };
  const [user, cos] = await Promise.all([read('user'), read('internal')]);
  return { user, cos };
}

/** Compact agent view. The working set already retains the newest completed tasks. */
async function readCompactView(type) {
  const { open, completed } = snapshotPartitions(await readTaskSnapshot(type));
  const tasks = open.map(({ id, status, priority, description, section, metadata }) => ({
    id, status, priority, description, section,
    app: metadataText(metadata?.app),
    createdAt: metadataText(metadata?.createdAt),
    updatedAt: metadataText(metadata?.updatedAt),
  }));
  const recentCompleted = completed
    .toSorted((a, b) => completionStamp(b) - completionStamp(a) || b.id.localeCompare(a.id))
    .slice(0, 10)
    .map(({ id, description, metadata }) => ({ id, description, completedAt: metadataText(metadata?.completedAt) }));
  return { type, tasks, completedCount: await countCompletedTasks(type), recentCompleted };
}

const metadataText = (value) => typeof value === 'string' ? value : null;

/** One page of completed history from ONE source, newest id first. */
async function readCompletedView({ source, cursor, limit }) {
  return pageCompleted(source === 'internal' ? 'internal' : 'user', { cursor, limit });
}

/**
 * Legacy limit/offset window over each queue's working set, in queue order. The
 * slice and scalar metadata only; completed history older than the working set
 * pages through the `completed` view.
 */
async function readWindowView({ offset, limit }) {
  const read = async (type) => {
    const { tasks } = await readTaskSnapshot(type);
    return { meta: { type }, tasks: structuredClone(tasks.slice(offset, offset + limit)), total: tasks.length };
  };
  const [user, cos] = await Promise.all([read('user'), read('internal')]);
  return {
    user: { ...user.meta, tasks: user.tasks },
    cos: { ...cos.meta, tasks: cos.tasks },
    totals: { user: user.total, cos: cos.total },
  };
}

/**
 * Read-only, bounded task view for the HTTP layer. `kind`:
 *   - 'queue'     { selected? } open tasks (+ the selected historical one) + completedCount
 *   - 'bare'      open tasks + first completed page (+ completedCount/completedNextCursor)
 *   - 'compact'   { source } one source's compact open queue and recent completions
 *   - 'completed' { source, cursor?, limit } one source's page → { items, total, nextCursor }
 *   - 'window'    { offset, limit } legacy slice of the working set → { user, cos, totals }
 * Sources come back unsettled for the spawn window; `getAllTasks()` stays the raw
 * truth (the working set) for scheduler readers and `view=full`.
 */
export async function getTaskView({ kind, ...options }) {
  if (kind === 'queue') return readQueueView(options.selected);
  if (kind === 'bare') return readBareView();
  if (kind === 'compact') return readCompactView(options.source);
  if (kind === 'completed') return readCompletedView(options);
  if (kind === 'window') return readWindowView(options);
  throw new Error(`Unknown task view: ${kind}`);
}

/**
 * Lightweight live-activity input. Derive once per queue version, so a
 * three-second poll never clones prompts or groups completed history.
 * Keep duplicates and source order.
 * A task that waits for the user's approval is not pending work: nothing starts it.
 */
export async function getPendingTaskIds() {
  const sources = await Promise.all(TASK_SOURCES.map(async (source) => {
    const snapshot = await readTaskSnapshot(source);
    snapshot.pendingIds ??= snapshot.tasks.filter(task => task.status === 'pending' && task.approvalRequired !== true).map(task => task.id);
    return snapshot.pendingIds;
  }));
  // Never expose the cached arrays to callers.
  return sources.flat();
}

// Only aggregate blocked work for status displays; do not clone task bodies.
export async function countBlockedTasks() {
  const sources = await Promise.all(TASK_SOURCES.map(async (source) => {
    const snapshot = await readTaskSnapshot(source);
    snapshot.blockedCount ??= snapshotPartitions(snapshot).open.filter(task => task.status === 'blocked').length;
    return snapshot.blockedCount;
  }));
  return sources.reduce((total, count) => total + count, 0);
}

/**
 * Telemetry reads only diagnostics-bearing records, never full prompts or
 * grouped history. Derive per snapshot and reuse the cache's write invalidation;
 * clone the projection to keep it private.
 */
export async function getTaskDiagnostics() {
  const sources = await Promise.all(TASK_SOURCES.map(async (source) => {
    const snapshot = await readTaskSnapshot(source);
    snapshot.diagnosticTasks ??= snapshot.tasks.filter(task => {
      const diagnostics = task.metadata?.diagnostics;
      return diagnostics && typeof diagnostics === 'object' && !Array.isArray(diagnostics);
    }).map(task => ({
      status: task.status,
      metadata: { diagnostics: task.metadata.diagnostics, updatedAt: task.metadata.updatedAt }
    }));
    return snapshot.diagnosticTasks;
  }));
  return structuredClone(sources.flat());
}

/**
 * Approval-state view of the internal queue for pollers that need the awaiting
 * list or the auto-approved count, not the whole queue. `getCosTasks()` clones
 * every working-set prompt body to answer the same question. Derived once per
 * snapshot; only the first `limit` awaiting tasks are cloned.
 */
export async function getCosApprovalView({ limit = Infinity } = {}) {
  const snapshot = await readTaskSnapshot('internal');
  snapshot.approval ??= {
    awaiting: getAwaitingApprovalTasks(snapshot.tasks),
    autoApprovedCount: getAutoApprovedTasks(snapshot.tasks).length,
  };
  const { awaiting, autoApprovedCount } = snapshot.approval;
  return { awaitingApproval: structuredClone(awaiting.slice(0, limit)), autoApprovedCount };
}

/**
 * Compact recency-ordered summaries of the internal queue for callers that only
 * need small metadata (e.g. Persistent Mind task inventory), never full prompt
 * bodies or status groupings. Derived once per snapshot; returned objects are
 * shallow-copied so callers cannot alias the cache.
 */
export async function getRecentInternalTaskSummaries(limit = Infinity) {
  const snapshot = await readTaskSnapshot('internal');
  snapshot.recentSummaries ??= snapshot.tasks
    // `metadata.updatedAt` is stamped at creation and on every content edit, so
    // it orders the queue by recency. An unstamped legacy task sorts oldest
    // rather than dropping out of the list.
    .toSorted((a, b) => String(b?.metadata?.updatedAt || '').localeCompare(String(a?.metadata?.updatedAt || '')))
    .map((task) => ({
      id: String(task?.id || ''),
      status: String(task?.status || 'unknown'),
      description: firstLine(task?.description),
      appId: typeof task?.metadata?.app === 'string' ? task.metadata.app : null,
      updatedAt: metadataText(task?.metadata?.updatedAt),
    }));
  const count = Number.isFinite(limit) ? Math.max(0, limit) : snapshot.recentSummaries.length;
  return snapshot.recentSummaries.slice(0, count).map((summary) => ({ ...summary }));
}

/**
 * Zero-clone queue counts for `GET /api/cos/quick-summary`. Derived once per
 * snapshot version from open tasks only, avoiding structuredClone over completed
 * history. Returns a shallow copy of `pendingUserTaskIds` so callers cannot
 * mutate the cache.
 */
export async function getQuickSummaryTaskCounts() {
  const [userSnapshot, internalSnapshot] = await Promise.all([
    readTaskSnapshot('user'),
    readTaskSnapshot('internal'),
  ]);
  internalSnapshot.awaitingApprovalCount ??= getAwaitingApprovalTasks(snapshotPartitions(internalSnapshot).open).length;
  // Intentionally includes all pending user tasks (matching `grouped.pending`),
  // unlike `getPendingTaskIds()` which filters out `approvalRequired === true`.
  userSnapshot.pendingUserTaskIds ??= snapshotPartitions(userSnapshot).open
    .filter((task) => task.status === 'pending')
    .map((task) => task.id);
  return {
    awaitingApprovalCount: internalSnapshot.awaitingApprovalCount,
    pendingUserTaskIds: [...userSnapshot.pendingUserTaskIds],
  };
}

/**
 * Zero-clone slim open-queue projections for `GET /api/cos/actionable-insights`.
 * Derived once per snapshot version without structuredClone; returns shallow
 * copies of arrays and items so callers cannot mutate the cache.
 */
export async function getActionableInsightTasks() {
  const [userSnapshot, internalSnapshot] = await Promise.all([
    readTaskSnapshot('user'),
    readTaskSnapshot('internal'),
  ]);
  if (!userSnapshot.actionableInsightTasks) {
    const { open } = snapshotPartitions(userSnapshot);
    const blockedUser = [];
    const pendingUser = [];
    for (const task of open) {
      if (task.status === 'blocked') {
        blockedUser.push({ id: task.id, description: task.description, blocker: task.metadata?.blocker || null });
      } else if (task.status === 'pending') {
        pendingUser.push({ id: task.id, status: task.status, description: task.description });
      }
    }
    userSnapshot.actionableInsightTasks = { blockedUser, pendingUser };
  }
  if (!internalSnapshot.actionableInsightTasks) {
    const { open } = snapshotPartitions(internalSnapshot);
    const awaitingApproval = getAwaitingApprovalTasks(open).map(({ id, description }) => ({ id, description }));
    const blockedCos = [];
    for (const task of open) {
      if (task.status === 'blocked') {
        blockedCos.push({ id: task.id, description: task.description, blocker: task.metadata?.blocker || null });
      }
    }
    internalSnapshot.actionableInsightTasks = { awaitingApproval, blockedCos };
  }
  return {
    awaitingApproval: internalSnapshot.actionableInsightTasks.awaitingApproval.map((task) => ({ ...task })),
    blockedUser: userSnapshot.actionableInsightTasks.blockedUser.map((task) => ({ ...task })),
    blockedCos: internalSnapshot.actionableInsightTasks.blockedCos.map((task) => ({ ...task })),
    pendingUser: userSnapshot.actionableInsightTasks.pendingUser.map((task) => ({ ...task })),
  };
}

/**
 * One task and the queue it lives in: `{ task, source: 'user' | 'internal' }`,
 * or null. The record is returned as stored (its own `taskType` intact), which
 * is what a client merging it into a list it already holds needs.
 */
export async function findTaskWithSource(taskId) {
  // Keep user-first precedence, including legacy/custom IDs. Do not infer the
  // source from a prefix or prepare grouped copies of both queues for one ID.
  const userTask = await findTaskInFile('user', taskId);
  if (userTask) return { task: userTask, source: 'user' };

  const cosTask = await findTaskInFile('internal', taskId);
  if (cosTask) return { task: cosTask, source: 'internal' };

  // Completed history older than the working set is fetched by id.
  const stored = await getStoredTask(taskId);
  return stored ? { task: stored.task, source: stored.source } : null;
}

// Legacy shape: the source overwrites the record's `taskType`. Callers that
// need the record as stored use findTaskWithSource.
export async function getTaskById(taskId) {
  const found = await findTaskWithSource(taskId);
  return found ? { ...found.task, taskType: found.source } : null;
}

/**
 * Find the first active (`pending`, `in_progress`, or `blocked`) task matching
 * `predicate` from the bounded open-queue snapshot without cloning completed
 * history. Returns a clone of the matching task or `null`.
 */
export async function findActiveTask(predicate, { source = 'user' } = {}) {
  const sources = source ? [source] : TASK_SOURCES;
  for (const type of sources) {
    const { open } = snapshotPartitions(await readTaskSnapshot(type));
    const match = open.find((task) => ACTIVE_TASK_STATUSES.has(task.status) && predicate(task));
    if (match) return structuredClone(match);
  }
  return null;
}
