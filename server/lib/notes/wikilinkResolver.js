/**
 * Resolves a vault `[[wikilink]]` to a note by path, filename, frontmatter title, then alias.
 *
 * Shared by the server (graph, backlinks) and the client (Wiki, Brain Notes), so
 * keep it free of Node imports. The last rule matches PortOS's own slug
 * filenames: `[[Page Title]]` opens an untitled `page-title.md`.
 */

const key = value => value.normalize('NFC').trim().toLowerCase();
const withoutExtension = value => value.replace(/\.md$/, '');

/** Filename stem PortOS gives a page created with this title. */
export const wikiSlug = title => title.trim().normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
  .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');

const textValue = value => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The frontmatter fields a link can name. */
export function noteLinkNames(frontmatter) {
  const { title, aliases } = frontmatter ?? {};
  const list = Array.isArray(aliases) ? aliases : [aliases];
  return { title: textValue(title), aliases: list.map(textValue).filter(Boolean) };
}

/**
 * Build a `target => note | null` lookup over `{ path, name, title?, aliases? }`.
 * Duplicates within one rule go to the lowest path, whatever order notes arrive in.
 */
export function createWikilinkResolver(notes) {
  const byPath = new Map();
  const byName = new Map();
  const byTitle = new Map();
  const byAlias = new Map();
  const bySlug = new Map();
  const add = (map, name, note) => {
    if (name && !map.has(name)) map.set(name, note);
  };

  for (const note of [...notes].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    add(byPath, key(withoutExtension(note.path)), note);
    add(byName, key(note.name), note);
    if (note.title) add(byTitle, key(note.title), note);
    else add(bySlug, key(note.name), note);
    for (const alias of note.aliases ?? []) add(byAlias, key(alias), note);
  }

  return target => {
    const exact = key(target);
    const file = withoutExtension(exact);
    return byPath.get(file)
      ?? byName.get(file)
      ?? byTitle.get(exact)
      ?? byAlias.get(exact)
      ?? bySlug.get(wikiSlug(target))
      ?? null;
  };
}
