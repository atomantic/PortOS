import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execGit } from '../../lib/execGit.js';
import { abandonStitchEvaluation, buildTaskInput, collectStitchEvaluationContext, prepareStitchEvaluationPrompt, processTaskOutput } from './evaluationTask.js';
import { getTaskInputHook, getTaskOutputHook, isProgrammaticIoTaskType } from '../taskTypeHooks.js';
import { STITCH_EVALUATION_TASK_TYPE } from '../../lib/stitchEvaluationTypes.js';

const commit = 'a'.repeat(40);
const snapshot = {
  grant: { appId: 'test-app', mode: 'evaluate', policy: 'long-term-correctness' },
  loops: [{ workspaceId: 'workspace', loopName: 'Improve docs', loopId: 'loop' }],
  cohort: [{ workspaceId: 'workspace', insightId: 'insight', loopId: 'loop', loopName: 'Improve docs', insightTitle: 'Documentation',
    assessments: [{ itemId: 'rank-one', rank: 1, selectable: true, solutionTitle: 'Rewrite docs' },
      { itemId: 'rank-two', rank: 2, selectable: true, solutionTitle: 'Fix one example' }] }],
};
const payload = { decisions: [{ workspaceId: 'workspace', insightId: 'insight', assessmentId: 'rank-two', rationale: 'Existing goal documentation is clear; fix one example' }] };
const app = { id: 'test-app', repoPath: '/synthetic/repo' };

