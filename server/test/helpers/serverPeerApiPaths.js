/**
 * Static scanner for the API paths this server requests from OTHER PortOS installs over federation and sync.
 *
 * Every peer request goes through `peerFetch` (`server/lib/peer/peerHttpClient.js`), usually behind a module-local
 * wrapper such as `fetchPeer(peer, path)`. `apiRouteParity.test.js` uses this scan as the peer half of its
 * reverse check (#21509): a mounted route that only another install calls is "called" because a call site here
 * names it, not because a hand-written allowlist says so. Deleting the last call site therefore makes parity
 * report the route as uncalled.
 *
 * The scan constant-folds the URL argument of each `peerFetch(` call: string and template literals, `+`
 * concatenation, ternaries, `??`/`||`, `const` bindings, frozen object maps (`ENDPOINTS[endpoint]` folds to
 * every value), and module-local helpers whose return value builds the URL. When the URL depends on a parameter
 * of the enclosing named function, that function is a wrapper: each of its call sites, in its own module or in a
 * module that imports it, supplies the argument instead. Wrappers nest (`fetchPeerJsonEnvelope` → `peerFetch`).
 * The HTTP method folds the same way from the `method` property of the request options, through object spreads
 * of a wrapper's options parameter, and defaults to GET when no options set one. A method picked by a run-time
 * condition yields every branch, paired with every folded path (branch conditions are not correlated), and an
 * unresolvable one is `null`, which reaches every method on the path. Both lean toward crediting a caller.
 *
 * Whatever stays unfoldable becomes a dynamic `:p` segment; the query string and fragment are dropped. A URL with
 * no folded `/api/` text (a path supplied entirely at run time) is not a call site the scan can name.
 */

import { parse } from '@babel/parser';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { trackedFiles } from '../../../lib/trackedFiles.js';

/** The transports every peer request goes through, by their export name: `[urlArgIndex, optionsArgIndex]`. */
const TRANSPORT_MODULE = 'server/lib/peer/peerHttpClient.js';
const ROOT_TRANSPORTS = new Map([['peerFetch', [0, 1]], ['peerStreamRequest', [0, 1]]]);

const SERVER_SOURCE = /^server\/.+\.js$/;
const SERVER_TEST_FILE = /(?:\.(?:test|spec|testFixtures)\.|(?:^|\/)(?:__tests__|__mocks__|test)\/)/;

/** Braces never occur in a route path, so the markers cannot collide with path text. */
const DYNAMIC = '{dyn}';
const paramMarker = (fnId, index) => `{p${fnId}:${index}}`;
const PARAM_MARKER = /\{p(\d+):(\d+)\}/g;
const PARAM_MARKER_TEST = /\{p\d+:\d+\}/;

const MAX_DEPTH = 8;
const MAX_VALUES = 64;

const isFunction = (node) => ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod'].includes(node?.type);
const isBlock = (node) => node?.type === 'Program' || node?.type === 'BlockStatement' || node?.type === 'StaticBlock';
const unique = (values) => [...new Set(values)].slice(0, MAX_VALUES);
const cartesian = (lists) => lists.reduce(
  (acc, list) => unique(acc.flatMap((prefix) => list.map((value) => prefix + value))), [''],
);

const AST_META_KEYS = new Set(['type', 'start', 'end', 'loc', 'extra', 'errors', 'comments', 'leadingComments', 'trailingComments', 'innerComments']);

/** Visit every node with its parent, recording the parent links name resolution walks back up. */
function indexAst(program) {
  const parents = new Map();
  const calls = [];
  const functions = [];
  const stack = [[program, null]];
  while (stack.length) {
    const [node, parent] = stack.pop();
    parents.set(node, parent);
    if (node.type === 'CallExpression') calls.push(node);
    if (isFunction(node)) functions.push(node);
    for (const key of Object.keys(node)) {
      if (AST_META_KEYS.has(key)) continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (item && typeof item.type === 'string') stack.push([item, node]);
      } else if (child && typeof child.type === 'string') {
        stack.push([child, node]);
      }
    }
  }
  return { parents, calls, functions };
}

