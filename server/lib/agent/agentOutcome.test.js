/**
 * The handoff predicate and the line a handoff card shows.
 *
 * No parity suite: `client/src/lib/agentOutcome.js` re-exports this module rather
 * than copying it (the one-way client→`server/lib` edge the repo allows for a pure
 * leaf), so there is only ever one implementation to test. A server test may not
 * import client source — `server/test/guards/modules/server-imports-no-client.test.js` freezes the
 * legacy cross-imports and refuses new ones.
 */

import { describe, it, expect } from 'vitest';
import { isAgentHandoff, isAwaitingGithubCi, isQueuedContinuation, agentHandoffReason, isTaskDeliveryComplete, resolveTaskOutcome, normalizeTaskOutcome } from './agentOutcome.js';

// The record `resumeAgent` retires when Relaunch swaps providers mid-run: it
// carries `success: false` and a summary in `error`, because the pause/requeue
// path reuses the completion shape. Every consumer that read `success` alone
// booked that as a failure.
const HANDOFF = {
  status: 'completed',
  result: { success: false, resumed: true, resumedTaskId: 'task-1', error: 'Relaunched by user on codex / gpt-5' },
};

const CASES = [
  ['a relaunch retirement', HANDOFF, true],
  // The bypass probe. A predicate that answered `false` for everything would pass
  // the case above while silently emptying the failure bucket of every report,
  // digest, and success rate that now filters on it.
  ['a genuine failure', { status: 'completed', result: { success: false, error: 'exit code 1' } }, false],
  ['a successful run', { status: 'completed', result: { success: true } }, false],
  // `resumed` is the field that makes archived relaunches reclassify without a
  // migration — but only under a STRICT read. A truthy check would also catch a
  // future `resumed: 'partial'` or a COS-TASKS.md round-trip's string and drop a
  // real outcome from every count.
  ['a string "true" in the resumed slot', { result: { success: false, resumed: 'true' } }, false],
  ['a 1 in the resumed slot', { result: { success: false, resumed: 1 } }, false],
  // A running agent has no result yet, and must not read as a handoff to a caller
  // deciding whether to advance a chain.
  ['a running agent', { status: 'running' }, false],
  ['an empty record', {}, false],
  ['null', null, false],
  ['undefined', undefined, false],
];

describe('isAgentHandoff', () => {
  it.each(CASES)('reads %s as %s', (_label, record, expected) => {
    expect(isAgentHandoff(record)).toBe(expected);
  });
});

describe('isQueuedContinuation', () => {
  it('is true for a relaunch retirement that actually queued a continuation', () => {
    expect(isQueuedContinuation(HANDOFF)).toBe(true);
  });

  // The regression this predicate exists for (#7469): `retireStrandedPausedAgents`
  // stamps `resumed: true` on a pause whose task is gone, with NO `resumedTaskId`
  // — nothing was requeued. A caller that skipped its own completion handling on
  // the bare `isAgentHandoff` here would wait forever for a continuation that
  // never fires.
  it('is false for a stranded pause retirement with no queued continuation', () => {
    expect(isQueuedContinuation({
      status: 'completed',
      result: { success: false, resumed: true, error: 'Pause retired — its task task-9 no longer exists' },
    })).toBe(false);
  });

  it('is false for a genuine outcome', () => {
    expect(isQueuedContinuation({ status: 'completed', result: { success: true } })).toBe(false);
  });
});

describe('agentHandoffReason', () => {
  it('prefers the pause reason when a continuation was actually queued', () => {
    // `result.error` there is `resumeAgent`'s summary — "task … requeued on
    // <branch>" — which answers a question nobody asked while looking at the run
    // they just relaunched.
    expect(agentHandoffReason({
      metadata: { pauseReason: 'Relaunched by user on codex / gpt-5' },
      result: { resumed: true, resumedTaskId: 'task-1', error: 'Resumed agent agent-1 — task task-1 requeued on cos/task-1/agent-1' },
    })).toBe('Relaunched by user on codex / gpt-5');
  });

  it('prefers the retirement reason when NOTHING was queued', () => {
    // `retireStrandedPausedAgents` stamps `resumed: true` with no `resumedTaskId`
    // on a pause whose task is gone. Its `pauseReason` is the ORIGINAL one, so
    // preferring it would caption an abandoned run as a deliberate provider swap.
    expect(agentHandoffReason({
      metadata: { pauseReason: 'Paused by user' },
      result: { resumed: true, error: 'Pause retired — its task task-9 no longer exists' },
    })).toBe('Pause retired — its task task-9 no longer exists');
  });

  it('falls back through to a generic line', () => {
    expect(agentHandoffReason({ result: { resumed: true, resumedTaskId: 't1' }, metadata: {} })).toBe('Handed off to a new run');
    expect(agentHandoffReason({ result: { resumed: true } })).toBe('Handed off to a new run');
  });
});

