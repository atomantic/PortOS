/**
 * Resolve tasks an older release left blocked on the removed goal-fidelity review (#25527). The file
 * half of that removal is `scripts/migrations/509-retire-goal-fidelity-review.js`; tasks live in
 * PostgreSQL, so theirs is here.
 *
 * The review only judged a run that had reported success. A `rethink` verdict then failed it, and once the
 * retries were spent the task was blocked. `completed` is the end state the 14-day failure reaper would
 * reach, without its wait, which never ends for an undated block; re-queuing would redo work that had
 * mostly landed. It also outranks a peer's still-blocked copy in the federated merge.
 *
 * Most held runs had delivered, not all: the failed verdict also reached worktree cleanup, which merges or
 * opens a pull request only on success. Such a branch is kept (nothing here touches git). A block already
 * dropped the retry pointers, so the logged task id is the way to it: `cos/<taskId>/…`.
 *
 * Only the latest block counts: its category and the reason the store wrote with it. A task since blocked
 * for something else is left alone, whatever its history.
 */
import { basename } from 'node:path';
import { toPgJson } from '../../lib/pgJson.js';

const HOLD_CATEGORY = 'goal-fidelity-rethink';
const EXPIRY_REASON = 'goal-fidelity-review-removed';
const HOLD_REASON = /^Max retries exceeded \(\d+\/\d+\): goal-fidelity-rethink$/;

// Frozen copy of what the store drops when a blocked task reaches `completed`.
const RETIRED_KEYS = [
  'blocker', 'blockedReason', 'blockedCategory', 'blockedAt', 'blockedIssue', 'blockedIssues', 'deliveryDecisionAgentId',
  'hostCapabilityWait', 'failureCount', 'lastErrorCategory', 'lastFailureAt', 'pausedAt', 'pausedAgentId',
  'resumeWorkspacePath', 'resumeRunId', 'resumedFromAgentId', 'resumeWorktreePath', 'claimResumeInPlace', 'githubCiWait',
];

// The git names the blocked record still carried; most carry none, having dropped them when they blocked.
function leftBehind(metadata) {
  const branch = metadata.existingBranch || metadata.reviewLoopPRBranch;
  const worktree = metadata.resumeWorktreePath && basename(metadata.resumeWorktreePath);
  return `${branch ? ` (branch ${branch})` : ''}${worktree ? ` (worktree ${worktree})` : ''}`;
}

function released(task, now) {
  const metadata = { ...task.metadata, resolution: 'auto-expired', autoExpiredReason: EXPIRY_REASON, autoExpiredAt: now, updatedAt: now };
  // A retry-owned branch pointer is spent; a review follow-up's own target stays.
  if (metadata.resumedFromAgentId) delete metadata.existingBranch;
  for (const key of RETIRED_KEYS) delete metadata[key];
  return { ...task, status: 'completed', section: 'completed', metadata };
}

export async function up(client) {
  const { rows } = await client.query(
    `SELECT source, task_id, task FROM cos_tasks
     WHERE status = 'blocked' AND task->'metadata'->>'blockedCategory' = $1
     FOR UPDATE`,
    [HOLD_CATEGORY],
  );
  const held = rows.filter(({ task }) => !task.metadata.blockedReason || HOLD_REASON.test(task.metadata.blockedReason));
  const now = new Date().toISOString();
  for (const { source, task_id: taskId, task } of held) {
    await client.query(
      `UPDATE cos_tasks SET status = 'completed', completed_at = $3::timestamptz, task = $4::jsonb
       WHERE source = $1 AND task_id = $2`,
      [source, taskId, now, toPgJson(released(task, now))],
    );
    console.log(`🧹 CoS task ${taskId} completed: it was left blocked by the removed goal-fidelity review${leftBehind(task.metadata)}`);
  }
  // A cached working set revalidates on the queue version.
  for (const source of new Set(held.map((row) => row.source))) {
    await client.query(
      `INSERT INTO cos_task_lists (source, version) VALUES ($1, 1)
       ON CONFLICT (source) DO UPDATE SET version = cos_task_lists.version + 1`,
      [source],
    );
  }
}
