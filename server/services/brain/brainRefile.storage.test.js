// Moving a filed capture through `fixClassification` against the real record
// store: what the user changed on the old record must reach the new one (#26258).
import { writeFile } from 'node:fs/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('brain-refile-'),
}));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => 'local-instance' }));

import { captureThought, fixClassification } from './brain.js';
import * as storage from './brainStorage.js';

afterAll(cleanupTempDataRoots);

const DUE = '2026-03-04T00:00:00.000Z';
const DESTINATIONS = ['people', 'projects', 'ideas', 'admin', 'memories'];
const TEXT_KEY = { people: 'context', projects: 'notes', ideas: 'notes', admin: 'notes', memories: 'content' };
const TITLE_KEY = { people: 'name', projects: 'name', ideas: 'title', admin: 'title', memories: 'title' };
const get = {
  people: storage.getPersonById,
  projects: storage.getProjectById,
  ideas: storage.getIdeaById,
  admin: storage.getAdminById,
  memories: storage.getMemoryEntryById,
  links: storage.getLinkById,
};
const update = {
  people: storage.updatePerson,
  projects: storage.updateProject,
  ideas: storage.updateIdea,
  admin: storage.updateAdminItem,
  memories: storage.updateMemoryEntry,
};

const inboxFor = (destination, record, { extracted, capturedText = 'Example capture', created } = {}) => storage.createInboxLog({
  capturedText,
  status: 'filed',
  ...(extracted && { classification: { destination, title: 'Example capture', extracted } }),
  filed: { destination, destinationId: record.id, ...(created !== undefined && { created }) },
});

// File a capture the way the service does, by moving a source-less entry, so the
// record under test is exactly what filing `extracted` creates.
const fileCapture = async (destination, extracted) => {
  const entry = await storage.createInboxLog({
    capturedText: 'Example capture',
    status: 'filed',
    classification: { destination, title: 'Example capture', extracted },
    filed: {},
  });
  const { newRecord } = await fixClassification(entry.id, destination);
  return { entry, record: newRecord };
};

const content = ({ id, createdAt, updatedAt, originInstanceId, ...fields }) => fields;

const CAPTURED = {
  people: { name: 'Example', context: 'captured text', followUps: ['call'], tags: ['a'] },
  projects: { name: 'Example', nextAction: 'captured step', notes: 'captured text', tags: ['a'] },
  ideas: { title: 'Example', oneLiner: 'captured line', notes: 'captured text', tags: ['a'] },
  admin: { title: 'Example', dueDate: DUE, nextAction: 'captured step', notes: 'captured text' },
  memories: { title: 'Example', content: 'captured text', mood: 'calm', tags: ['a'] },
};
const PAIRS = DESTINATIONS.flatMap(from => DESTINATIONS.map(to => [from, to]));