describe('resolveTaskOutcome', () => {
  const reported = { status: 'no-action-needed', reason: 'Nothing left to reconcile.' };

  it('keeps a no-commit no-op when validation was never declared', () => {
    expect(resolveTaskOutcome({
      reported, success: true, validationPassed: null, noCommitDeclared: true,
    })).toEqual(reported);
    expect(resolveTaskOutcome({
      reported, success: true, noCommitDeclared: true,
    })).toEqual(reported);
  });

  it('still rejects an unverified no-op from a committing task', () => {
    expect(resolveTaskOutcome({
      reported, success: true, validationPassed: null,
    })).toEqual({ status: 'incomplete', reason: 'The reported no-action-needed result was not verified.' });
  });

  it('still rejects a no-commit no-op whose delivery check failed', () => {
    expect(resolveTaskOutcome({
      reported, success: true, validationPassed: false, noCommitDeclared: true,
    })).toEqual({ status: 'incomplete', reason: 'Delivery checks did not pass.' });
  });
});

describe('resolveTaskOutcome acceptNoChangeReport (#21625)', () => {
  const noAction = { status: 'no-action-needed', reason: 'Already current.' };

  it('accepts a reported no-action the caller cleared, whether validation is null', () => {
    expect(resolveTaskOutcome({ reported: noAction, success: true, validationPassed: null, acceptNoChangeReport: true })).toEqual(noAction);
  });

  it('never accepts it over a failed delivery check or a failed run', () => {
    expect(resolveTaskOutcome({ reported: noAction, success: true, validationPassed: false, acceptNoChangeReport: true }))
      .toEqual({ status: 'incomplete', reason: 'Delivery checks did not pass.' });
    expect(resolveTaskOutcome({ reported: noAction, success: false, validationPassed: null, acceptNoChangeReport: true }))
      .toEqual({ status: 'incomplete', reason: 'Delivery checks did not pass.' });
  });

  it('leaves a reported completion untouched by the flag', () => {
    const completed = { status: 'completed', reason: 'Done.' };
    expect(resolveTaskOutcome({ reported: completed, success: true, validationPassed: false, acceptNoChangeReport: true }))
      .toEqual({ status: 'incomplete', reason: 'Delivery checks did not pass.' });
  });
});

describe('isTaskDeliveryComplete', () => {
  it('requires successful execution and a settled delivery outcome', () => {
    const result = { success: true, validationPassed: true, taskOutcome: { status: 'completed', reason: 'Work delivered.' } };
    expect(isTaskDeliveryComplete({ result })).toBe(true);
    expect(isTaskDeliveryComplete({ result: { ...result, validationPassed: false } })).toBe(false);
    expect(isTaskDeliveryComplete({ result: { ...result, taskOutcome: { status: 'blocked' } } })).toBe(false);
  });
});

it('keeps the known workflow approval code through delivery normalization without retaining arbitrary codes', () => {
  const reported = {
    status: 'blocked',
    reason: 'GitHub rejected the workflow push.',
    recovery: { mode: 'approval', options: ['Refresh the assigned credential', 'Preserve the worktree'] },
  };
  expect(normalizeTaskOutcome({ ...reported, recovery: { ...reported.recovery, code: 'github-workflow-scope' } }))
    .toMatchObject({ recovery: { mode: 'approval', code: 'github-workflow-scope' } });
  expect(normalizeTaskOutcome({ ...reported, recovery: { ...reported.recovery, code: 'irrelevant' } })).toEqual(reported);
});

it('retains only a well-formed post-release check as structured incomplete evidence, not a success receipt', () => {
  const recovery = {
    mode: 'post-release-check', repository: 'example/app', tag: 'v3.0.0', workflowRunId: '108', check: 'Image Security / scan',
  };
  expect(normalizeTaskOutcome({ status: 'incomplete', reason: 'Scan failed.', recovery: { ...recovery, authorized: true } }))
    .toEqual({ status: 'incomplete', reason: 'Scan failed.', recovery });
  expect(normalizeTaskOutcome({ status: 'incomplete', reason: 'Scan failed.', recovery: { ...recovery, workflowRunId: '../108' } }))
    .toEqual({ status: 'incomplete', reason: 'Scan failed.' });
  expect(normalizeTaskOutcome({ status: 'completed', reason: 'Published.', recovery }))
    .toEqual({ status: 'completed', reason: 'Published.' });
});

it('accepts only a blocked host-capability recovery it knows how to verify', () => {
  const recovery = { mode: 'host', capability: 'native-file-notifications' };
  expect(normalizeTaskOutcome({ status: 'blocked', reason: 'No file events.', recovery: { ...recovery, extra: true } }))
    .toEqual({ status: 'blocked', reason: 'No file events.', recovery });
  expect(normalizeTaskOutcome({ status: 'incomplete', reason: 'No file events.', recovery })).toEqual({ status: 'incomplete', reason: 'No file events.' });
  expect(normalizeTaskOutcome({ status: 'blocked', reason: 'No GPU.', recovery: { mode: 'host', capability: 'gpu' } }))
    .toEqual({ status: 'blocked', reason: 'No GPU.' });
});

it('reads a run as waiting for GitHub only from the marker of an accepted wait', () => {
  const recovery = { mode: 'github-ci' };
  expect(isAwaitingGithubCi({ result: { success: false, awaitingGithubCi: true } })).toBe(true);
  // A refused or interrupted wait, and a record from before the marker, stay what they were.
  expect(isAwaitingGithubCi({ result: { success: false, taskOutcome: { status: 'blocked', recovery } } })).toBe(false);
  expect(isAwaitingGithubCi({ result: { success: false } })).toBe(false);
  expect(isAwaitingGithubCi(null)).toBe(false);
});
