import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'portos-story-tasks-'));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, data: root } };
});

const { createCustomTask, deleteCustomTask, getCustomChallenge, listCustomChallenges, updateCustomTask } = await import('./customTasks.js');
const { CODE_ANIMATION_CUSTOM_TASK_ID_RE } = await import('../../lib/codeAnimation/benchmarkParams.js');
const { HTML_STORY_BASELINE, HTML_STORY_CUSTOM_ID_RE } = await import('../../lib/htmlStoryBench.js');

const file = join(root, 'html-story-tasks.json');
beforeEach(() => rm(file, { force: true }));
afterAll(() => rm(root, { recursive: true, force: true }));

describe('custom benchmark tasks', () => {
  it('saves, lists newest first, edits and removes tasks as story challenges', async () => {
    expect(await listCustomChallenges()).toEqual([]);
    const first = await createCustomTask({ title: 'Paper Boats', mode: 'fixed', durationSec: 45, brief: 'Boats cross a flooded street.' });
    const second = await createCustomTask({ title: 'Night Ferry', mode: 'director', durationSec: 90, brief: 'A ferry crosses once.' });
    expect(first).toMatchObject({ custom: true, mode: 'fixed', durationSec: 45, label: 'Paper Boats (45 s)', runLabel: 'Paper Boats', musicChoice: true });
    expect(first.id).toMatch(HTML_STORY_CUSTOM_ID_RE);
    expect(second.planInstructions).toContain('0.0–90.0 s');
    expect((await listCustomChallenges()).map((task) => task.runLabel)).toEqual(['Night Ferry', 'Paper Boats']);

    const edited = await updateCustomTask(first.id, { title: 'Paper Boats', mode: 'fixed', durationSec: 60, brief: 'Boats cross at dawn.' });
    expect(edited).toMatchObject({ id: first.id, durationSec: 60, brief: 'Boats cross at dawn.' });
    expect(await getCustomChallenge(first.id)).toEqual(edited);

    await deleteCustomTask(second.id);
    expect((await listCustomChallenges()).map((task) => task.id)).toEqual([first.id]);
    await expect(deleteCustomTask(second.id)).rejects.toMatchObject({ status: 404 });
    await expect(updateCustomTask(second.id, { title: 'x', mode: 'fixed', durationSec: 30, brief: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(await getCustomChallenge(HTML_STORY_BASELINE)).toBeNull();
  });

  it('keeps concurrent saves, and refuses to read an unparseable file as empty', async () => {
    await Promise.all(['A', 'B', 'C'].map((title) => createCustomTask({ title, mode: 'fixed', durationSec: 30, brief: title })));
    expect((await listCustomChallenges()).map((task) => task.runLabel).sort()).toEqual(['A', 'B', 'C']);

    await writeFile(file, '{ not json');
    await expect(listCustomChallenges()).rejects.toMatchObject({ status: 500 });
    await expect(createCustomTask({ title: 'D', mode: 'fixed', durationSec: 30, brief: 'D' })).rejects.toMatchObject({ status: 500 });
    expect(await readFile(file, 'utf8')).toBe('{ not json');
  });

  it('accepts the same custom ids in Code Animation schedules as the task store mints', () => {
    expect(CODE_ANIMATION_CUSTOM_TASK_ID_RE.source).toBe(HTML_STORY_CUSTOM_ID_RE.source);
  });
});
