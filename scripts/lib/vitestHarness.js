/** Builtin-only Vitest harness closure resolver shared by the pre-install CI planner. */

import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { MODULE_SOURCE_RE, createModuleGraph, resolveModuleCandidates } from './moduleGraph.js';
import { tokenize } from './sourceTokens.js';
import { WORKSPACE_BASE_INPUTS, WORKSPACE_SELECTION_MODULES, WORKSPACE_SETUP_ENTRIES } from './testMemo/constants.js';

export const HARNESS_WORKSPACES = Object.freeze(['server', 'client', 'db']);

const CONFIG_PATH_KEYS = new Set(['setupFiles', 'globalSetup', 'environment']);
const VITEST_CONFIG_RE = /(?:^|\/)vitest\.config(?:\.[^/]+)?\.[cm]?[jt]s$/i;
const PATH_JOIN_CALLEES = new Set(['join', 'resolve']);
const SELECTION_STOP = new Set(WORKSPACE_SELECTION_MODULES);
// General application libraries stay on nearest-test selection so routine feature PRs do not trigger full suites.
const GENERAL_LIBRARY_PREFIXES = ['server/lib/', 'lib/'];

const isExcludedHarnessPath = (path) => SELECTION_STOP.has(path)
  || GENERAL_LIBRARY_PREFIXES.some((prefix) => path.startsWith(prefix));

const literalString = (token) => (token?.t === 's' ? token.v
  : token?.t === 'tpl' && token.exprs.length === 0 ? token.quasis[0] : null);