const paramName = (param) => {
  if (param?.type === 'Identifier') return param.name;
  if (param?.type === 'AssignmentPattern' && param.left.type === 'Identifier') return param.left.name;
  return null;
};

const declaredNames = (pattern) => {
  if (!pattern) return [];
  if (pattern.type === 'Identifier') return [pattern.name];
  if (pattern.type === 'AssignmentPattern') return declaredNames(pattern.left);
  if (pattern.type === 'RestElement') return declaredNames(pattern.argument);
  if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap((prop) => declaredNames(prop.type === 'RestElement' ? prop : prop.value));
  if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(declaredNames);
  return [];
};

/** The name a function is called by in its module, or null for an anonymous callback. */
function functionName(fn, parents) {
  if (fn.type === 'FunctionDeclaration') return fn.id?.name ?? null;
  const parent = parents.get(fn);
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier' && parent.init === fn) return parent.id.name;
  return null;
}

function createModule(file, source) {
  const program = parse(source, { sourceType: 'module', errorRecovery: true }).program;
  const { parents, calls, functions } = indexAst(program);
  const imports = new Map();
  // Local binding → the names other modules import it by (`export { send as requestPeer }`).
  const exported = new Map();
  const exportAs = (local, publicName = local) => exported.set(local, (exported.get(local) ?? new Set()).add(publicName));
  // `export { name as alias } from './x.js'`: alias → where it comes from, so a barrel's importers count.
  const reexports = new Map();
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ImportSpecifier') {
          imports.set(specifier.local.name, { source: statement.source.value, imported: specifier.imported.name ?? specifier.imported.value });
        }
      }
    }
    if (statement.type === 'ExportNamedDeclaration') {
      const declaration = statement.declaration;
      if (declaration?.id?.name) exportAs(declaration.id.name);
      for (const declarator of declaration?.declarations ?? []) for (const name of declaredNames(declarator.id)) exportAs(name);
      for (const specifier of statement.specifiers) {
        if (specifier.type !== 'ExportSpecifier') continue;
        const exportedName = specifier.exported.name ?? specifier.exported.value;
        if (statement.source) reexports.set(exportedName, { source: statement.source.value, imported: specifier.local.name });
        else exportAs(specifier.local.name, exportedName);
      }
    }
  }
  return { file, source, parents, calls, functions, imports, exported, reexports };
}

/**
 * Resolve an identifier from `node` outward: a parameter of an enclosing function, a `for…of` loop constant,
 * a destructured `await import()`, or a `const` or function declaration in an enclosing block. A local the scan
 * cannot fold (`let`, `var`, a destructured parameter) is `OPAQUE`: it still shadows an import of the same name.
 * `null` means no local binding, so a static import (or a global) is what the name refers to.
 */
const OPAQUE = Object.freeze({ kind: 'opaque' });

