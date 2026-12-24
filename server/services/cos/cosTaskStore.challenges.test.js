import { describe, it, expect } from 'vitest';
import {
  normalizeCodeReviewVerdict,
  classifyRecheckOutcome,
  mock,
  getCosTasks,
  getTaskById,
  addTask,
  approveTask,
  updateTask,
  challengeTask,
  resolveTaskChallenge,
  resolveTaskChallengeWithRecheck,
  queueChallengeInvestigation,
} from './cosTaskStore.testFixtures.js';
import { MAX_TOTAL_SPAWNS } from '../../lib/cos/cosTaskMetadata.js';

describe('cosTaskStore.challengeTask / resolveTaskChallenge (#2441)', () => {
  async function seedTask(desc = 'work under dispute', extra = {}) {
    const created = await addTask({ description: desc, priority: 'HIGH', ...extra }, 'user');
    return created.id;
  }

  it('parks a task in challenged and records the worker case', async () => {
    const id = await seedTask();
    const result = await challengeTask(id, { reason: 'reviewer misread the diff', reviewer: 'ollama' });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('challenged');
    expect(String(result.metadata.challengeCount)).toBe('1');
    expect(result.metadata.challenge.reason).toBe('reviewer misread the diff');
    expect(result.metadata.challenge.reviewer).toBe('ollama');
  });

  it('refuses a second dispute on the same task (bounded to one)', async () => {
    const id = await seedTask();
    await challengeTask(id, { reason: 'first' });
    const second = await challengeTask(id, { reason: 'second' });
    expect(second.code).toBe('CHALLENGE_EXHAUSTED');
  });

  it('refuses a challenge once the shared retry budget is spent (#2471)', async () => {
    const id = await seedTask('out of retries');
    // Burn the total-spawn budget — a fresh challenge would only re-queue into a
    // task agentLifecycle will immediately re-block, so it is refused up front.
    await updateTask(id, { metadata: { totalSpawnCount: MAX_TOTAL_SPAWNS } }, 'user');
    const result = await challengeTask(id, { reason: 'let me back in' });
    expect(result.code).toBe('CHALLENGE_BUDGET_EXHAUSTED');
    expect(result.error).toMatch(/Retry budget exhausted/);
  });

  it('returns NOT_FOUND for an unknown task', async () => {
    const result = await challengeTask('task-nope', { reason: 'x' });
    expect(result.code).toBe('NOT_FOUND');
  });

  it('refuses to challenge a completed task', async () => {
    const id = await seedTask('already done');
    await updateTask(id, { status: 'completed' }, 'user');
    const result = await challengeTask(id, { reason: 'too late' });
    expect(result.code).toBe('CANNOT_CHALLENGE_COMPLETED');
  });

  it('upheld resolution overturns the rejection → pending', async () => {
    const id = await seedTask();
    await challengeTask(id, { reason: 'wrong verdict' });
    const resolved = await resolveTaskChallenge(id, { outcome: 'upheld', resolvedBy: 'user' });
    expect(resolved.status).toBe('pending');
    expect(resolved.metadata.challengeResolution.outcome).toBe('upheld');
  });

  it('escalated resolution blocks the task AND files an approval-required arbitration task for the same app', async () => {
    const id = await seedTask('escalate me', { app: 'app-example' });
    await challengeTask(id, { reason: 'still disputed', reviewer: 'codex' });
    const resolved = await resolveTaskChallenge(id, { outcome: 'escalated', note: 'need a human' });
    expect(resolved.status).toBe('blocked');
    expect(resolved.metadata.blockedCategory).toBe('challenge-escalation');
    expect(resolved.metadata.challengeResolution.outcome).toBe('escalated');
    // The escalation surfaces to the user as an internal approval-required task.
    const internal = await getCosTasks();
    const arbitration = internal.tasks.find(t => t.description.includes(`Arbitrate disputed rejection on ${id}`));
    expect(arbitration).toBeTruthy();
    expect(arbitration.approvalRequired).toBe(true);
    expect(arbitration.metadata.app).toBe('app-example');
  });

  it('reuses the held arbitration task and applies operator guidance before releasing it', async () => {
    const id = await seedTask('disputed code', { app: 'app-example' });
    const challenged = await challengeTask(id, { reason: 'scope creep', evidence: 'verified prior behavior', reviewer: 'codex' });
    await resolveTaskChallenge(id, { outcome: 'escalated', note: 'still disputed' });
    const held = (await getCosTasks()).tasks.find(t => t.description.includes(`Arbitrate disputed rejection on ${id}`));
    const input = { challengedAt: challenged.metadata.challenge.challengedAt, feedback: 'Keep the check focused on transparency' };
    const result = await queueChallengeInvestigation(id, input);
    expect(result).toMatchObject({ taskId: held.id, alreadyQueued: false, status: 'pending' });
    const queued = await getTaskById(held.id);
    expect(queued.approvalRequired).toBe(false);
    expect(queued.metadata).toMatchObject({ isInvestigation: true, useWorktree: true, openPR: true, noChangeSuccess: true, prCompletion: 'review-then-merge' });
    expect(queued.metadata.prompt).toContain('verified prior behavior');
    expect(queued.metadata.prompt).toContain(input.feedback);
    expect(queued.metadata.prompt).toContain('may be stale');
    expect((await getTaskById(id)).status).toBe('blocked');
    const duplicate = await queueChallengeInvestigation(id, { ...input, feedback: 'Different guidance' });
    expect(duplicate).toMatchObject({ taskId: held.id, alreadyQueued: true });
    expect((await getTaskById(held.id)).metadata.prompt).not.toContain('Different guidance');
  });

  it('upgrades a legacy held task on approval and refuses to send it while the original worker owns the run', async () => {
    const id = await seedTask('legacy arbitration', { app: 'app-example' });
    await challengeTask(id, { reason: 'dispute', evidence: 'worker evidence' });
    await resolveTaskChallenge(id, { outcome: 'escalated' });
    const held = (await getCosTasks()).awaitingApproval[0];
    await updateTask(held.id, { prompt: 'Decide: approve to overturn the rejection, or delete to let the rejection stand.', metadata: { useWorktree: false, openPR: false } }, 'internal');
    mock.state.agents = { 'active-worker': { taskId: id, status: 'running' } };
    expect((await approveTask(held.id)).code).toBe('TASK_OWNER_ACTIVE');
    expect((await getTaskById(held.id)).approvalRequired).toBe(true);
    mock.state.agents = {};
    const released = await approveTask(held.id);
    expect(released.metadata).toMatchObject({ useWorktree: true, openPR: true, prCompletion: 'review-then-merge' });
    expect(released.metadata.prompt).toContain('worker evidence');
    expect(released.metadata.prompt).not.toContain('approve to overturn');
  });

  it('refuses generic approval of an obsolete legacy arbitration row', async () => {
    const id = await seedTask('finished dispute');
    await challengeTask(id, { reason: 'dispute' });
    await resolveTaskChallenge(id, { outcome: 'escalated' });
    const held = (await getCosTasks()).awaitingApproval[0];
    await updateTask(id, { status: 'completed' }, 'user');
    expect((await approveTask(held.id)).code).toBe('NOT_CHALLENGED');
    expect((await getTaskById(held.id)).approvalRequired).toBe(true);
  });

  it('refuses stale arbitration requests and does not release another task', async () => {
    const id = await seedTask('stale challenge');
    await challengeTask(id, { reason: 'old result' });
    await resolveTaskChallenge(id, { outcome: 'escalated' });
    const result = await queueChallengeInvestigation(id, { challengedAt: '2020-01-01T00:00:00Z' });
    expect(result.code).toBe('NOT_CHALLENGED');
    expect((await getCosTasks()).awaitingApproval).toHaveLength(1);
    expect((await getTaskById(id)).status).toBe('blocked');
  });

  it('refuses to resolve a task that is not under challenge', async () => {
    const id = await seedTask();
    const result = await resolveTaskChallenge(id, { outcome: 'upheld' });
    expect(result.code).toBe('NOT_CHALLENGED');
  });

  it('rejects an invalid outcome', async () => {
    const id = await seedTask();
    await challengeTask(id, { reason: 'x' });
    const result = await resolveTaskChallenge(id, { outcome: 'bogus' });
    expect(result.code).toBe('INVALID_OUTCOME');
  });
});

