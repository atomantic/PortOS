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
