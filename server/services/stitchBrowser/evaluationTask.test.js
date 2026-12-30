import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execGit } from '../../lib/execGit.js';
import { buildTaskInput, collectStitchEvaluationContext, processTaskOutput } from './evaluationTask.js';
import { getTaskInputHook, getTaskOutputHook, isProgrammaticIoTaskType } from '../taskTypeHooks.js';
import { STITCH_EVALUATION_TASK_TYPE } from '../../lib/stitchEvaluationTypes.js';

const commit = 'a'.repeat(40);
const snapshot = {
  grant: { appId: 'test-app', mode: 'evaluate' },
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
    expect(prepare).toHaveBeenCalledExactlyOnceWith(app.id);
    expect(screen).toHaveBeenCalledTimes(1);
    expect(screen.mock.calls[0][0]).toMatchObject({ source: 'stitch-recommendation', policy: { classifierMode: 'required' } });
    expect(collect).toHaveBeenCalledExactlyOnceWith(app.repoPath, snapshot.cohort);
    const task = { metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    const execute = vi.fn(async () => true);
    const deps = { execute, appLookup: async () => app, git: async () => ({ stdout: commit }), report: vi.fn() };
    const output = { appId: app.id, task, success: true, payload };
    expect(await processTaskOutput(output, deps)).toMatchObject({ accepted: true, summary: expect.stringContaining('0 default, 1 alternative, 0 skipped') });
    expect(execute).toHaveBeenCalledExactlyOnceWith(snapshot, payload, { contextStillCurrent: expect.any(Function) });
    expect(await processTaskOutput(output, deps)).toMatchObject({ accepted: false });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('holds incomplete or malicious decisions, records invalid, never dispatches', async () => {
    const input = await buildTaskInput({ app }, { prepare: async () => snapshot,
      screen: async () => ({ ok: true, safe: true }), collect: async () => ({ commit, files: [], omitted: 0 }) });
    const task = { metadata: { analysisType: STITCH_EVALUATION_TASK_TYPE, app: app.id, ...input.hookMetadata } };
    const execute = vi.fn();
    const report = vi.fn();
    expect(await processTaskOutput({ appId: app.id, task, success: true,
      payload: { decisions: [{ ...payload.decisions[0], assessmentId: 'unknown' }] } }, { execute, report })).toMatchObject({ accepted: false });
    expect(report).toHaveBeenCalledWith(snapshot.grant, 'invalid', expect.any(String));
    expect(execute).not.toHaveBeenCalled();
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
