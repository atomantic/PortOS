/** Process-local Music Video card and completion projections keyed by the stored record revision. */
const entries = new Map();
let generation = 0;

export function invalidateProjectCards(id) {
  // A read already in progress may answer its caller, but must not restore an evicted value.
  generation += 1;
  if (id == null) entries.clear();
  else entries.delete(id);
}

export function pruneProjectCards(headers) {
  const live = new Set(headers.map(({ id }) => id));
  for (const id of entries.keys()) {
    if (!live.has(id)) entries.delete(id);
  }
}

const matches = (entry, header) => entry && entry.updatedAt === header.updatedAt && entry.revision === header.revision;

export async function readProjectCardValues(headers, key, load, present) {
  const start = generation;
  const values = new Map();
  const misses = new Map();
  for (const header of headers) {
    const entry = entries.get(header.id);
    if (matches(entry, header) && entry[key] !== undefined) values.set(header.id, entry[key]);
    else misses.set(header.id, header);
  }
  if (!misses.size) return values;

  await Promise.all((await load([...misses.keys()])).map(async ({ project, revision }) => {
    const header = misses.get(project.id);
    const { value, cacheable } = await present(project);
    values.set(project.id, value);
    if (!cacheable || generation !== start || !header || header.revision !== revision
      || (header.updatedAt ?? null) !== (project.updatedAt ?? null)) return;
    const entry = entries.get(project.id);
    const current = matches(entry, header) ? entry : { updatedAt: header.updatedAt, revision };
    current[key] = value;
    entries.set(project.id, current);
  }));
  return values;
}