function lookup(name, node, module) {
  for (let scope = module.parents.get(node); scope; scope = module.parents.get(scope)) {
    // `for (const kind of kinds)`: the loop variable takes each element of the iterated array.
    if (scope.type === 'ForOfStatement' && scope.left.type === 'VariableDeclaration' && scope.left.kind === 'const'
      && scope.left.declarations[0].id.type === 'Identifier' && scope.left.declarations[0].id.name === name) {
      return { kind: 'element', of: scope.right };
    }
    if (isFunction(scope)) {
      const index = scope.params.findIndex((param) => paramName(param) === name);
      if (index !== -1) return { kind: 'param', fn: scope, index };
      if (scope.params.some((param) => declaredNames(param).includes(name))) return OPAQUE;
      if (scope.id?.name === name && scope.type === 'FunctionExpression') return { kind: 'function', fn: scope };
    }
    if (isBlock(scope)) {
      for (const statement of scope.body) {
        if (statement.type === 'FunctionDeclaration' && statement.id?.name === name) return { kind: 'function', fn: statement };
        const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
        if (declaration?.type === 'FunctionDeclaration' && declaration.id?.name === name) return { kind: 'function', fn: declaration };
        if (declaration?.type !== 'VariableDeclaration') continue;
        for (const declarator of declaration.declarations) {
          if (!declaredNames(declarator.id).includes(name)) continue;
          const dynamicImport = dynamicImportBinding(declarator, name);
          if (dynamicImport) return dynamicImport;
          if (declaration.kind !== 'const' || declarator.id.type !== 'Identifier' || !declarator.init) return OPAQUE;
          if (isFunction(declarator.init)) return { kind: 'function', fn: declarator.init };
          return { kind: 'const', init: declarator.init };
        }
      }
    }
  }
  return null;
}

/** `const { peerFetch: send } = await import('../lib/peerHttpClient.js')` binds `send` to that module's export. */
function dynamicImportBinding(declarator, name) {
  const init = declarator.init?.type === 'AwaitExpression' ? declarator.init.argument : declarator.init;
  const source = init?.type === 'ImportExpression' ? init.source
    : init?.type === 'CallExpression' && init.callee.type === 'Import' ? init.arguments[0] : null;
  if (source?.type !== 'StringLiteral' || declarator.id.type !== 'ObjectPattern') return null;
  const property = declarator.id.properties.find((prop) => prop.type === 'ObjectProperty' && declaredNames(prop.value).includes(name));
  const imported = property && !property.computed ? (property.key.name ?? property.key.value) : null;
  return imported ? { kind: 'import', source: source.value, imported } : null;
}

/** Return-value expressions of a helper: its expression body, or every `return` that belongs to it. */
function returnExpressions(fn) {
  if (fn.body.type !== 'BlockStatement') return [fn.body];
  const results = [];
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node !== fn && isFunction(node)) return;
    if (node.type === 'ReturnStatement') {
      if (node.argument) results.push(node.argument);
      return;
    }
    for (const key of Object.keys(node)) {
      if (AST_META_KEYS.has(key)) continue;
      const child = node[key];
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(fn.body);
  return results.length ? results : null;
}

/** An HTTP method literal upper-cased, a wrapper parameter marker kept for its callers, anything else unknown. */
const normalizeMethod = (value) => {
  if (/^[A-Za-z]+$/.test(value)) return value.toUpperCase();
  return /^\{p\d+:\d+\}$/.test(value) ? value : null;
};

const unwrapFreeze = (node) => (node?.type === 'CallExpression'
  && node.callee.type === 'MemberExpression' && node.callee.object.name === 'Object' && node.callee.property.name === 'freeze'
  ? node.arguments[0] : node);

const propertyKey = (property) => {
  if (property.computed) return property.key.type === 'StringLiteral' ? property.key.value : null;
  return property.key.name ?? property.key.value ?? null;
};