describe('cosTaskStore.resolveTaskChallengeWithRecheck (#2471)', () => {
  async function seedChallenged(reviewer = 'ollama') {
    const created = await addTask({ description: 'work under dispute' }, 'user');
    await challengeTask(created.id, { reason: 'reviewer misread the diff', reviewer });
    return created.id;
  }

  it('overturns (→ pending) when the re-check finds nothing blocking', async () => {
    const id = await seedChallenged();
    mock.review = { ok: true, findings: 'No findings.' };
    const resolved = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'ollama', diff: 'diff --git a b' } });
    expect(resolved.status).toBe('pending');
    expect(resolved.metadata.challengeResolution.outcome).toBe('upheld');
    expect(resolved.metadata.challengeResolution.note).toContain('ollama');
    // The recheck used the Code Review Defaults model when none was passed.
    expect(mock.reviewCalls[0].model).toBe('default-ollama');
  });

  it('escalates (→ blocked) when the re-check still reports a blocking finding', async () => {
    const id = await seedChallenged('lmstudio');
    mock.review = { ok: true, findings: '## Blocking\n- foo.js:10 still broken' };
    const resolved = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'lmstudio', model: 'coder-7b', diff: 'diff' } });
    expect(resolved.status).toBe('blocked');
    expect(resolved.metadata.challengeResolution.outcome).toBe('escalated');
    expect(mock.reviewCalls[0].model).toBe('coder-7b');
  });

  it.each(['blocking', 'recommended'])('escalates normalized %s findings', async (severity) => {
    const id = await seedChallenged();
    const { verdict } = normalizeCodeReviewVerdict(JSON.stringify({
      verdict: 'findings',
      findings: [{ severity, location: 'example.js:4', outcome: 'A failed save loses the edit.', fix: 'Retain the edit when saving fails.' }],
    }));
    expect(classifyRecheckOutcome(verdict.findings)).toBe('escalated');
    mock.review = { ok: true, ...verdict };

    const resolved = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'ollama', diff: 'diff' } });
    expect(resolved.status).toBe('blocked');
    expect(resolved.metadata.challengeResolution.outcome).toBe('escalated');
    expect(resolved.metadata.challengeResolution.note).toContain('a finding still requires resolution');
    expect(resolved.metadata.challengeResolution.findings).toContain('A failed save loses the edit.');
  });

  it('keeps the task challenged when a successful request returns unusable findings', async () => {
    const id = await seedChallenged();
    mock.review = { ok: true, findings: 'Review interrupted' };

    const result = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'ollama', diff: 'diff' } });
    expect(result.code).toBe('RECHECK_FAILED');
    expect((await getTaskById(id)).status).toBe('challenged');
  });

  // The model read is keyed off `<backend>Model`, not an ollama-or-lmstudio
  // ternary — that ternary handed a third local backend LM STUDIO's model id.
  it("reads the re-check model from the challenged backend's own scalar", async () => {
    const id = await seedChallenged('mtplx');
    mock.reviewDefaults = { lmstudioModel: 'wrong-model', mtplxModel: 'mtplx-model' };
    mock.review = { ok: true, model: 'mtplx-model', findings: 'No findings.' };
    await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'mtplx', diff: 'diff' } });
    expect(mock.reviewCalls[0].model).toBe('mtplx-model');
  });

  it('leaves an unconfigured model to the reviewer, which resolves it from the backend', async () => {
    const id = await seedChallenged();
    mock.reviewDefaults = { lmstudioModel: null, ollamaModel: null };
    mock.review = { ok: true, model: 'served-by-the-daemon', findings: 'No findings.' };
    const resolved = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'ollama', diff: 'diff' } });
    expect(mock.reviewCalls[0].model).toBeNull();
    expect(resolved.status).toBe('pending');
    // The record names the model that actually produced the verdict, not `null`.
    expect(resolved.metadata.challengeResolution.note).toContain('served-by-the-daemon');
  });

  it('returns RECHECK_NO_MODEL (config problem, not 502) when nothing can name a model', async () => {
    const id = await seedChallenged();
    mock.reviewDefaults = { lmstudioModel: null, ollamaModel: null };
    mock.review = { ok: false, code: 'NO_MODEL', error: 'No model configured for ollama reviewer and ollama is serving no models — set one on the Settings → Code Reviewers page.' };
    const result = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'ollama', diff: 'diff' } });
    expect(result.code).toBe('RECHECK_NO_MODEL');
    // Surfaced verbatim: the reviewer's message says WHICH gap it is.
    expect(result.error).toMatch(/No model configured/);
  });

  it('returns RECHECK_FAILED when the reviewer is unreachable', async () => {
    const id = await seedChallenged();
    mock.review = { ok: false, error: 'ollama request failed: ECONNREFUSED' };
    const result = await resolveTaskChallengeWithRecheck(id, { recheck: { backend: 'ollama', diff: 'diff' } });
    expect(result.code).toBe('RECHECK_FAILED');
  });

  it('refuses to re-check a task that is not under challenge', async () => {
    const created = await addTask({ description: 'not disputed' }, 'user');
    const result = await resolveTaskChallengeWithRecheck(created.id, { recheck: { backend: 'ollama', diff: 'diff' } });
    expect(result.code).toBe('NOT_CHALLENGED');
    // No wasted reviewer call for a non-challenged task.
    expect(mock.reviewCalls.length).toBe(0);
  });
});
