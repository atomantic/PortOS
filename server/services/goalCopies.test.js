import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-goal-copies-' });
vi.mock('../lib/fileUtils.js', async (original) => new Proxy(makeProxy(await original()), {
  get: (target, key) => key === 'dataPath' ? (...parts) => join(tempRoot, ...parts) : target[key],
}));
vi.mock('./instanceIdentity.js', () => ({ getInstanceId: async () => 'instance-a', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('./askConversations.js', () => ({ eraseSourceIds: async () => 0 }));
vi.mock('./meatspace/meatspaceCalendar.js', () => ({ getActivities: async () => [] }));

const { deleteGoal } = await import('./identity/goals.js');
const { applyGoalsRemote } = await import('./dataSync/categories/goals.js');
const { PATHS } = await import('../lib/fileUtils.js');

const goalsFile = join(PATHS.digitalTwin, 'goals.json');
const checkinsFile = join(PATHS.data, 'telegram', 'checkins.json');
const scorecardFile = join(PATHS.data, 'insights', 'goal-scorecard.json');
const rulesFile = join(PATHS.data, 'insights', 'goal-scorecard-rules.json');

const put = async (file, value) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const read = async (file) => JSON.parse(await readFile(file, 'utf8'));
const goal = (id) => ({ id, title: `Made-up ${id}`, status: 'active', parentId: null, updatedAt: '2026-01-01T00:00:00.000Z' });

beforeEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
  await put(goalsFile, { goals: [goal('goal-a'), goal('goal-b')], updatedAt: '2026-01-01T00:00:00.000Z' });
  await put(checkinsFile, { checkins: ['goal-a', 'goal-b'].map((goalId) => ({ id: goalId, goalId, response: `About ${goalId}` })) });
  await chmod(checkinsFile, 0o644);
  await put(scorecardFile, {
    goals: [{ id: 'goal-a', title: 'Made-up goal-a' }, { id: 'goal-b', title: 'Made-up goal-b' }],
    narrative: 'About goal-a', narrativeGeneratedAt: '2026-01-02T00:00:00.000Z', narrativeModel: 'example-model',
  });
  await put(rulesFile, { 'goal-a': { keywords: ['made-up a'] }, 'goal-b': { keywords: ['made-up b'] } });
  for (const source of ['goal-scorecard', 'goal-check-in', 'other-source']) {
    await put(join(PATHS.runs, `run-${source}`, 'metadata.json'), { id: `run-${source}`, source });
  }
});
afterEach(() => vi.restoreAllMocks());
afterAll(cleanup);

const paths = {
  'deleted here': () => deleteGoal('goal-a'),
  'deleted on another machine': () => applyGoalsRemote({
    goals: [], goalTombstones: [{ id: 'goal-a', deletedAt: '2026-01-05T00:00:00.000Z' }],
  }),
};

describe.each(Object.entries(paths))('copies of a goal %s', (_name, remove) => {
  it('leaves only other goals in the log and scorecard, and no goal-* run', async () => {
    await remove();

    expect((await read(checkinsFile)).checkins.map((c) => c.goalId)).toEqual(['goal-b']);
    if (process.platform !== 'win32') expect((await stat(checkinsFile)).mode & 0o777).toBe(0o600);
    expect(await read(scorecardFile)).toMatchObject({
      goals: [{ id: 'goal-b' }], narrative: null, narrativeGeneratedAt: null, narrativeModel: null,
    });
    expect(await readdir(PATHS.runs)).toEqual(['run-other-source']);
    expect(await read(rulesFile)).toEqual({ 'goal-b': { keywords: ['made-up b'] } });
  });
});

describe('a goal cleanup that fails', () => {
  it('keeps the delete, leaves the unreadable log as it is and logs no goal text', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await put(checkinsFile, 'not json');
    await put(scorecardFile, 'not json');

    await expect(deleteGoal('goal-a')).resolves.toBe(true);

    expect(await readFile(checkinsFile, 'utf8')).toBe('not json');
    expect(existsSync(join(PATHS.runs, 'run-goal-scorecard'))).toBe(false);
    const logged = error.mock.calls.flat().join('\n');
    expect(logged).toContain('cleanup failed for scorecard');
    expect(logged).not.toContain('Made-up');
  });
});
