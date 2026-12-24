/**
 * Runs the two universe bible tasks through the on-demand drain with the real handlers and the
 * real in-flight file, so a second Run is judged by what it would render or prompt for.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'universe-bible-runs-'));
const listUniverses = vi.hoisted(() => vi.fn());
const getUniverse = vi.hoisted(() => vi.fn());
const renderUniverseJobs = vi.hoisted(() => vi.fn());
const expandUniverseCharacter = vi.hoisted(() => vi.fn());

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));
vi.mock('../universeBuilder.js', () => ({ listUniverses, getUniverse }));
vi.mock('../universeBuilderRender.js', () => ({ renderUniverseJobs }));
vi.mock('../universeCharacterExpand.js', () => ({ expandUniverseCharacter }));
vi.mock('../universeCanonEntryExpand.js', () => ({ expandUniverseCanonEntry: vi.fn() }));

const { drainProgrammaticOnDemandRequests } = await import('./cosOnDemandRequests.js');
const { cosEvents } = await import('./cosEvents.js');

const emit = vi.spyOn(cosEvents, 'emit');
const cosDir = join(TEST_DATA_ROOT, 'cos');

/** One click on Run: a queued request, drained. Returns the outcome the page is told. */
async function clickRun(taskType, taskMetadata, pins = {}) {
  const id = `demand-${Math.random()}`;
  await drainProgrammaticOnDemandRequests({
    taskScheduleMod: { clearOnDemandRequest: async () => ({ id }), recordExecution: async () => {} },
    requests: [{ id, taskType }],
    schedule: { tasks: { [taskType]: { enabled: true, taskMetadata, ...pins } } },
    state: { config: { improvementEnabled: true } },
  });
  return emit.mock.calls.find(([event, payload]) => event === 'schedule:on-demand-handled' && payload.requestId === id)[1];
}

beforeEach(async () => {
  vi.clearAllMocks();
  rmSync(cosDir, { recursive: true, force: true });
  await mkdir(cosDir, { recursive: true });
  // Nothing ever finishes: no entry gains an image or a description between Runs.
  listUniverses.mockResolvedValue([{
    id: 'u1',
    name: 'Example Universe',
    characters: ['Alice', 'Bob', 'Cass', 'Dana'].map((name) => ({ id: name.toLowerCase(), name, imageRefs: [] })),
  }]);
  renderUniverseJobs.mockImplementation(async (_id, { canonSelection }) =>
    ({ runId: 'run-1', jobIds: [], promptCount: canonSelection.characters.length, mode: 'codex' }));
  expandUniverseCharacter.mockResolvedValue({ updatedFields: [] });
});

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

describe.each(['universe-bible-describe', 'universe-bible-images'])('%s on one chosen universe', (taskType) => {
  const run = () => clickRun(taskType, { universeId: 'gone', maxEntries: 2 });

  it('says that the universe was deleted, not that nothing is left to do', async () => {
    getUniverse.mockRejectedValue(Object.assign(new Error('Universe not found: gone'), { code: 'NOT_FOUND' }));
    expect(await run()).toMatchObject({ dispatched: false, reason: 'the chosen universe no longer exists. Choose another one on this task' });
  });

  it('reports a universe that could not be read', async () => {
    getUniverse.mockRejectedValue(new Error('connection refused'));
    expect(await run()).toMatchObject({ dispatched: false, reason: 'handler failed: connection refused' });
  });
});

describe('universe-bible-images', () => {
  const run = () => clickRun('universe-bible-images', { maxEntries: 2 });
  const rendered = () => renderUniverseJobs.mock.calls.map(([, { canonSelection }]) => canonSelection.characters);

  it('renders the next batch on a second Run, then says the rest already started', async () => {
    expect(await run()).toMatchObject({ dispatched: true });
    expect(await run()).toMatchObject({ dispatched: true });
    expect(rendered()).toEqual([['Alice', 'Bob'], ['Cass', 'Dana']]);

    expect(await run()).toMatchObject({
      dispatched: false,
      reason: '4 entries were started in the last 6 hours. Run again later, or render one from its universe page',
    });
    expect(renderUniverseJobs).toHaveBeenCalledTimes(2);
  });

  it('sends no AI model of the schedule row to the image backend', async () => {
    await clickRun('universe-bible-images', { maxEntries: 2 }, { providerId: 'example', model: 'example-llm' });
    expect(JSON.stringify(renderUniverseJobs.mock.calls)).not.toContain('example-llm');
  });

  it('gives overlapping Runs different batches', async () => {
    await Promise.all([run(), run()]);
    expect(rendered()).toEqual([['Alice', 'Bob'], ['Cass', 'Dana']]);
  });

  it('offers a batch again when none of it was queued', async () => {
    renderUniverseJobs.mockRejectedValueOnce(new Error('The media queue is full'));
    expect(await run()).toMatchObject({ dispatched: false, reason: 'handler failed: The media queue is full' });
    await run();
    expect(rendered()).toEqual([['Alice', 'Bob'], ['Alice', 'Bob']]);
  });

  it('does not offer a batch again when part of it was queued', async () => {
    renderUniverseJobs.mockRejectedValueOnce(Object.assign(new Error('Queued 1 of 2 renders'), { context: { admitted: 1, total: 2 } }));
    await run();
    await run();
    expect(rendered()).toEqual([['Alice', 'Bob'], ['Cass', 'Dana']]);
  });
});

describe('universe-bible-describe', () => {
  const run = () => clickRun('universe-bible-describe', { maxEntries: 2 });
  const prompted = () => expandUniverseCharacter.mock.calls.map(([, entryId]) => entryId);

  it('moves past entries the model declined to fill, then says the rest already started', async () => {
    await run();
    await run();
    expect(prompted()).toEqual(['alice', 'bob', 'cass', 'dana']);

    expect(await run()).toMatchObject({
      dispatched: false,
      reason: '4 entries were started in the last 6 hours. Run again later, or fill one in on its universe page',
    });
    expect(expandUniverseCharacter).toHaveBeenCalledTimes(4);
  });

  it('does not prompt twice for an entry when a second Run starts before the first ends', async () => {
    await Promise.all([run(), run()]);
    expect(prompted().sort()).toEqual(['alice', 'bob', 'cass', 'dana']);
  });

  it('offers a batch again when the provider failed every entry', async () => {
    expandUniverseCharacter.mockRejectedValueOnce(new Error('provider refused')).mockRejectedValueOnce(new Error('provider refused'));
    expect(await run()).toMatchObject({ dispatched: false, reason: expect.stringContaining('provider refused') });
    await run();
    expect(prompted()).toEqual(['alice', 'bob', 'alice', 'bob']);
  });
});
