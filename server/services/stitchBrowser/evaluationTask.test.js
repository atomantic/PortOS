import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execGit } from '../../lib/execGit.js';
import { abandonStitchEvaluation, buildTaskInput, hasPreparedStitchEvaluation, collectStitchEvaluationContext, prepareStitchEvaluationPrompt, releaseStitchEvaluationPrompt, releaseDeadStitchEvaluationPrompt, processTaskOutput, isTaskOutputPayload } from './evaluationTask.js';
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
const rationale = 'Existing goal documentation is clear; fix one example';
const payload = { decisions: [[1, 2, rationale]] };
const canonicalPayload = { decisions: [{ workspaceId: 'workspace', insightId: 'insight', assessmentId: 'rank-two', rationale }] };
const app = { id: 'test-app', repoPath: '/synthetic/repo' };

describe('Stitch scheduled task input and output boundary', () => {
  it('registers one programmatic task; screens one complete cohort and accepts its exact payload once', async () => {
    expect(isProgrammaticIoTaskType(STITCH_EVALUATION_TASK_TYPE)).toBe(true);
    expect(await getTaskInputHook(STITCH_EVALUATION_TASK_TYPE)).toBe(buildTaskInput);
    expect(await getTaskOutputHook(STITCH_EVALUATION_TASK_TYPE)).toBe(processTaskOutput);
    const screen = vi.fn(async () => ({ ok: true, safe: true }));
    const collect = vi.fn(async () => ({ commit, files: [{ path: 'GOALS.md', content: 'Keep documentation concise' }], omitted: 0 }));
    const prepare = vi.fn(async () => snapshot);
    expect(hasPreparedStitchEvaluation('another-app')).toBe(false);
    const input = await buildTaskInput({ app }, { prepare, screen, collect });
    expect(hasPreparedStitchEvaluation('another-app')).toBe(true);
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
    expect(hasPreparedStitchEvaluation('another-app')).toBe(false);
    expect(execute).toHaveBeenCalledExactlyOnceWith(snapshot, canonicalPayload, { contextStillCurrent: expect.any(Function) });
    expect(await processTaskOutput(output, deps)).toMatchObject({ accepted: false });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('maps an entire 60-insight, 180-option cohort across workspaces with compact explicit rows', async () => {
    const large = {
      ...snapshot,
      loops: Array.from({ length: 3 }, (_, i) => ({ workspaceId: `workspace-${i}`, loopId: `loop-${i}`, loopName: `Loop ${i}` })),
      cohort: Array.from({ length: 60 }, (_, i) => ({
        workspaceId: `workspace-${i % 3}`, insightId: `insight-${i}`, loopId: `loop-${i % 3}`, loopName: `Loop ${i % 3}`,
        insightTitle: `Improve component ${i}`, description: 'Actual insight context '.repeat(14),
        assessments: Array.from({ length: 3 }, (_, index) => ({
          itemId: `assessment-${i}-${index}`, rank: index + 1, selectable: i !== 59, solutionTitle: `Candidate ${i}-${index}`,
          summary: 'Specific implementation summary '.repeat(20), specSha256: 'a'.repeat(64),
          axes: { risk: { level: index === 2 ? 'HIGH' : 'LOW', justification: 'Observed engineering risk' } },
        })),
      })),
    };
    const input = await buildTaskInput({ app }, { prepare: async () => large, screen: async () => ({ ok: true, safe: true }),
      collect: async () => ({ commit, files: [], omitted: 0 }) });
    const task = { id: 'large-task', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    const deps = { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
    const prompt = await prepareStitchEvaluationPrompt(task, deps);
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf('): {') + 3));
    expect(prompt).toContain('ALL 60 insights');
    expect(data.insights).toHaveLength(60);
    expect(data.insights[59]).toMatchObject({ insightHandle: 60, workspaceId: 'workspace-2', assessments: [
      expect.objectContaining({ choiceHandle: 178, selectable: false }), expect.objectContaining({ choiceHandle: 179 }), expect.objectContaining({ choiceHandle: 180 }),
    ] });
    expect(data.insights[0]).not.toHaveProperty('insightId');
    expect(data.insights[0].assessments[0]).not.toHaveProperty('itemId');
    expect(data.insights[0].assessments[0]).toMatchObject({ summary: large.cohort[0].assessments[0].summary, axes: large.cohort[0].assessments[0].axes });
    expect(data.insights[0].assessments[0]).not.toHaveProperty('specSha256');
    expect(large.cohort[0].assessments[0].specSha256).toBe('a'.repeat(64));
    const decisions = large.cohort.map((_, i) => i === 59 ? [i + 1, 0]
      : i === 0 ? [i + 1, 3, 'Solves the root design defect; higher refactoring risk is justified.']
        : i === 1 ? [i + 1, 0, 'Feature already exists in repository.']
          : [i + 1, i * 3 + 1]);
    const compact = { decisions };
    expect(isTaskOutputPayload(compact)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(1000);
    const execute = vi.fn(async () => true);
    expect(await processTaskOutput({ appId: app.id, task, success: true, payload: compact }, { ...deps, execute })).toMatchObject({
      accepted: true, summary: expect.stringContaining('57 default, 1 alternative, 1 skipped, 1 ineligible'),
    });
    const delivered = execute.mock.calls[0][1].decisions;
    expect(delivered).toHaveLength(60);
    expect(delivered[0]).toEqual({ workspaceId: 'workspace-0', insightId: 'insight-0', assessmentId: 'assessment-0-2', rationale: decisions[0][2] });
    expect(delivered[1]).toEqual({ workspaceId: 'workspace-1', insightId: 'insight-1', assessmentId: null, rationale: decisions[1][2] });
    expect(delivered[58]).toEqual({ workspaceId: 'workspace-1', insightId: 'insight-58', assessmentId: 'assessment-58-0', rationale: expect.stringMatching(/^Server note:/) });
    expect(delivered[59]).toMatchObject({ workspaceId: 'workspace-2', insightId: 'insight-59', assessmentId: null });
  });

  it('returns a whole-app invalid verdict for 22 of 50 otherwise valid compact decisions', async () => {
    const large = { ...snapshot, cohort: Array.from({ length: 50 }, (_, i) => ({
      ...snapshot.cohort[0], insightId: `insight-${i}`,
      assessments: snapshot.cohort[0].assessments.map(option => ({ ...option, itemId: `${option.itemId}-${i}` })),
    })) };
    const input = await buildTaskInput({ app }, { prepare: async () => large, screen: async () => ({ ok: true, safe: true }),
      collect: async () => ({ commit, files: [], omitted: 0 }) });
    const task = { id: 'partial-task', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    const deps = { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
    await prepareStitchEvaluationPrompt(task, deps);
    const partial = { decisions: Array.from({ length: 22 }, (_, i) => [i + 1, i * 2 + 1]) };
    expect(isTaskOutputPayload(partial)).toBe(true);
    const execute = vi.fn();
    expect(await processTaskOutput({ appId: app.id, task, success: true, payload: partial }, { ...deps, execute })).toMatchObject({ accepted: false, reason: 'stitch-evaluation-invalid-decision' });
    expect(deps.report).toHaveBeenCalledExactlyOnceWith(large.grant, 'invalid', expect.any(String));
    expect(execute).not.toHaveBeenCalled();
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
    expect(await buildTaskInput({ app }, { prepare: async () => unranked, screen, collect, record: report })).toMatchObject({ skip: { reason: 'stitch-evaluation-no-selectable-options', detail: expect.stringContaining('Recommendation ranks were missing or ambiguous for 1 insight') } });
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
      payload: { decisions: [[1, 999, rationale]] } }, { execute, report })).toMatchObject({ accepted: false });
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

  it('releases only the unlaunched prompt claim without consuming its preparation, then expires an abandoned queue row', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const deps = { prepare: async () => snapshot, screen: async () => ({ ok: true, safe: true }), collect: async () => ({ commit, files: [], omitted: 0 }) };
      const promptDeps = { validateGrant: async () => {}, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
      const input = await buildTaskInput({ app }, deps);
      const task = { id: 'cas-lost', metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
      await prepareStitchEvaluationPrompt(task, { ...promptDeps, claimId: 'old-dispatch' });
      expect(releaseStitchEvaluationPrompt({ ...task, id: 'other-task' }, 'old-dispatch')).toBe(false);
      expect(releaseStitchEvaluationPrompt(task, 'wrong-dispatch')).toBe(false);
      expect(releaseStitchEvaluationPrompt(task, 'old-dispatch')).toBe(true);
      expect(promptDeps.report).not.toHaveBeenCalled();
      expect(await processTaskOutput({ appId: app.id, task, success: true, payload }, promptDeps)).toMatchObject({ accepted: false });

      // A genuine first successful dispatch can still use the same preparation.
      await prepareStitchEvaluationPrompt(task, { ...promptDeps, claimId: 'new-dispatch' });
      expect(releaseStitchEvaluationPrompt(task, 'old-dispatch')).toBe(false);
      clock.mockReturnValue(now + 60 * 60_000);
      expect(await buildTaskInput({ app }, deps)).toMatchObject({ skip: { reason: 'stitch-evaluation-already-prepared' } });
      expect(releaseStitchEvaluationPrompt(task, 'new-dispatch')).toBe(true);

      // The original queue row was deleted, so its unclaimed TTL frees the app.
      const next = await buildTaskInput({ app }, deps);
      expect(next.hookMetadata.stitchEvaluationId).not.toBe(task.metadata.stitchEvaluationId);
      const newTask = { ...task, metadata: { ...task.metadata, ...next.hookMetadata } };
      await prepareStitchEvaluationPrompt(newTask, { ...promptDeps, claimId: 'third-dispatch' });
      expect(releaseStitchEvaluationPrompt(task, 'third-dispatch')).toBe(false);
      const deadAgent = { id: 'third-dispatch', taskId: newTask.id, metadata: { taskAnalysisType: STITCH_EVALUATION_TASK_TYPE, taskApp: app.id } };
      expect(releaseDeadStitchEvaluationPrompt({ ...deadAgent, id: 'old-dispatch' })).toBe(false);
      expect(releaseDeadStitchEvaluationPrompt({ ...deadAgent, metadata: { ...deadAgent.metadata, taskApp: 'other-app' } })).toBe(false);
      expect(releaseDeadStitchEvaluationPrompt(deadAgent)).toBe(true);
      expect(releaseStitchEvaluationPrompt(newTask, 'third-dispatch')).toBe(false);
      expect(promptDeps.report).not.toHaveBeenCalled();
      await abandonStitchEvaluation(newTask, promptDeps);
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