function createFolder(modules) {
  const fnIds = new Map();
  const fnModules = new Map();
  const fnById = [];
  for (const module of modules.values()) {
    for (const fn of module.functions) {
      fnIds.set(fn, fnById.length);
      fnById.push(fn);
      fnModules.set(fn, module);
    }
  }

  /**
   * What a call site supplies for parameter `index`: its argument, or the parameter's default (folded in the
   * wrapper's own module) when the argument is omitted or `undefined`.
   */
  function argumentFor(fn, index, args, module) {
    const arg = args[index];
    if (arg && !(arg.type === 'Identifier' && arg.name === 'undefined')) return { node: arg, module };
    const param = fn.params[index];
    return param?.type === 'AssignmentPattern' ? { node: param.right, module: fnModules.get(fn) } : null;
  }

  // A map lookup whose key is a wrapper parameter (`ENDPOINTS[endpoint]`) is deferred as `{x<id>[<key>]}` until the
  // wrapper's callers supply the key, so one caller does not credit every entry in the map.
  const deferredMaps = [];
  const deferredIds = new Map();
  const deferredId = (map, module) => {
    if (!deferredIds.has(map)) deferredIds.set(map, deferredMaps.push({ map, module }) - 1);
    return deferredIds.get(map);
  };
  const DEFERRED_LOOKUP = /\{x(\d+)\[([^[\]]*)\]\}/;
  const mapValues = (id, key, depth) => {
    const { map, module } = deferredMaps[id];
    const entries = map.properties.filter((property) => property.type === 'ObjectProperty'
      && (key === null || propertyKey(property) === key));
    return entries.length ? unique(entries.flatMap((property) => foldString(property.value, module, depth + 1))) : [DYNAMIC];
  };
  /** Expand deferred lookups whose key is now literal; with `final`, an unresolved key takes every entry. */
  function expandLookups(values, { final = false, depth = 0 } = {}) {
    return unique(values.flatMap((value) => {
      const match = DEFERRED_LOOKUP.exec(value);
      if (!match) return [value];
      const literal = !match[2].includes('{');
      if (!literal && !final) return [value];
      const replacements = mapValues(Number(match[1]), literal ? match[2] : null, depth);
      const head = value.slice(0, match.index);
      const tail = value.slice(match.index + match[0].length);
      return expandLookups(replacements.map((replacement) => head + replacement + tail), { final, depth: depth + 1 });
    }));
  }

  /** Substitute a helper's parameter markers with the values its call site passes. */
  function substitute(values, fn, args, module, depth) {
    const fnId = String(fnIds.get(fn));
    return unique(values.flatMap((value) => {
      const parts = value.split(PARAM_MARKER);
      // split with two capture groups yields [text, fnId, index, text, …].
      const lists = [];
      for (let i = 0; i < parts.length; i += 3) {
        lists.push([parts[i]]);
        if (i + 1 >= parts.length) break;
        if (parts[i + 1] !== fnId) {
          lists.push([paramMarker(parts[i + 1], parts[i + 2])]);
          continue;
        }
        const supplied = argumentFor(fn, Number(parts[i + 2]), args, module);
        lists.push(supplied ? foldString(supplied.node, supplied.module, depth + 1) : [DYNAMIC]);
      }
      return expandLookups(cartesian(lists), { depth });
    }));
  }

  /** Every string an expression can evaluate to, with `{dyn}` for unknown text and markers for parameters. */
  function foldString(node, module, depth = 0) {
    if (!node || depth > MAX_DEPTH) return [DYNAMIC];
    switch (node.type) {
      case 'StringLiteral': return [node.value];
      case 'NumericLiteral': return [String(node.value)];
      case 'TemplateLiteral': {
        const lists = [];
        node.quasis.forEach((quasi, i) => {
          lists.push([quasi.value.cooked ?? quasi.value.raw]);
          if (i < node.expressions.length) lists.push(foldString(node.expressions[i], module, depth + 1));
        });
        return cartesian(lists);
      }
      case 'BinaryExpression':
        return node.operator === '+'
          ? cartesian([foldString(node.left, module, depth + 1), foldString(node.right, module, depth + 1)])
          : [DYNAMIC];
      case 'ConditionalExpression':
        return unique([...foldString(node.consequent, module, depth + 1), ...foldString(node.alternate, module, depth + 1)]);
      case 'LogicalExpression':
        return node.operator === '&&' ? [DYNAMIC]
          : unique([...foldString(node.left, module, depth + 1), ...foldString(node.right, module, depth + 1)]);
      case 'AwaitExpression':
        return foldString(node.argument, module, depth + 1);
      case 'Identifier': {
        const binding = lookup(node.name, node, module);
        if (binding?.kind === 'param') return [paramMarker(fnIds.get(binding.fn), binding.index)];
        if (binding?.kind === 'const') return foldString(binding.init, module, depth + 1);
        if (binding?.kind === 'element') return foldElements(binding.of, module, depth + 1);
        return [DYNAMIC];
      }
      case 'MemberExpression': {
        const object = node.object.type === 'Identifier' ? lookup(node.object.name, node, module) : null;
        const map = object?.kind === 'const' ? unwrapFreeze(object.init) : null;
        if (map?.type !== 'ObjectExpression') return [DYNAMIC];
        // A key that folds to literals selects those entries; a parameter key waits for its callers (see
        // `deferredMaps`); any other unknown key could be any of them.
        const keys = node.computed ? foldString(node.property, module, depth + 1) : [node.property.name];
        const id = deferredId(map, module);
        return expandLookups(keys.map((key) => `{x${id}[${key.includes('[') || key.includes(']') ? DYNAMIC : key}]}`), {
          final: !keys.some((key) => PARAM_MARKER_TEST.test(key)), depth,
        });
      }
      case 'CallExpression': {
        const binding = node.callee.type === 'Identifier' ? lookup(node.callee.name, node, module) : null;
        if (binding?.kind !== 'function') return [DYNAMIC];
        const returns = returnExpressions(binding.fn);
        if (!returns) return [DYNAMIC];
        const values = unique(returns.flatMap((expression) => foldString(expression, module, depth + 1)));
        return substitute(values, binding.fn, node.arguments, module, depth);
      }
      default:
        return [DYNAMIC];
    }
  }

  /** Every string element an iterated array expression can hold. */
  function foldElements(node, module, depth) {
    if (!node || depth > MAX_DEPTH) return [DYNAMIC];
    if (node.type === 'ArrayExpression') {
      return unique(node.elements.flatMap((element) => foldString(element, module, depth + 1)));
    }
    if (node.type === 'ConditionalExpression') {
      return unique([...foldElements(node.consequent, module, depth + 1), ...foldElements(node.alternate, module, depth + 1)]);
    }
    if (node.type === 'Identifier') {
      const binding = lookup(node.name, node, module);
      if (binding?.kind === 'const') return foldElements(binding.init, module, depth + 1);
    }
    return [DYNAMIC];
  }

  /**
   * Every method a request-options expression can carry. `fallback` is the method in force when it sets none.
   * A spread of a wrapper's options parameter folds to a marker the wrapper's call sites resolve.
   */
  function foldMethod(node, module, fallback, depth = 0) {
    if (!node || depth > MAX_DEPTH) return [fallback];
    if (node.type === 'Identifier') {
      const binding = lookup(node.name, node, module);
      if (binding?.kind === 'param') return [`{m${fnIds.get(binding.fn)}:${binding.index}|${fallback}}`];
      if (binding?.kind === 'const') return foldMethod(binding.init, module, fallback, depth + 1);
      return [null];
    }
    if (node.type === 'ConditionalExpression') {
      return unique([...foldMethod(node.consequent, module, fallback, depth + 1), ...foldMethod(node.alternate, module, fallback, depth + 1)]);
    }
    if (node.type === 'LogicalExpression') {
      return unique([...foldMethod(node.left, module, fallback, depth + 1), ...foldMethod(node.right, module, fallback, depth + 1)]);
    }
    if (node.type !== 'ObjectExpression') return [null];
    let methods = [fallback];
    for (const property of node.properties) {
      if (property.type === 'SpreadElement') {
        methods = unique(methods.flatMap((current) => foldMethod(property.argument, module, current, depth + 1)));
      } else if (property.type === 'ObjectProperty' && propertyKey(property) === 'method') {
        methods = unique(foldString(property.value, module, depth + 1).map(normalizeMethod));
      } else if (property.type !== 'ObjectProperty') {
        methods = [null];
      }
    }
    return methods;
  }

  const METHOD_MARKER = /^\{m(\d+):(\d+)\|(.*)\}$/;
  const VALUE_MARKER = /^\{p(\d+):(\d+)\}$/;

  /**
   * Substitute a wrapper's method markers with what its call site passes: an options parameter spread into the
   * request options (`{m…}`), or a parameter that is itself the `method` value (`{p…}`).
   */
  function substituteMethods(methods, fn, args, module, depth) {
    const fnId = String(fnIds.get(fn));
    const ownMarker = (method) => typeof method === 'string'
      && [METHOD_MARKER.exec(method), VALUE_MARKER.exec(method)].some((match) => match?.[1] === fnId);
    const next = unique(methods.flatMap((method) => {
      const options = typeof method === 'string' && METHOD_MARKER.exec(method);
      if (options?.[1] === fnId) {
        const fallback = options[3] === 'null' ? null : options[3];
        const supplied = argumentFor(fn, Number(options[2]), args, module);
        return supplied ? foldMethod(supplied.node, supplied.module, fallback, depth + 1) : [fallback];
      }
      const value = typeof method === 'string' && VALUE_MARKER.exec(method);
      if (value?.[1] === fnId) {
        // An omitted `method` leaves fetch on its GET default.
        const supplied = argumentFor(fn, Number(value[2]), args, module);
        return supplied ? foldString(supplied.node, supplied.module, depth + 1).map(normalizeMethod) : ['GET'];
      }
      return [method];
    }));
    // A spread that sets nothing (`{ ...defaults, ...overrides }` with `{}` overrides) exposes the marker beneath it.
    return next.some(ownMarker) && depth < MAX_DEPTH ? substituteMethods(next, fn, args, module, depth + 1) : next;
  }

  return { fnIds, fnById, fnModules, foldString, foldMethod, substitute, substituteMethods, expandLookups };
}

