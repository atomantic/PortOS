import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('brain-ask-erase-') });
});
vi.mock('../instanceIdentity.js', async () => (await import('../../lib/mockPathsDataRoot.js')).mockTestIdentity());
vi.mock('../instances.js', async () => (await import('../../lib/mockPathsDataRoot.js')).mockNoPeers());

import { cleanupTempDataRoots, savedRunSources, seedRuns } from '../../lib/mockPathsDataRoot.js';
import { PATHS } from '../../lib/fileUtils.js';
import {
  createAdminItem, createIdea, createInboxLog, createMemoryEntry, createPerson, createProject,
  deleteAdminItem, deleteIdea, deleteInboxLog, deleteMemoryEntry, deletePerson, deleteProject, updateIdea,
} from './brainStorage.js';
import { applyRemoteChanges } from './brainSync.js';
import { createGoal, deleteGoal } from '../identity/goals.js';
import { applyGoalsRemote } from '../dataSync/categories/goals.js';
import { __test, appendTurn, createConversation, getConversation, setPromoted } from '../askConversations.js';
import { initBrainAskErasure } from './brainAskSources.js';

beforeAll(() => initBrainAskErasure());
afterAll(cleanupTempDataRoots);

const source = (id) => ({ id, kind: id.split(':')[0], title: `Title of ${id}`, snippet: `Snippet of ${id}`, href: '/x' });

async function saveCitations(ids) {
  const { id } = await createConversation({ mode: 'ask' });
  await appendTurn(id, { role: 'assistant', content: 'Answer [1]', sources: ids.map(source) });
  await setPromoted(id, true);
  return id;
}

const sourcesOf = async (conversationId) => (await getConversation(conversationId)).turns[0].sources;
const erasedIds = async (conversationId) => (await sourcesOf(conversationId)).filter((s) => s.erased).map((s) => s.id);

const newRecords = async () => ({
  inbox: await createInboxLog({ capturedText: 'sample capture' }),
  idea: await createIdea({ title: 'Sample idea' }),
  project: await createProject({ name: 'Sample project', nextAction: 'sample step' }),
  goal: await createGoal({ title: 'Sample goal' }),
});

describe('Ask history erasure for deleted Brain records and goals', () => {
  it('blanks only the deleted records, in place, in a pinned conversation', async () => {
    const { inbox, idea, project, goal } = await newRecords();
    const deleted = [`brain-note:inbox:${inbox.id}`, `brain-note:idea:${idea.id}`, `brain-note:project:${project.id}`, `goal:${goal.id}`];
    // Same record id under another subkind must survive.
    const other = `brain-note:project:${idea.id}`;
    const conversationId = await saveCitations([...deleted, other]);

    await updateIdea(idea.id, { archived: true });
    expect(await erasedIds(conversationId)).toEqual([]);

    await deleteInboxLog(inbox.id);
    await deleteIdea(idea.id);
    await deleteProject(project.id);
    await deleteGoal(goal.id);

    await vi.waitFor(async () => expect(await erasedIds(conversationId)).toEqual(deleted));
    const sources = await sourcesOf(conversationId);
    expect(sources.map((s) => s.id)).toEqual([...deleted, other]);
    expect(sources[4]).toEqual(source(other));
    const raw = await readFile(__test.pathFor(conversationId), 'utf8');
    for (const id of deleted) expect(raw).not.toContain(`of ${id}`);
  });

  it('blanks records deleted on another machine, and leaves synced upserts alone', async () => {
    const { inbox, idea, project, goal } = await newRecords();
    const kept = await createIdea({ title: 'Kept idea' });
    const deleted = [`brain-note:inbox:${inbox.id}`, `brain-note:idea:${idea.id}`, `brain-note:project:${project.id}`, `goal:${goal.id}`];
    const conversationId = await saveCitations([...deleted, `brain-note:idea:${kept.id}`]);
    const later = new Date(Date.now() + 60_000).toISOString();

    await applyRemoteChanges([
      ...[['inbox', inbox.id], ['ideas', idea.id], ['projects', project.id]].map(([type, id]) => (
        { op: 'delete', type, id, record: { updatedAt: later }, originInstanceId: 'peer-instance' }
      )),
      { op: 'update', type: 'ideas', id: kept.id, record: { ...kept, title: 'Renamed', updatedAt: later }, originInstanceId: 'peer-instance' },
    ]);
    await applyGoalsRemote({ goals: [], goalTombstones: [{ id: goal.id, deletedAt: later }] });

    await vi.waitFor(async () => expect(await erasedIds(conversationId)).toEqual(deleted));
  });

  it('does not fail the delete when the erase fails, and logs no conversation text', async () => {
    const goal = await createGoal({ title: 'Unerasable goal' });
    const idea = await createIdea({ title: 'Unerasable idea' });
    const broken = await saveCitations([`goal:${goal.id}`]);
    const healthy = await saveCitations([`goal:${goal.id}`, `brain-note:idea:${idea.id}`]);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(__test.pathFor(broken), 'private words, not JSON');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(deleteGoal(goal.id)).resolves.toBe(true);
    await expect(deleteIdea(idea.id)).resolves.toBe(true);

    await vi.waitFor(async () => expect((await erasedIds(healthy)).length).toBe(2));
    await vi.waitFor(() => expect(errorLog.mock.calls.filter(([m]) => m.startsWith('❌ Ask source erase'))).toHaveLength(2));
    expect(errorLog.mock.calls.flat().join(' ')).not.toContain('private words');
    errorLog.mockRestore();
  });
});