function splitTopLevel(tokens, delimiter = ',') {
  const parts = [];
  let current = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (const token of tokens) {
    if (token.t === 'p') {
      if (token.v === '(') paren += 1;
      else if (token.v === ')') paren -= 1;
      else if (token.v === '[') bracket += 1;
      else if (token.v === ']') bracket -= 1;
      else if (token.v === '{') brace += 1;
      else if (token.v === '}') brace -= 1;
      else if (token.v === delimiter && paren === 0 && bracket === 0 && brace === 0) {
        if (current.length > 0) parts.push(current);
        current = [];
        continue;
      }
    }
    current.push(token);
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function isDirnameAnchor(tokens) {
  if (tokens.length === 1 && tokens[0].t === 'id' && tokens[0].v === '__dirname') return true;
  return tokens.length === 5
    && tokens[0].t === 'id' && tokens[0].v === 'import'
    && tokens[1].t === 'p' && tokens[1].v === '.'
    && tokens[2].t === 'id' && tokens[2].v === 'meta'
    && tokens[3].t === 'p' && tokens[3].v === '.'
    && tokens[4].t === 'id' && tokens[4].v === 'dirname';
}

function isImportMetaUrl(tokens) {
  return tokens.length === 5
    && tokens[0].t === 'id' && tokens[0].v === 'import'
    && tokens[1].t === 'p' && tokens[1].v === '.'
    && tokens[2].t === 'id' && tokens[2].v === 'meta'
    && tokens[3].t === 'p' && tokens[3].v === '.'
    && tokens[4].t === 'id' && tokens[4].v === 'url';
}

function extractNewUrlSpecifier(tokens) {
  // Match `new URL('<rel>', import.meta.url)` optionally wrapped in `fileURLToPath(...)`.
  let inner = tokens;
  if (inner.length >= 4 && inner[0].t === 'id' && inner[0].v === 'fileURLToPath'
    && inner[1].t === 'p' && inner[1].v === '(' && inner.at(-1)?.t === 'p' && inner.at(-1).v === ')') {
    inner = inner.slice(2, -1);
  }
  if (inner.length < 5 || inner[0].t !== 'id' || inner[0].v !== 'new'
    || inner[1].t !== 'id' || inner[1].v !== 'URL'
    || inner[2].t !== 'p' || inner[2].v !== '('
    || inner.at(-1)?.t !== 'p' || inner.at(-1).v !== ')') {
    return null;
  }
  const args = splitTopLevel(inner.slice(3, -1));
  if (args.length !== 2 || args[0].length !== 1 || !isImportMetaUrl(args[1])) return null;
  return literalString(args[0][0]);
}

function extractJoinSpecifier(tokens) {
  // Match `join(import.meta.dirname, './a.js', ...)` or `path.resolve(__dirname, ...)`.
  let callStart = -1;
  if (tokens.length >= 4 && tokens[0].t === 'id' && PATH_JOIN_CALLEES.has(tokens[0].v)
    && tokens[1].t === 'p' && tokens[1].v === '(' && tokens.at(-1)?.t === 'p' && tokens.at(-1).v === ')') {
    callStart = 2;
  } else if (tokens.length >= 6 && tokens[0].t === 'id'
    && tokens[1].t === 'p' && tokens[1].v === '.'
    && tokens[2].t === 'id' && PATH_JOIN_CALLEES.has(tokens[2].v)
    && tokens[3].t === 'p' && tokens[3].v === '(' && tokens.at(-1)?.t === 'p' && tokens.at(-1).v === ')') {
    callStart = 4;
  }
  if (callStart === -1) return null;
  const args = splitTopLevel(tokens.slice(callStart, -1));
  if (args.length < 2 || !isDirnameAnchor(args[0])) return null;
  const segments = [];
  for (const arg of args.slice(1)) {
    if (arg.length !== 1) return null;
    const text = literalString(arg[0]);
    if (text === null) return null;
    segments.push(text);
  }
  const joined = posix.join(...segments);
  return joined.startsWith('.') || joined.startsWith('/') ? joined : `./${joined}`;
}

function extractExpressionSpecifier(tokens) {
  if (tokens.length === 0) return null;
  if (tokens.length === 1) return literalString(tokens[0]);
  return extractJoinSpecifier(tokens) ?? extractNewUrlSpecifier(tokens);
}

/**
 * Extract repo-relative module paths referenced by `setupFiles`, `globalSetup`,
 * and custom `environment` properties in a Vitest config source.
 */
export function extractVitestConfigPaths(source, configPath, known) {
  const tokens = tokenize(source, new Set(), { jsx: false });
  const resolved = [];
  for (let i = 0; i < tokens.length - 2; i += 1) {
    const key = tokens[i];
    if (key.t !== 'id' || !CONFIG_PATH_KEYS.has(key.v)) continue;
    if (tokens[i + 1]?.t !== 'p' || tokens[i + 1].v !== ':') continue;
    if (tokens[i - 1]?.t === 'p' && ['.', '?.'].includes(tokens[i - 1].v)) continue;

    const value = [];
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let j = i + 2; j < tokens.length; j += 1) {
      const token = tokens[j];
      if (token.t === 'p') {
        if (paren === 0 && bracket === 0 && brace === 0 && (token.v === ',' || token.v === '}' || token.v === ';')) break;
        if (token.v === '(') paren += 1;
        else if (token.v === ')') paren -= 1;
        else if (token.v === '[') bracket += 1;
        else if (token.v === ']') bracket -= 1;
        else if (token.v === '{') brace += 1;
        else if (token.v === '}') brace -= 1;
      }
      value.push(token);
    }

    const elements = value.length >= 2 && value[0].t === 'p' && value[0].v === '['
      && value.at(-1)?.t === 'p' && value.at(-1).v === ']'
      ? splitTopLevel(value.slice(1, -1))
      : [value];

    for (const element of elements) {
      const spec = extractExpressionSpecifier(element);
      if (!spec || !spec.startsWith('.')) continue;
      resolved.push(...resolveModuleCandidates(configPath, spec, known));
    }
  }
  return [...new Set(resolved)];
}

/**
 * Derive the `server`, `client`, and `db` Vitest harness module closures from
 * the workspace Vitest config and setup entrypoints. Stops at
 * `WORKSPACE_SELECTION_MODULES` and general application libraries (`server/lib/`, `lib/`).
 */
export function resolveVitestHarnessClosures(trackedFiles, { cwd = process.cwd(), readText = null } = {}) {
  const reader = readText ?? ((rel) => {
    try {
      return readFileSync(join(cwd, rel), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') return null;
      throw err;
    }
  });
  const graph = createModuleGraph(trackedFiles, reader);
  const { known } = graph;
  const configExtras = new Map();

  const configuredPaths = (file) => {
    if (!VITEST_CONFIG_RE.test(file)) return [];
    if (!configExtras.has(file)) {
      try {
        const text = reader(file);
        configExtras.set(file, text == null ? [] : extractVitestConfigPaths(text, file, known));
      } catch {
        configExtras.set(file, []);
      }
    }
    return configExtras.get(file);
  };

  const walkWorkspace = (workspace) => {
    const roots = [...new Set([
      ...(WORKSPACE_BASE_INPUTS[workspace] ?? []),
      ...(WORKSPACE_SETUP_ENTRIES[workspace] ?? []),
    ])].filter((path) => MODULE_SOURCE_RE.test(path) && known.has(path));

    const closure = new Set();
    const pending = [...roots];
    for (let index = 0; index < pending.length; index += 1) {
      const file = pending[index];
      if (closure.has(file) || isExcludedHarnessPath(file)) continue;
      closure.add(file);
      if (!MODULE_SOURCE_RE.test(file)) continue;
      try {
        const { dependencies } = graph.testDependencies(file);
        for (const dep of dependencies) {
          if (!closure.has(dep) && !isExcludedHarnessPath(dep)) pending.push(dep);
        }
      } catch {
        // Unreadable or untokenizable file: keep the file itself in the closure without crashing the planner.
      }
      for (const extra of configuredPaths(file)) {
        if (!closure.has(extra) && !isExcludedHarnessPath(extra)) pending.push(extra);
      }
    }
    return closure;
  };

  return {
    server: walkWorkspace('server'),
    client: walkWorkspace('client'),
    db: walkWorkspace('db'),
  };
}