/** The repo-relative module file an import specifier names, or null for a package import. */
const resolveImport = (fromFile, specifier) => {
  if (!specifier.startsWith('.')) return null;
  const resolved = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  return resolved.endsWith('.js') ? resolved : `${resolved}.js`;
};

/**
 * The transport a call reaches, by export name, or null. The callee must be an unshadowed binding imported from
 * `peerHttpClient.js` (under any alias, statically or by a destructured `await import()`), or a dependency
 * fallback such as `(deps.peerFetch || peerFetch)(` with one side that is.
 */
function transportOf(callee, module) {
  if (callee.type === 'LogicalExpression') {
    // `a && b` calls b whenever it calls anything; `a || b` and `a ?? b` may call either.
    if (callee.operator === '&&') return transportOf(callee.right, module);
    return transportOf(callee.left, module) ?? transportOf(callee.right, module);
  }
  if (callee.type !== 'Identifier') return null;
  const binding = lookup(callee.name, callee, module);
  const entry = binding ? (binding.kind === 'import' ? binding : null) : module.imports.get(callee.name);
  return entry && resolveImport(module.file, entry.source) === TRANSPORT_MODULE && ROOT_TRANSPORTS.has(entry.imported)
    ? entry.imported : null;
}

/** Source text of the module-level statement that contains a call. */
function topLevelText({ call, module }) {
  let node = call;
  for (let parent = module.parents.get(node); parent && parent.type !== 'Program'; parent = module.parents.get(parent)) node = parent;
  return module.source.slice(node.start, node.end);
}

