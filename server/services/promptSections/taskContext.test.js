import { describe, expect, it } from 'vitest';
import { buildTaskBlock } from './taskContext.js';

const head = 'f'.repeat(40);
const ciTask = (missingRunRetriggers) => ({
  description: 'Claim issue 1 and ship it',
  metadata: {
    failureCount: 1,
    githubCiWait: { sourceAgentId: 'agent-1', ...(missingRunRetriggers && { missingRunRetriggers }) },
    taskOutcome: { status: 'blocked', reason: 'Required CI did not start.', recovery: { mode: 'github-ci',
      targets: [{ prUrl: 'https://github.com/example/repo/pull/1', branch: 'claim/issue-1', head }] } },
  },
});

describe('buildTaskBlock GitHub CI resume', () => {
  it('lists the parked PRs without a fast-forward note when no branch was updated', () => {
    const { description } = buildTaskBlock(ciTask());
    expect(description).toContain(`- https://github.com/example/repo/pull/1 · claim/issue-1 · ${head}`);
    expect(description).not.toContain('fast-forward');
  });

  it.each([
    [{ [head]: { step: 'reopen', at: '2026-12-02T17:00:00.000Z' } }, false],
    [{ [head]: { step: 'update-branch', at: '2026-12-02T17:00:00.000Z' } }, true],
  ])('tells the resumed run to fast-forward only after a branch update: %j', (retriggers, expected) => {
    expect(buildTaskBlock(ciTask(retriggers)).description.includes('fast-forward the local claim branch')).toBe(expected);
  });
});

describe('buildTaskBlock approval retry', () => {
  it('keeps the prior blocker and report after the manual retry cleared the failure counter', () => {
    const { description } = buildTaskBlock({ description: 'Claim issues', metadata: {
      approvalRetrySourceAgentId: 'agent-prior',
      taskOutcome: { status: 'blocked', reason: 'A required step was refused.', recovery: { mode: 'approval' } },
    } });
    expect(description).toContain('A required step was refused.');
    expect(description).toContain('GET /api/cos/agents/agent-prior');
    expect(description).toContain('not itself permission');
    expect(description).toContain('rather than restarting implementation or claiming unrelated work');
  });
  it('does not use a stale approval retry source for another outcome', () => {
    const { description } = buildTaskBlock({ description: 'Claim issues', metadata: {
      approvalRetrySourceAgentId: 'agent-prior',
      taskOutcome: { status: 'completed', reason: 'Finished.' },
    } });
    expect(description).toBe('Claim issues');
  });
});

describe('buildTaskBlock orphaned claim relaunch', () => {
  const orphanTask = (metadata) => ({
    description: 'Claim issues',
    metadata: { deliveryDecisionAgentId: 'agent-dead', lastOrphanedAgentId: 'agent-dead',
      taskOutcome: { status: 'incomplete', reason: 'Run agent-dead stopped unexpectedly while it held claim/issue-11.' }, ...metadata },
  });

  it('sends the relaunch to the dead run record without a charged failure', () => {
    const { description } = buildTaskBlock(orphanTask());
    expect(description).toContain('## Previous delivery attempt');
    expect(description).toContain('GET /api/cos/agents/agent-dead');
    expect(description).toContain('held claim/issue-11');
  });

  it('ignores a stale orphan reference once another run died', () => {
    expect(buildTaskBlock(orphanTask({ lastOrphanedAgentId: 'agent-later' })).description).toBe('Claim issues');
  });
});