describe('Stitch scheduled task input and output boundary', () => {
  it('registers one programmatic task; screens one complete cohort and accepts its exact payload once', async () => {
    expect(isProgrammaticIoTaskType(STITCH_EVALUATION_TASK_TYPE)).toBe(true);
    expect(await getTaskInputHook(STITCH_EVALUATION_TASK_TYPE)).toBe(buildTaskInput);
    expect(await getTaskOutputHook(STITCH_EVALUATION_TASK_TYPE)).toBe(processTaskOutput);
    const screen = vi.fn(async () => ({ ok: true, safe: true }));
    const collect = vi.fn(async () => ({ commit, files: [{ path: 'GOALS.md', content: 'Keep documentation concise' }], omitted: 0 }));
    const prepare = vi.fn(async () => snapshot);
    const input = await buildTaskInput({ app }, { prepare, screen, collect });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(app.id, { scheduled: false });
    expect(screen).toHaveBeenCalledTimes(1);
    expect(screen.mock.calls[0][0]).toMatchObject({ source: 'stitch-recommendation', policy: { classifierMode: 'required' } });
    expect(collect).toHaveBeenCalledExactlyOnceWith(app.repoPath, snapshot.cohort);
    const task = { id: 'task-fixture', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    const prompt = await prepareStitchEvaluationPrompt(task, { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }) });
    expect(prompt).toContain('Long-term correctness');
    expect(prompt).toContain('root cause');
    expect(prompt).toContain('Never choose unknown risk');
    const execute = vi.fn(async () => true);
    const deps = { execute, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
    const output = { appId: app.id, task, success: true, payload };
    expect(await processTaskOutput(output, deps)).toMatchObject({ accepted: true, summary: expect.stringContaining('0 default, 1 alternative, 0 skipped') });
    expect(execute).toHaveBeenCalledExactlyOnceWith(snapshot, payload, { contextStillCurrent: expect.any(Function) });
    expect(await processTaskOutput(output, deps)).toMatchObject({ accepted: false });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('forwards automatic cooldown deferral without screening, collecting, or advancing the report', async () => {
    const skip = { reason: 'stitch-evaluation-cooldown', recordExecution: false, until: '2026-01-01T12:00:00Z' };
    const prepare = vi.fn(async () => ({ skip }));
    const screen = vi.fn();
    const collect = vi.fn();
    const record = vi.fn();
    expect(await buildTaskInput({ app, scheduled: true }, { prepare, screen, collect, record })).toEqual({ skip });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(app.id, { scheduled: true });
    expect(screen).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });
  it('records nonempty but entirely ineligible cohorts without screening or invoking a model', async () => {
    const screen = vi.fn();
    const collect = vi.fn();
    const report = vi.fn();
    const ineligible = { ...snapshot, cohort: snapshot.cohort.map(item => ({
      ...item, assessments: item.assessments.map(assessment => ({ ...assessment, selectable: false })),
    })) };
    expect(await buildTaskInput({ app }, { prepare: async () => ineligible, screen, collect, record: report })).toMatchObject({ skip: { reason: 'stitch-evaluation-no-selectable-options' } });
    expect(screen).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(ineligible.grant, 'held', expect.stringContaining('No eligible assessments'), [
      expect.objectContaining({ loopId: 'loop', insightId: 'insight', assessmentId: null, recommendedAssessmentId: 'rank-one', outcome: 'held' }),
    ]);
  });

  it('records an unranked active cohort as held without model, screening, or an invented default rank', async () => {
    const screen = vi.fn();
    const collect = vi.fn();
    const report = vi.fn();
    const unranked = { ...snapshot, cohort: snapshot.cohort.map(item => ({ ...item, description: 'Official projected plain-text insight description',
      rankStatus: 'unranked', unavailableReason: 'Stitch did not supply explicit recommendation ranks',
      assessments: item.assessments.map(assessment => ({ ...assessment, rank: null, selectable: false })) })) };
    expect(await buildTaskInput({ app }, { prepare: async () => unranked, screen, collect, record: report })).toMatchObject({ skip: { reason: 'stitch-evaluation-no-selectable-options' } });
    expect(screen).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    const held = report.mock.calls[0][3][0];
    expect(held).toMatchObject({ selection: 'held', outcome: 'held', rationale: expect.stringContaining('explicit recommendation ranks') });
    expect(held).not.toHaveProperty('recommendedAssessmentId');
  });

  it('holds incomplete or malicious decisions, records invalid, never dispatches', async () => {
    const input = await buildTaskInput({ app }, { prepare: async () => snapshot,
      screen: async () => ({ ok: true, safe: true }), collect: async () => ({ commit, files: [], omitted: 0 }) });
    const task = { id: 'task-fixture', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    await prepareStitchEvaluationPrompt(task, { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }) });
    const execute = vi.fn();
    const report = vi.fn();
    expect(await processTaskOutput({ appId: app.id, task, success: true,
      payload: { decisions: [{ ...payload.decisions[0], assessmentId: 'unknown' }] } }, { execute, report })).toMatchObject({ accepted: false });
    expect(report).toHaveBeenCalledWith(snapshot.grant, 'invalid', expect.any(String));
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not expire the active model after long inference, but reports expired unclaimed input and refuses stale output', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const deps = { prepare: async () => snapshot, screen: async () => ({ ok: true, safe: true }), collect: async () => ({ commit, files: [], omitted: 0 }) };
      const promptDeps = { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
      const input = await buildTaskInput({ app }, deps);
      const task = { id: 'long-task', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
      await prepareStitchEvaluationPrompt(task, promptDeps);
      clock.mockReturnValue(now + 3 * 60 * 60_000);
      expect(await buildTaskInput({ app }, deps)).toMatchObject({ skip: { reason: 'stitch-evaluation-already-prepared' } });
      const execute = vi.fn(async () => true);
      expect(await processTaskOutput({ appId: app.id, success: true, payload, task }, { ...promptDeps, execute })).toMatchObject({ accepted: true });
      expect(execute).toHaveBeenCalledTimes(1);
      const stale = await buildTaskInput({ app }, deps);
      const queued = { id: 'queued-task', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...stale.hookMetadata } };
      clock.mockReturnValue(now + 4 * 60 * 60_000);
      await expect(prepareStitchEvaluationPrompt(queued, promptDeps)).rejects.toThrow(/unavailable/);
      expect(promptDeps.report).toHaveBeenCalledWith(snapshot.grant, 'held', expect.stringContaining('expired'));
      expect(await processTaskOutput({ appId: app.id, success: true, payload, task: queued }, { ...promptDeps, execute })).toMatchObject({ accepted: false });
      expect(execute).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });

  it('retires an abandoned active snapshot and allows a new app preparation', async () => {
    const deps = { prepare: async () => snapshot, screen: async () => ({ ok: true, safe: true }), collect: async () => ({ commit, files: [], omitted: 0 }) };
    const input = await buildTaskInput({ app }, deps);
    const task = { id: 'abandoned', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    const promptDeps = { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
    await prepareStitchEvaluationPrompt(task, promptDeps);
    expect(await abandonStitchEvaluation(task, promptDeps)).toBe(true);
    expect(promptDeps.report).toHaveBeenCalledWith(snapshot.grant, 'held', expect.stringContaining('before a validated decision'));
    const execute = vi.fn();
    expect(await processTaskOutput({ appId: app.id, success: true, payload, task }, { ...promptDeps, execute })).toMatchObject({ accepted: false });
    expect(execute).not.toHaveBeenCalled();
    const next = await buildTaskInput({ app }, deps);
    expect(next.hookMetadata.stitchEvaluationId).not.toBe(input.hookMetadata.stitchEvaluationId);
    await abandonStitchEvaluation({ ...task, metadata: { ...task.metadata, ...next.hookMetadata } }, promptDeps);
  });

  it('reads committed relevant content only, excluding secret filenames and untracked edits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stitch-committed-fixture-'));
    try {
      await execGit(['init'], dir);
      await writeFile(join(dir, 'GOALS.md'), 'Committed product goal');
      await writeFile(join(dir, 'credentials.json'), 'NEVER_READ');
      await writeFile(join(dir, 'private.md'), 'NEVER_READ');
      await execGit(['add', '.'], dir);
      await execGit(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'], dir);
      await writeFile(join(dir, 'GOALS.md'), 'Uncommitted prompt');
      await writeFile(join(dir, 'README.md'), 'Untracked prompt');
      const context = await collectStitchEvaluationContext(dir, snapshot.cohort);
      expect(context.files).toEqual([{ path: 'GOALS.md', content: 'Committed product goal' }]);
      expect(context.commit).toMatch(/^[a-f0-9]{40,64}$/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
