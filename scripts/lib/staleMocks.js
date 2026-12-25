/**
 * Tests that a new import breaks: their factory mock of a module lacks a name that a changed source starts to import.
 *
 * Vitest throws where the code reads such a name, whatever the test is about.
 * Builtins only: the CI planner runs before `npm ci`.
 */

import { MODULE_SOURCE_RE } from './moduleGraph.js';
import { tokenize } from './sourceTokens.js';

export const baseName = path => path.slice(path.lastIndexOf('/') + 1).replace(MODULE_SOURCE_RE, '');

/** Identity of a specifier for matching a mock to an import: base name when relative, else the package path. */
export const specifierKey = spec => spec.startsWith('.') ? baseName(spec.split(/[?#]/)[0]) : spec;

const MOCK_METHODS = new Set(['mock', 'doMock']);
// A factory that spreads the real module (`importOriginal`/`importActual`) keeps every export, so a
// new import name cannot break it.
const PASSTHROUGH_IDS = new Set(['importOriginal', 'importActual']);
const PASSTHROUGH_RE = /\bimport(?:Original|Actual)\b/;
const FACTORY_MOCK_RE = /\bvi\.(?:mock|doMock)\(\s*(['"`])([^'"`]+)\1\s*,/g;

const literalArgument = token => (token?.t === 's' ? token.v
  : token?.t === 'tpl' && token.exprs.length === 0 ? token.quasis[0] : null);

const isMember = (tokens, i) => tokens[i - 1]?.t === 'p' && (tokens[i - 1].v === '.' || tokens[i - 1].v === '?.');

function tokenizeSafe(text) {
  try {
    return tokenize(text);
  } catch {
    try {
      return tokenize(text, new Set(), { jsx: false });
    } catch {
      return null;
    }
  }
}

function hasPassthrough(tokens, start = 0, end = tokens.length) {
  for (let i = start; i < end; i += 1) {
    const token = tokens[i];
    if (token.t === 'id' && PASSTHROUGH_IDS.has(token.v)) return true;
    if (token.t === 'tpl' && token.exprs.some(expr => hasPassthrough(expr))) return true;
  }
  return false;
}

function findMatchingParen(text, open) {
  let depth = 1;
  for (let pos = open + 1; pos < text.length; pos += 1) {
    const ch = text[pos];
    if (ch === '/' && text[pos + 1] === '/') {
      const end = text.indexOf('\n', pos + 2);
      if (end === -1) return text.length;
      pos = end;
      continue;
    }
    if (ch === '/' && text[pos + 1] === '*') {
      const end = text.indexOf('*/', pos + 2);
      if (end === -1) return text.length;
      pos = end + 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      for (pos += 1; pos < text.length; pos += 1) {
        if (text[pos] === '\\') { pos += 1; continue; }
        if (text[pos] === ch || text[pos] === '\n') break;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return pos;
  }
  return text.length;
}

function factoryMockKeysFallback(text) {
  const keys = new Set();
  for (const call of text.matchAll(FACTORY_MOCK_RE)) {
    if (call.index > 0 && text[call.index - 1] === '.') continue;
    if (call[1] === '`' && call[2].includes('${')) continue;
    const open = text.indexOf('(', call.index);
    const close = findMatchingParen(text, open);
    const body = text.slice(call.index + call[0].length, close);
    if (!PASSTHROUGH_RE.test(body)) keys.add(specifierKey(call[2]));
  }
  return keys;
}

/** The modules `text` replaces wholesale with a factory, by specifier key. */
export function factoryMockKeys(text) {
  if (!text || !/\b(?:mock|doMock)\b/.test(text)) return new Set();
  const tokens = tokenizeSafe(text);
  if (!tokens) return factoryMockKeysFallback(text);
  const keys = new Set();
  const scan = stream => {
    for (let i = 0; i < stream.length; i += 1) {
      const token = stream[i];
      if (token.t === 'tpl') {
        token.exprs.forEach(scan);
        continue;
      }
      if (token.t !== 'id' || token.v !== 'vi' || isMember(stream, i)) continue;
      if (stream[i + 1]?.t !== 'p' || stream[i + 1].v !== '.') continue;
      if (stream[i + 2]?.t !== 'id' || !MOCK_METHODS.has(stream[i + 2].v)) continue;
      if (stream[i + 3]?.t !== 'p' || stream[i + 3].v !== '(') continue;
      const spec = literalArgument(stream[i + 4]);
      if (!spec || stream[i + 5]?.t !== 'p' || stream[i + 5].v !== ',') continue;
      let depth = 1;
      let j = i + 4;
      while (j < stream.length && depth > 0) {
        if (stream[j].t === 'p') {
          if (stream[j].v === '(') depth += 1;
          else if (stream[j].v === ')') depth -= 1;
        }
        j += 1;
      }
      const end = depth === 0 ? j - 1 : j;
      if (!hasPassthrough(stream, i + 6, end)) keys.add(specifierKey(spec));
    }
  };
  scan(tokens);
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
