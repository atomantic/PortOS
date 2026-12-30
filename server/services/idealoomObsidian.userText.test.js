/**
 * What an export does to the text a user added to an IdeaLoom note, over the real
 * list store and vault adapter with a scratch vault folder.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('idealoom-user-text-') }));

import * as lists from './idealoomLists.js';
import { exportToObsidian, importFromObsidian, parseIdeaLoomMarkdown } from './idealoomObsidian.js';
import { addVault } from './obsidian.js';

const LIST_ID = 'f1c2d3e4-5678-4abc-9def-0123456789ab';
const NOTE = `---
# how this list came to be
id: ${LIST_ID}
aliases:
  - Yard ideas
  - "Back yard: ideas"
title: Garden plans
category: home
status: draft
created: 2026-08-29T10:00:00.000Z
tags: [garden, idea-loom, "2027"]
modified: 2026-08-29T11:00:00.000Z
project: Garden
---

See also [[Tool shed]].

# What should we grow?

## Ideas
1. Tomatoes
`;

const vaultPath = join(lazyTempDataRoot('idealoom-user-text-vault-'), 'vault');
const inVault = (notePath) => join(vaultPath, notePath);

beforeAll(async () => {
  await mkdir(inVault('Idea Loom'), { recursive: true });
  const vault = await addVault({ name: 'Example Vault', path: vaultPath });
  await lists.updateSettings({ enabled: true, obsidianVaultId: vault.id });
});

afterAll(cleanupTempDataRoots);

describe('exporting over a note the user added to', () => {
  it('keeps other properties, other tags and the text above the prompt', async () => {
    const notePath = 'Idea Loom/garden.md';
    await writeFile(inVault(notePath), NOTE);
    expect(await importFromObsidian()).toMatchObject({ imported: 1 });
    await lists.updateList(LIST_ID, { ideas: ['Tomatoes', 'Beans'] });

    expect(await exportToObsidian({ listId: LIST_ID })).toMatchObject({ exported: 1 });

    const list = await lists.getList(LIST_ID);
    const exported = await readFile(inVault(notePath), 'utf8');
    expect(exported).toBe(`---
id: "${LIST_ID}"
title: "Garden plans"
category: "home"
status: "draft"
created: "2026-08-29T10:00:00.000Z"
modified: "${list.updatedAt}"
# how this list came to be
aliases:
  - Yard ideas
  - "Back yard: ideas"
project: Garden
tags:
  - "idea-loom"
  - "garden"
  - "2027"
---

See also [[Tool shed]].

# What should we grow?

## Ideas
1. Tomatoes
2. Beans
`);
    const { prompt, title, category, status, ideas, createdAt, updatedAt } = list;
    expect(parseIdeaLoomMarkdown(exported)).toMatchObject({
      ok: true, list: { id: LIST_ID, prompt, title, category, status, ideas, createdAt, updatedAt },
    });

    const longAgo = new Date('2026-01-01T00:00:00.000Z');
    await utimes(inVault(notePath), longAgo, longAgo);
    const again = await exportToObsidian({ listId: LIST_ID });
    expect(again.details.skipped).toEqual([expect.objectContaining({ reason: 'unchanged' })]);
    expect((await stat(inVault(notePath))).mtime).toEqual(longAgo);
  });

  it('reports a conflict when a list edited during its export is then changed in Obsidian', async () => {
    const list = await lists.createList({ prompt: 'What to pack?', title: 'Trip', category: 'travel', status: 'draft', ideas: ['Map'] });
    // The edit lands after the export read the lists and before it wrote the note.
    const store = lists.ideaLoomListStore();
    const { loadAll } = store;
    const read = vi.spyOn(store, 'loadAll').mockImplementationOnce(async () => {
      const stored = (await loadAll()).filter(({ id }) => id === list.id);
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      await lists.updateList(list.id, { ideas: ['Map', 'Tent'] });
      return stored;
    });
    const { details } = await exportToObsidian({ listId: list.id });
    read.mockRestore();
    const note = inVault(details.exported[0].notePath);
    await writeFile(note, `${await readFile(note, 'utf8')}2. Boots\n`);

    expect(await importFromObsidian()).toMatchObject({ conflicted: 1 });
    expect((await lists.getList(list.id)).ideas).toEqual(['Map', 'Tent']);
  });

  it('writes a new note with only what PortOS knows', async () => {
    const list = await lists.createList({ prompt: 'What next?', title: 'Next', category: 'work', status: 'draft', ideas: ['Rest'] });

    const { details } = await exportToObsidian({ listId: list.id });

    expect(await readFile(inVault(details.exported[0].notePath), 'utf8')).toBe(`---
id: "${list.id}"
title: "Next"
category: "work"
status: "draft"
created: "${list.createdAt}"
modified: "${list.updatedAt}"
tags:
  - "idea-loom"
---
# What next?

## Ideas
1. Rest
`);
  });
});

describe('concurrent import protection against local edits, deletes, and overlapping imports', () => {
  it('returns conflict instead of overwriting a local edit that lands while an import is paused', async () => {
    const list = await lists.createList({ prompt: 'Paused edit?', title: 'Edit Race', category: 'work', status: 'draft', ideas: ['Initial'] });
    const { details } = await exportToObsidian({ listId: list.id });
    const notePath = details.exported[0].notePath;
    await writeFile(inVault(notePath), `${await readFile(inVault(notePath), 'utf8')}2. Vault change\n`);

    const store = lists.ideaLoomListStore();
    const { saveTypeIndex } = store;
    let pauseReady;
    const paused = new Promise((resolve) => { pauseReady = resolve; });
    let releaseImport;
    const resume = new Promise((resolve) => { releaseImport = resolve; });

    const spy = vi.spyOn(store, 'saveTypeIndex').mockImplementationOnce(async (...args) => {
      pauseReady();
      await resume;
      return saveTypeIndex(...args);
    });

    const importPromise = importFromObsidian();
    await paused;
    await lists.updateList(list.id, { ideas: ['Initial', 'Local user edit'] });
    releaseImport();

    const result = await importPromise;
    spy.mockRestore();

    expect(result.counts.imported).toBe(0);
    expect(result.details.conflicted).toContainEqual(expect.objectContaining({ id: list.id, reason: 'record-changed' }));
    expect((await lists.getList(list.id))?.ideas).toEqual(['Initial', 'Local user edit']);
  });

  it('returns conflict instead of resurrecting a list deleted while an import is paused', async () => {
    const list = await lists.createList({ prompt: 'Paused delete?', title: 'Delete Race', category: 'work', status: 'draft', ideas: ['Initial'] });
    const { details } = await exportToObsidian({ listId: list.id });
    const notePath = details.exported[0].notePath;
    await writeFile(inVault(notePath), `${await readFile(inVault(notePath), 'utf8')}2. Vault change\n`);

    const store = lists.ideaLoomListStore();
    const { saveTypeIndex } = store;
    let pauseReady;
    const paused = new Promise((resolve) => { pauseReady = resolve; });
    let releaseImport;
    const resume = new Promise((resolve) => { releaseImport = resolve; });

    const spy = vi.spyOn(store, 'saveTypeIndex').mockImplementationOnce(async (...args) => {
      pauseReady();
      await resume;
      return saveTypeIndex(...args);
    });

    const importPromise = importFromObsidian();
    await paused;
    expect(await lists.deleteList(list.id)).toBe(true);
    releaseImport();

    const result = await importPromise;
    spy.mockRestore();

    expect(result.counts.imported).toBe(0);
    expect(result.details.conflicted).toContainEqual(expect.objectContaining({ id: list.id, reason: 'record-deleted' }));
    expect(await lists.getList(list.id)).toBeNull();
  });

  it('resolves overlapping imports of the same note with one import and one conflict without blind overwrite', async () => {
    const overlapId = 'a2b3c4d5-6789-4abc-9def-0123456789cd';
    const notePath = 'Idea Loom/overlap.md';
    await writeFile(inVault(notePath), NOTE.replace(LIST_ID, overlapId).replace('Garden plans', 'Overlap plans'));

    const store = lists.ideaLoomListStore();
    const { loadOne } = store;
    let seenReads = 0;
    let releaseBoth;
    const barrier = new Promise((resolve) => { releaseBoth = resolve; });

    const spy = vi.spyOn(store, 'loadOne').mockImplementation(async (id) => {
      const record = await loadOne(id);
      if (id === overlapId && seenReads < 2) {
        seenReads += 1;
        if (seenReads === 2) releaseBoth();
        await barrier;
      }
      return record;
    });

    const [first, second] = await Promise.all([importFromObsidian(), importFromObsidian()]);
    spy.mockRestore();

    const importedForId = [first, second].filter((res) => res.details.imported.some((entry) => entry.id === overlapId));
    const conflictedForId = [first, second].filter((res) => res.details.conflicted.some((entry) => entry.id === overlapId));
    expect(importedForId).toHaveLength(1);
    expect(conflictedForId).toHaveLength(1);
    expect((await lists.getList(overlapId))?.title).toBe('Overlap plans');
  });
});
