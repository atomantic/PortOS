/**
 * Keeping a world scene film's starter code current (#25621).
 *
 * A scene film gets its own copy of the world starter (services/film/py/world/)
 * when it is made, and a person may edit that copy. When PortOS ships a newer
 * starter (one that builds more of world.json, such as doors and ceilings), a
 * copy still exactly as an earlier PortOS shipped it is replaced, and a file the
 * starter has that the film lacks is added. A file someone edited is never
 * replaced on its own, and while one is edited the rest stay as they are too,
 * since the files call into each other: it is reported, and only the person's
 * explicit refresh replaces the set.
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// sha256 of each world starter file in every version PortOS has shipped, oldest first; the last is the
// current file. Changing a starter file appends its new hash. Keep the old ones: a film still holding
// one of them was never edited, and is updated on its own.
export const SHIPPED_STARTER_HASHES = Object.freeze({
  'film.py': ['a551f055dfd0f97b7056315d0087ba54539a7d86efb728976912a1e1f49a04ec', '24fe766c16712d17cb26cad770a59bc1ec49e779d44764cadb579af4ab4907e9',
    'b4dba17ad8c87e68059f8dc0d4b6b6bde47e6676172c4449231a8e3226e9ed9e', '0ffff09ee951fbc7f4418c98574c21a4fec6c336192d5758a4e0211626cdd093',
    '46cc269927c918a3aa58abf25f8d48ac57d957397370fc11633343ff135bf593'],
  'kit/land.py': ['3de7bd6b8e1320bbe49013f922541c9fb53f6600ca0cb94c747c071edd6cef91'],
  'kit/layout.py': ['15b5f01d7072072b2c089036eb3c8b33d7014b5f69f3a0a3566b6f93ba9e7de8', '489985499f594e5c670d371169ca466502b57ac24f4c19836314ad05bd221f34',
    '8f6dc96b5d97eef9aac8c26a0bb2cc60c636c8390a21a8e69e749db607864049', 'b7c23a8aa0eecb15f94d258c63945d9c413b8fb0e15cb1d26e132de6a0a88233',
    'bec32105696eda3844206bc59f5c38cc8cb7331a63381ddf7c66c7ecbcfc8bbb'],
  'kit/stage.py': ['50db097b85a261a22e78be74e3fb58a5094d04ea9db1ccbf5bf1e3e83c8a0e18', '7d778c0e394970069f40a012e2ca5ddce68bc7bacd55e6d9eed3e48552a34d51',
    'b2c29d17710c2f9b6c29f6dc6e1a96ab8a1cee120b3d63ed404b556e9799fb52', 'd9915bc608e45d80bd51ed7730297883d4a4d4623a2b015a0f6ed24e50a59d23',
    'f2a5fe5ff56cf6c910b7c4afa711ca59e4f3e7dd19f40f5bb6382a8a4b89453b', 'c3a28daebf46549bd670390e9c1d672fbcd361ece99b3bac5da5d27163ad7188'],
  'kit/view.py': ['41e481135cd48bb7567c59ea69599868f9882c7d3e2459a6fba68c2427f97c62'],
});

const sha = (text) => createHash('sha256').update(text).digest('hex');
const sources = () => import('../film/sources.js');

/**
 * Each starter file's state in the film: `current`, `outdated` (as an earlier
 * PortOS shipped it), `missing` or `edited`. Returns `{ files: [{ path, state, content }] }`
 * with the current starter's content.
 */
async function starterState(owner) {
  const { readBlenderFile, starterFiles, starterSourcePath } = await sources();
  const files = [];
  for (const path of await starterFiles('world')) {
    const content = await readFile(starterSourcePath(path, 'world'), 'utf8');
    const placed = await readBlenderFile(owner, path).catch((error) => {
      if (error?.status === 404) return null;
      throw error;
    });
    const text = typeof placed?.content === 'string' ? placed.content : null;
    const state = text === null ? 'missing' : text === content ? 'current' : SHIPPED_STARTER_HASHES[path]?.includes(sha(text)) ? 'outdated' : 'edited';
    files.push({ path, state, content });
  }
  return files;
}

/** The starter files someone edited in the film, which keep it from building what the current starter builds. */
export async function editedWorldStarterFiles(owner) {
  return (await starterState(owner)).filter((file) => file.state === 'edited').map((file) => file.path);
}

/**
 * Bring the film's starter code up to the current starter: replace files still
 * as an earlier PortOS shipped them and add missing ones. The files are one
 * set, so when any is edited none is touched. With `replaceEdited` (the
 * person's explicit refresh) the whole set is replaced, edited files included.
 * Returns `{ updated, edited }`: the paths written, and the edited ones.
 */
export async function updateWorldStarter(owner, { replaceEdited = false } = {}) {
  const { writeBlenderFile } = await sources();
  const files = await starterState(owner);
  const edited = files.filter((file) => file.state === 'edited').map((file) => file.path);
  // The starter's files call into each other: updating some around an edited one could break a working film.
  if (edited.length && !replaceEdited) return { updated: [], edited };
  const updated = [];
  for (const file of files) {
    if (file.state === 'current') continue;
    await writeBlenderFile(owner, file.path, file.content);
    updated.push(file.path);
  }
  if (updated.length) console.log(`🌍 Updated the world starter in ${owner.workspaceLabel ?? 'a scene film'}: ${updated.join(', ')}`);
  return { updated, edited };
}
