/**
 * Tests that a new import breaks: their factory mock of a module lacks a name that a changed source starts to import.
 *
 * Vitest throws where the code reads such a name, whatever the test is about.
 * Builtins only: the CI planner runs before `npm ci`.
 */

import { MODULE_SOURCE_RE } from './moduleGraph.js';

export const baseName = path => path.slice(path.lastIndexOf('/') + 1).replace(MODULE_SOURCE_RE, '');

/** Identity of a specifier for matching a mock to an import: base name when relative, else the package path. */
export const specifierKey = spec => spec.startsWith('.') ? baseName(spec.split(/[?#]/)[0]) : spec;

const FACTORY_MOCK_RE = /\bvi\.(?:mock|doMock)\(\s*(['"`])([^'"`]+)\1\s*,/g;

// A factory that spreads the real module (`importOriginal`/`importActual`) keeps every export, so a
// new import name cannot break it. The factory body is read as the text up to the next mock call
// of any shape (`vi.mock(import(...))` and template specifiers included).
const PASSTHROUGH_RE = /\bimport(?:Original|Actual)\b/;
const ANY_MOCK_RE = /\bvi\.(?:mock|doMock)\(/g;

/** The modules `text` replaces wholesale with a factory, by specifier key. */
export function factoryMockKeys(text) {
  const starts = [...text.matchAll(ANY_MOCK_RE)].map(match => match.index);
  const keys = new Set();
  for (const call of text.matchAll(FACTORY_MOCK_RE)) {
    const body = text.slice(call.index, starts.find(start => start > call.index));
    if (!PASSTHROUGH_RE.test(body)) keys.add(specifierKey(call[2]));
  }
  return keys;
}

const NAMED_IMPORT_RE = /\b(?:import|export)\s+(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g;

/** Every `<specifier key> <name>` pair that `text` imports by name. */
const namedImports = text => new Set([...(text ?? '').matchAll(NAMED_IMPORT_RE)].flatMap(([, names, , spec]) => names.split(',')
  .map(name => name.trim().split(/\s+as\s+/)[0]).filter(name => /^\w+$/.test(name)).map(name => `${specifierKey(spec)} ${name}`)));

/**
 * @param {{ source: string, before?: string|null, after?: string|null, suites: string[] }[]} changes each changed
 *   module's text before and after the change, with the suites that reach it
 * @param {(suite: string) => Promise<{ text: string, mocks: Set<string> }>} suiteOf a suite's text and its factory mocks
 * @returns {Promise<string[]>}
 */
export async function suitesWithStaleMocks(changes, suiteOf) {
  const stale = new Set();
  for (const { source, before, after, suites } of changes) {
    const known = namedImports(before);
    const added = [...namedImports(after)].filter(pair => !known.has(pair)).map(pair => pair.split(' '));
    if (added.length === 0) continue;
    for (const suite of suites) {
      const { text, mocks } = await suiteOf(suite);
      // A suite that replaces the source itself never runs its imports.
      if (mocks.has(baseName(source))) continue;
      if (added.some(([key, name]) => mocks.has(key) && !new RegExp(`\\b${name}\\b`).test(text))) stale.add(suite);
    }
  }
  return [...stale];
}
