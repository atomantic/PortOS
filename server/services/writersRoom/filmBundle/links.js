/** Resolve a Film bundle's Mood Board and universe links against this install (#25023). */

const ID_MAX = 100;

// Late-bound so the import path does not load the Mood Board or universe stacks.
const LOOKUPS = [
  ['moodBoardId', 'Mood Board', async (id) => (await import('../../moodBoard/index.js')).getBoard(id)],
  ['universeId', 'universe', async (id) => (await import('../../universeBuilder/crud.js')).getUniverse(id)],
];

/**
 * The bundle carries ids only. A link whose record is absent here is dropped and
 * named in `notes` so the import report says why the Film opens unlinked.
 */
export async function resolveFilmBundleLinks(sourceWork) {
  const links = {};
  const notes = [];
  for (const [key, label, load] of LOOKUPS) {
    const id = sourceWork[key];
    if (typeof id !== 'string' || !id || id.length > ID_MAX) continue;
    if (await load(id).catch(() => null)) links[key] = id;
    else notes.push(`The linked ${label} (${id}) is not on this installation, so the Film was imported without that link.`);
  }
  return { links, notes };
}
