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
    const listIds = vi.spyOn(store, 'listIds').mockResolvedValueOnce([list.id]);
    const { loadOne } = store;
    const read = vi.spyOn(store, 'loadOne').mockImplementationOnce(async (id) => {
      const stored = await loadOne(id);
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      await lists.updateList(id, { ideas: ['Map', 'Tent'] });
      return stored;
    });
    const { details } = await exportToObsidian({ listId: list.id });
    listIds.mockRestore();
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
