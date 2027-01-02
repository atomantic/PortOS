/**
 * Finds the feature component, page, route or socket file a screen part lives in, by its names.
 *
 * A file whose own name holds every query word wins, and then no file is opened. Only when none
 * does, and the query is a phrase, the words may also come from its folders and the components it
 * declares, and words that only say "a piece of the screen" (panel, section) become optional.
 */

import { posix } from 'node:path';

export const words = (text) => text
  .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, '$1 $2')
  .replace(/([\p{Ll}\d])([\p{Lu}])/gu, '$1 $2')
  .toLowerCase()
  .match(/[\p{L}\p{N}]+/gu) ?? [];

/** A word without its plural `s`. */
export const singular = (word) => (word.length > 2 && !word.endsWith('ss') ? word.replace(/s$/, '') : word);

const SCREEN_WORDS = new Set(['area', 'box', 'panel', 'part', 'screen', 'section', 'view', 'widget']);

// PascalCase only: components, not helpers or `SCREAMING_CASE` constants.
const COMPONENT_DECLARATION = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|const)\s+([A-Z][a-z][A-Za-z0-9]*)/gm;

const wordSet = (texts) => new Set(texts.flatMap(words).map(singular));
const hasUnit = (names, options) => options.some((option) => option.every((word) => names.has(singular(word))));
const fileName = (path) => posix.basename(path, posix.extname(path));

const shortestFirst = (a, b) => fileName(a).length - fileName(b).length || a.localeCompare(b);

/**
 * Matching `paths`, best first. `units` are the query units (each a list of word lists, any of
 * which satisfies it); `readSource` is only called for a phrase that no file name holds.
 */
export function findFeatureFiles(paths, units, readSource) {
  if (!units.length) return [];
  const byName = paths.filter((path) => {
    const names = wordSet([fileName(path)]);
    return units.every((options) => hasUnit(names, options));
  });
  // One word that no file is named after is not a screen part; do not read every file for it.
  if (byName.length || units.length < 2) return byName.sort(shortestFirst);

  const specific = units.filter(([typed]) => !typed.every((word) => SCREEN_WORDS.has(singular(word))));
  const required = specific.length ? specific : units;
  const ranked = [];
  for (const path of paths) {
    const source = readSource(path);
    const lower = `${path}\n${source}`.toLowerCase();
    // Cheap rejection before splitting names into words.
    if (!required.every((options) => options.some((option) => option.every((word) => lower.includes(singular(word)))))) continue;
    const names = wordSet([fileName(path), ...[...source.matchAll(COMPONENT_DECLARATION)].map((match) => match[1])]);
    // The folders after the root: `musicVideo/stages`, not `client/src/components`.
    const folders = wordSet([posix.dirname(path).replace(/^(?:client\/src|server)\/[^/]+/, '')]);
    const all = new Set([...names, ...folders]);
    if (!required.every((options) => hasUnit(all, options))) continue;
    // Folder words alone would name every file of a feature.
    const named = units.filter((options) => hasUnit(names, options)).length;
    if (named) ranked.push({ path, named });
  }
  return ranked.sort((a, b) => b.named - a.named || shortestFirst(a.path, b.path)).map(({ path }) => path);
}