describe('moving a filed capture (#26258)', () => {
  it.each(PAIRS)('%s -> %s keeps the text, title and tags edited after filing', async (from, to) => {
    const { entry, record } = await fileCapture(from, CAPTURED[from]);
    await update[from](record.id, {
      [TITLE_KEY[from]]: 'Renamed',
      [TEXT_KEY[from]]: 'typed afterwards',
      ...(from !== 'admin' && { tags: ['mine'] }),
    });

    const { newRecord } = await fixClassification(entry.id, to);

    const stored = await get[to](newRecord.id);
    expect(stored[TITLE_KEY[to]]).toBe('Renamed');
    expect(stored[TEXT_KEY[to]].split('\n')[0]).toBe('typed afterwards');
    if (from !== 'admin') {
      if (to === 'admin') expect(stored.notes).toContain('Tags: mine');
      else expect(stored.tags).toEqual(['mine']);
    }
  });

  it.each(PAIRS)('%s -> %s moves an unedited record as the captured fields alone would', async (from, to) => {
    const { entry } = await fileCapture(from, CAPTURED[from]);
    const bare = await storage.createInboxLog({
      capturedText: 'Example capture',
      status: 'filed',
      classification: { destination: from, title: 'Example capture', extracted: CAPTURED[from] },
      filed: {},
    });

    const { newRecord } = await fixClassification(entry.id, to);
    const { newRecord: fromCapture } = await fixClassification(bare.id, to);

    expect(content(newRecord)).toEqual(content(fromCapture));
  });

  it('adds text the destination has no field for as lines, and leaves status behind', async () => {
    const { entry, record } = await fileCapture('ideas', CAPTURED.ideas);
    await storage.updateIdea(record.id, { status: 'done', oneLiner: 'sharper line' });

    const { newRecord } = await fixClassification(entry.id, 'projects');

    expect(newRecord.notes).toBe('captured text\nOne-liner: sharper line');
    expect(newRecord.status).toBe('active');
  });

  it('keeps a cleared field cleared', async () => {
    const { entry, record } = await fileCapture('admin', CAPTURED.admin);
    await storage.updateAdminItem(record.id, { notes: '', dueDate: null, nextAction: null });

    const { newRecord } = await fixClassification(entry.id, 'admin');

    expect(newRecord).toMatchObject({ notes: '', dueDate: null, nextAction: null });
  });

  it('lets updatedFields win over the edited record', async () => {
    const { entry, record } = await fileCapture('ideas', CAPTURED.ideas);
    await storage.updateIdea(record.id, { title: 'Renamed', notes: 'typed afterwards' });

    const { newRecord } = await fixClassification(entry.id, 'projects', { notes: 'from the request' });

    expect(newRecord).toMatchObject({ name: 'Renamed', notes: 'from the request' });
  });

  it('passes on the title, description, note and tags of a bookmark before deleting it', async () => {
    const link = await storage.createLink({
      url: 'https://example.com/page', title: 'My page', description: 'what it is', note: 'why', tags: ['t'],
    });
    const entry = await inboxFor('links', link, { capturedText: 'https://example.com/page', created: true });

    const { newRecord } = await fixClassification(entry.id, 'projects');

    expect(newRecord).toMatchObject({
      name: 'My page', notes: 'what it is\nNote: why\nhttps://example.com/page', tags: ['t'],
    });
    expect(await storage.getLinkById(link.id)).toBeNull();
  });

  it('adds nothing for a bookmark left as the capture created it', async () => {
    const link = await storage.createLink({
      url: 'https://example.com/plain', title: 'example.com', description: '', note: '', tags: [],
    });
    const entry = await inboxFor('links', link, { capturedText: 'example.com/plain', created: true });

    const { newRecord } = await fixClassification(entry.id, 'memories');

    expect(newRecord).toMatchObject({ title: 'example.com/plain', content: '', tags: [] });
  });

  it('uses the captured fields when the old record is deleted or archived', async () => {
    for (const remove of [(id) => storage.deleteIdea(id), (id) => storage.updateIdea(id, { notes: 'x', archived: true })]) {
      const { entry, record } = await fileCapture('ideas', CAPTURED.ideas);
      await remove(record.id);

      const { newRecord } = await fixClassification(entry.id, 'projects');

      expect(newRecord.notes).toBe('captured text');
    }
  });

  it('fails the move and files nothing when the old record cannot be read', async () => {
    const { entry, record } = await fileCapture('ideas', CAPTURED.ideas);
    const store = storage.brainCollectionStores().find((s) => s.type === 'ideas');
    await writeFile(store.recordPath(record.id), '{not json');
    const before = (await storage.getProjects()).length;

    await expect(fixClassification(entry.id, 'projects')).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });

    expect(await storage.getProjects()).toHaveLength(before);
    expect((await storage.getInboxLogById(entry.id)).filed.destinationId).toBe(record.id);
  });
});

describe('capturing a URL that is already saved', () => {
  it('adds the new note below the one the bookmark has, once', async () => {
    const url = 'https://example.com/again';
    for (const note of ['first reason', 'second reason', 'second reason']) await captureThought(url, undefined, undefined, { note });
    expect((await storage.getLinkByUrl(url)).note).toBe('first reason\n\nsecond reason');
  });
});