describe('saved AI runs of deleted Brain records', () => {
  const OTHER = ['ask', 'digital-twin'];
  const seed = () => seedRuns(PATHS.runs, ['brain-brain-classifier', 'brain-brain-daily-digest', ...OTHER]);
  const purged = () => vi.waitFor(() => expect(savedRunSources(PATHS.runs)).toEqual(OTHER));
  const untouched = () => expect(savedRunSources(PATHS.runs)).toHaveLength(4);

  it.each([
    ['capture', () => createInboxLog({ capturedText: 'made-up capture' }), deleteInboxLog],
    ['person', () => createPerson({ name: 'Example Person' }), deletePerson],
    ['project', () => createProject({ name: 'Made-up project', nextAction: 'step' }), deleteProject],
    ['idea', () => createIdea({ title: 'Made-up idea' }), deleteIdea],
    ['admin item', () => createAdminItem({ title: 'Made-up chore' }), deleteAdminItem],
    ['memory', () => createMemoryEntry({ title: 'Made-up memory', content: 'words' }), deleteMemoryEntry],
  ])('purges every Brain run when a %s is deleted', async (kind, create, remove) => {
    const record = await create();
    seed();
    await remove(record.id);
    await purged();
  });

  it('purges for a delete from another machine, not for synced upserts or an archive', async () => {
    const idea = await createIdea({ title: 'Synced idea' });
    const later = new Date(Date.now() + 60_000).toISOString();
    seed();
    await updateIdea(idea.id, { archived: true });
    await applyRemoteChanges([{ op: 'update', type: 'ideas', id: idea.id, record: { ...idea, title: 'Renamed', updatedAt: later }, originInstanceId: 'peer-instance' }]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    untouched();

    const newer = new Date(Date.now() + 120_000).toISOString();
    await applyRemoteChanges([{ op: 'delete', type: 'ideas', id: idea.id, record: { updatedAt: newer }, originInstanceId: 'peer-instance' }]);
    await purged();
  });

  it('keeps the delete when the purge fails, and logs only the error code', async () => {
    const idea = await createIdea({ title: 'Made-up idea' });
    // A file where the runs folder should be: listing it fails.
    await rm(PATHS.runs, { recursive: true, force: true });
    await writeFile(PATHS.runs, 'not a folder');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(deleteIdea(idea.id)).resolves.toBe(true);
    await vi.waitFor(() => expect(errorLog).toHaveBeenCalledWith('❌ Run purge failed after a Brain delete: ENOTDIR'));

    errorLog.mockRestore();
    await rm(PATHS.runs, { force: true });
  });
});