/**
 * Every peer request a set of server sources makes. `sources` maps repo-relative file paths to their text (for
 * tests); without it the scan reads every tracked, non-test `server/**\/*.js` under `repoRoot`.
 *
 * @returns {{ method: string|null, path: string, file: string, line: number }[]}
 */
export function scanServerPeerApiPaths({ repoRoot, sources } = {}) {
  const entries = sources
    ? Object.entries(sources)
    : trackedFiles(repoRoot, ['server/*.js'])
      .filter((file) => SERVER_SOURCE.test(file) && !SERVER_TEST_FILE.test(file) && !file.includes('/node_modules/'))
      .map((file) => [file, readFileSync(join(repoRoot, file), 'utf8')]);

  // Parse only modules that can take part: callers of the transport plus, once a wrapper is found, its importers.
  const texts = new Map(entries);
  const modules = new Map();
  const parsed = (file) => {
    if (!modules.has(file)) modules.set(file, createModule(file, texts.get(file)));
    return modules.get(file);
  };
  for (const [file, text] of texts) if (/\bpeer(?:Fetch|StreamRequest)\b/.test(text)) parsed(file);

  const results = [];
  const seen = new Set();
  // A pending call: its module, the call node, and the url/options argument indexes of the callee it targets.
  const queue = [];
  for (const module of modules.values()) {
    for (const call of module.calls) {
      const target = transportOf(call.callee, module);
      if (target) queue.push({ module, call, indexes: ROOT_TRANSPORTS.get(target), via: [] });
    }
  }

  /** Every module that imports `name` from `owner`, directly or through re-exporting barrels, with its local binding. */
  const importerCache = new Map();
  const importersOf = (owner, name) => {
    const cacheKey = `${owner.file}#${name}`;
    if (!importerCache.has(cacheKey)) importerCache.set(cacheKey, findImporters(owner, name));
    return importerCache.get(cacheKey);
  };
  // Names each module lists in an `import { … } from` or `export { … } from` clause: a cheap prefilter that
  // keeps the importer search from parsing every module that merely mentions a wrapper's name.
  let namedImports = null;
  const mentionsImport = (file, names) => {
    namedImports ??= new Map([...texts].map(([path, body]) => [path, new Set(
      [...body.matchAll(/\b(?:import|export)\s*\{([^}]*)\}\s*from\b/g)]
        .flatMap((match) => match[1].split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean)),
    )]));
    const listed = namedImports.get(file);
    return names.some((name) => listed.has(name));
  };
  const findImporters = (owner, name) => {
    // `file#name` pairs that export the wrapper: its own public names, then barrels that re-export one of them.
    const providers = new Set([...owner.exported.get(name)].map((publicName) => `${owner.file}#${publicName}`));
    const providedNames = () => [...providers].map((key) => key.slice(key.indexOf('#') + 1));
    const provides = (file, entry) => providers.has(`${resolveImport(file, entry.source)}#${entry.imported}`);
    for (let grew = true; grew;) {
      grew = false;
      for (const file of texts.keys()) {
        if (file === owner.file || !mentionsImport(file, providedNames())) continue;
        const candidate = parsed(file);
        for (const [alias, entry] of candidate.reexports) {
          if (!providers.has(`${file}#${alias}`) && provides(file, entry)) {
            providers.add(`${file}#${alias}`);
            grew = true;
          }
        }
      }
    }
    const importers = [];
    for (const file of texts.keys()) {
      if (file === owner.file || !mentionsImport(file, providedNames())) continue;
      const candidate = parsed(file);
      for (const [localName, entry] of candidate.imports) {
        if (provides(file, entry)) importers.push({ module: candidate, localName });
      }
    }
    return importers;
  };

  const wrappersDone = new Set();
  // Wrappers are discovered as they are reached; the folder is rebuilt when that parses new modules.
  let folder = createFolder(modules);
  while (queue.length) {
    const { module, call, indexes: [urlIndex, optionsIndex], via } = queue.shift();
    let paths = folder.foldString(call.arguments[urlIndex], module);
    let methods = optionsIndex === null ? ['GET'] : folder.foldMethod(call.arguments[optionsIndex], module, 'GET');
    // Bind wrapper parameters outward, call site by call site, recorded in `via` (innermost first).
    for (const frame of via) {
      paths = folder.substitute(paths, frame.fn, frame.call.arguments, frame.module, 0);
      methods = folder.substituteMethods(methods, frame.fn, frame.call.arguments, frame.module, 0);
    }

    // Only a parameter that shapes the route or method makes the enclosing function a wrapper worth following:
    // `${base}/api/x` already names its route, whatever base URL the caller passes.
    const markerFns = new Set();
    const routeText = (value) => (value.includes('/api/') ? value.slice(value.indexOf('/api/')) : value);
    for (const value of [...paths.map(routeText), ...methods]) {
      if (typeof value !== 'string') continue;
      for (const match of value.matchAll(/\{[pm](\d+):\d+/g)) markerFns.add(Number(match[1]));
    }
    const fn = [...markerFns].sort((a, b) => a - b).map((id) => folder.fnById[id])
      .find((candidate) => functionName(candidate, folder.fnModules.get(candidate).parents));
    let followed = false;
    if (fn && via.length < MAX_DEPTH) {
      const owner = folder.fnModules.get(fn);
      const name = functionName(fn, owner.parents);
      const key = [{ module, call }, ...via].map((frame) => `${frame.module.file}@${frame.call.start}`).join('>');
      if (wrappersDone.has(key)) continue;
      wrappersDone.add(key);
      // Same-module callers, then modules that import the wrapper from its file or a barrel re-exporting it.
      const callers = [{ module: owner, localName: name }];
      if (owner.exported.has(name)) {
        callers.push(...importersOf(owner, name));
        // Newly parsed modules need function ids; existing ids keep their values because modules only append.
        if (folder.fnById.length !== [...modules.values()].reduce((sum, m) => sum + m.functions.length, 0)) folder = createFolder(modules);
      }
      for (const { module: callerModule, localName } of callers) {
        for (const callerCall of callerModule.calls) {
          if (callerCall.callee.type !== 'Identifier' || callerCall.callee.name !== localName) continue;
          // The callee must be the wrapper itself: its own binding in its module, an unshadowed import elsewhere.
          const binding = lookup(localName, callerCall.callee, callerModule);
          if (callerModule === owner ? binding?.fn !== fn : binding !== null) continue;
          queue.push({ module, call, indexes: [urlIndex, optionsIndex], via: [...via, { fn, call: callerCall, module: callerModule }] });
          followed = true;
        }
      }
    }
    // A wrapper nothing calls still names whatever route text it holds; its parameters stay dynamic.
    if (followed) continue;

    // Name the call that writes the path: the outermost one passing literal path text (`request(peer, '/visit')`),
    // else the innermost one whose top-level function builds `/api/` text, not a loop that only forwards a variable.
    const frames = [{ call, module }, ...via];
    const site = frames.findLast((frame) => frame.call.arguments.some((arg) => arg.type === 'StringLiteral' || arg.type === 'TemplateLiteral'))
      ?? frames.find((frame) => topLevelText(frame).includes('/api/'))
      ?? frames.at(-1);
    const line = site.module.source.slice(0, site.call.start).split('\n').length;
    for (const value of folder.expandLookups(paths, { final: true })) {
      // Cut the query and fragment first: `/health?next=/api/items` requests /health, not an API route.
      const pathname = value.replace(PARAM_MARKER, DYNAMIC).split(/[?#]/, 1)[0];
      const at = pathname.indexOf('/api/');
      if (at === -1) continue;
      // `&` never occurs in a route; it appears when a query separator was folded from a different branch.
      const path = pathname.slice(at).split('&', 1)[0]
        .split('/').map((segment) => (segment.includes('{') ? ':p' : segment)).join('/')
        .replace(/\/+$/, '');
      for (const method of methods) {
        const resolved = typeof method === 'string' && !method.startsWith('{') ? method : null;
        const key = `${resolved} ${path} ${site.module.file}:${line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ method: resolved, path, file: site.module.file, line });
      }
    }
  }
  return results.sort((a, b) => a.path.localeCompare(b.path) || a.file.localeCompare(b.file) || a.line - b.line);
}
