/**
 * Resolve tasks an older release left blocked on the removed goal-fidelity review (#25527). The file
 * half of that removal is `scripts/migrations/509-retire-goal-fidelity-review.js`; tasks live in
 * PostgreSQL, so theirs is here.
 *
 * The review only judged a run that had already succeeded and delivered. A `rethink` verdict then failed
 * it, and once the retries were spent the task was blocked. `completed` is therefore the truthful state:
 * the work was delivered and only the removed review said otherwise. The end state is the one the 14-day
 * failure reaper writes, without its wait, which never ends for an undated block. It also outranks a
 * peer's still-blocked copy in the federated merge.
 *
 * Only the latest block counts: its category and the reason the store wrote with it. A task since blocked
 * for something else is left alone, whatever its history.
 */
import { toPgJson } from '../../lib/pgJson.js';

const HOLD_CATEGORY = 'goal-fidelity-rethink';
const HOLD_REASON = /^Max retries exceeded \(\d+\/\d+\): goal-fidelity-rethink$/;

// Frozen copy of what the store drops when a blocked task reaches `completed`.
const RETIRED_KEYS = [
  'blocker', 'blockedReason', 'blockedCategory', 'blockedAt', 'blockedIssue', 'blockedIssues', 'deliveryDecisionAgentId',
  'hostCapabilityWait', 'failureCount', 'lastErrorCategory', 'lastFailureAt', 'pausedAt', 'pausedAgentId',
  'resumeWorkspacePath', 'resumeRunId', 'resumedFromAgentId', 'resumeWorktreePath', 'claimResumeInPlace', 'githubCiWait',
];

function released(task, now) {
  const metadata = { ...task.metadata, resolution: 'auto-expired', autoExpiredReason: 'stale-failure-block', autoExpiredAt: now, updatedAt: now };
  // A retry-owned branch pointer is spent; a review follow-up's own target stays.
  if (metadata.resumedFromAgentId) delete metadata.existingBranch;
  for (const key of RETIRED_KEYS) delete metadata[key];
  return { ...task, status: 'completed', metadata };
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
  }
  // A cached working set revalidates on the queue version.
  for (const source of new Set(held.map((row) => row.source))) {
    await client.query(
      `INSERT INTO cos_task_lists (source, version) VALUES ($1, 1)
       ON CONFLICT (source) DO UPDATE SET version = cos_task_lists.version + 1`,
      [source],
    );
  }
  if (held.length) console.log(`🧹 CoS tasks: completed ${held.length} task(s) left blocked by the removed goal-fidelity review`);
}
