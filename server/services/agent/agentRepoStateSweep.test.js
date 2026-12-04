// test-memo: git-fixture
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execGit } from '../../lib/execGit.js';
import { completionReplayDelayMs } from './agentRepoStateSweep.js';
import { registerGitAgent, useAgentGitSandbox } from './agentGit.testFixtures.js';

const fixture = useAgentGitSandbox();

it('keeps an unmerged checkout pending and settles its task after published integration and retirement', async () => {
  const { repo } = fixture;
  const agentId = 'agent-recovery';
  const { addTask, getTaskById, updateTask } = await import('../cos/cosTaskStore.js');
  const { completeAgent, getAgentRecord } = await import('../cos/cosAgentLifecycle.js');
  const { sweepRepoStateVerifications, verifyAgentRepoState } = await import('./agentRepoStateVerification.js');

  const queued = await addTask({ description: 'Recover interrupted repository cleanup', metadata: { openPR: true } }, 'user', { suppressDequeue: true });
  const { worktreePath, branchName } = await registerGitAgent(repo, agentId, queued);
  await writeFile(join(worktreePath, 'delivery.txt'), 'recoverable delivery');
  await execGit(['add', 'delivery.txt'], worktreePath);
  await execGit(['commit', '-m', 'Recoverable delivery'], worktreePath);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();

  const task = await updateTask(queued.id, { status: 'in_progress', metadata: {
    deliveryRecovery: 'cleanup', deliveryRecoveryAgentId: agentId,
  } }, 'user', { suppressDequeue: true });
  const agentState = await completeAgent(agentId, { success: false, executionSuccess: true, cleanupPending: true });
  expect(agentState.metadata.completedCheckouts).toEqual([expect.objectContaining({ branch: branchName, head })]);

  // An unavailable forge retains the completion audit for service recovery.
  fixture.forgeLookupAvailable = false;
  const verification = await verifyAgentRepoState({ agentId, agentState, task, success: false });
  expect(verification).toMatchObject({ verified: false, skipReason: 'cleanup-delivery-unverified',
    observed: { worktreePresent: true, localBranchPresent: true, remoteBranchPresent: false, branchMerged: false } });
  expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1, attemptedAgentIds: [agentId] });
  expect(await getTaskById(task.id)).toMatchObject({ status: 'in_progress' });
  expect((await execGit(['rev-parse', `refs/heads/${branchName}`], repo)).stdout.trim()).toBe(head);
  const pending = await getAgentRecord(agentId);
  expect(pending.metadata.repoStateVerification).toMatchObject({ status: 'pending' });
  expect(pending.metadata.completionCleanup).toMatchObject({ replayAttempts: 1, retryAt: expect.any(String) });

  // The repository was integrated and retired while completion recovery was
  // waiting. The next due sweep should reconcile the original task and agent.
  await execGit(['merge', '--ff-only', branchName], repo);
  await execGit(['push', 'origin', 'main'], repo);
  await execGit(['worktree', 'remove', worktreePath], repo);
  await execGit(['branch', '-d', branchName], repo);
  fixture.forgeLookupAvailable = true;
  expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0 });

  vi.setSystemTime(new Date(pending.metadata.completionCleanup.retryAt));
  try {
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 1, attemptedAgentIds: [agentId] });
    expect(await getTaskById(task.id)).toMatchObject({ status: 'completed', metadata: { taskOutcome: { status: 'completed' } } });
    const settled = await getAgentRecord(agentId);
    expect(settled.metadata.repoStateVerification).toMatchObject({ status: 'completed', reasons: [] });
    expect(Object.values(settled.metadata.cleanupOutcomes)).toContainEqual(expect.objectContaining({
      branch: branchName, status: 'verified', reason: 'already-absent-integrated', committedIntegrationVerified: true,
    }));
    expect(await sweepRepoStateVerifications()).toMatchObject({ checked: 0, pendingAtStart: 0 });
  } finally {
    vi.useRealTimers();
  }
});

describe('completion replay schedule', () => {
  const DAY = 86_400_000;
  // Walks the schedule the way the sweep does: each attempt waits the delay for its count and elapsed time.
  const simulate = ({ resetOnDay } = {}) => {
    let t = 0;
    let attempts = 0;
    let unchanged = 0;
    const gaps = [];
    for (;;) {
      attempts += 1;
      const delay = completionReplayDelayMs(attempts, attempts === 1 ? 0 : t);
      gaps.push({ at: t, delay });
      // The sweep counts an unchanged attempt only when the wait that scheduled it was a full day.
      const settleable = gaps.length > 1 && gaps.at(-2).delay === DAY;
      if (resetOnDay !== undefined && t >= resetOnDay * DAY && t < (resetOnDay + 1) * DAY) unchanged = 0;
      else if (settleable) unchanged += 1;
      if (unchanged === 14 || attempts > 1000) return { t, attempts, gaps };
      t += delay;
    }
  };

  it('follows elapsed days, not attempt count', () => {
    const { gaps } = simulate();
    const gapAtDay = day => Math.max(...gaps.filter(g => Math.floor(g.at / DAY) === day).map(g => g.delay));
    expect(gapAtDay(0)).toBeLessThanOrEqual(30 * 60_000);
    expect(gapAtDay(1)).toBeLessThanOrEqual(3_600_000);
    expect(gapAtDay(2)).toBeLessThanOrEqual(7_200_000);
    expect(gaps.filter(g => g.at >= 7 * DAY).every(g => g.delay === DAY)).toBe(true);
  });

  it('settles between day 20 and 22 in fewer than 130 attempts', () => {
    const { t, attempts } = simulate();
    expect(t).toBeGreaterThanOrEqual(20 * DAY);
    expect(t).toBeLessThanOrEqual(22 * DAY);
    expect(attempts).toBeLessThan(130);
  });

  it('is not settled early when the reasons change on day 10', () => {
    expect(simulate({ resetOnDay: 10 }).t).toBeGreaterThan(simulate().t);
  });

  it('computes a delay for a stored record with 200 attempts and no replayStartedAt', () => {
    expect(completionReplayDelayMs(200, 30 * DAY)).toBe(DAY);
    expect(completionReplayDelayMs(200, Number.NaN)).toBeLessThanOrEqual(DAY);
  });
});
