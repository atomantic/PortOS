/**
 * Static scanner for the URL paths the browser client asks the server for.
 *
 * The client's ~87 `apiX.js` wrappers are where a browser mostly learns which
 * server route a feature lives at (components, hooks and pages also call `fetch`,
 * `EventSource` and `api.<verb>` directly, and services build URL strings for
 * `href`/`src`), and their co-located tests assert the wrapper
 * produced the string the wrapper produces — nothing compares those strings to
 * the routes `server/index.js` actually mounts. `apiRouteParity.test.js` closes
 * that gap by diffing this scanner's output against the server-side route
 * inventory `apiRouteGraph.js` derives from the mounted routers; this module
 * is only the client half.
 *
 * Why a source scan rather than importing the modules: `apiCore.request` builds
 * its URL at call time from arguments the wrapper supplies, so the paths exist
 * only as expressions until someone calls them, and a server-suite test cannot
 * import a client module anyway (different workspace, different vitest env).
 * The scan therefore constant-folds those expressions: string and template
 * literals, module-local path helpers (`loomPath(id, '/episodes')`), ternaries,
 * and path callbacks passed to shared service factories. Anything it cannot
 * fold is reported as unresolved, so a new wrapper shape cannot quietly shrink
 * the guard.
 *
 * The scan carries its own small lexer rather than reusing `sourceScan.js`:
 * that module's primitives exist to find CODE constructs, so `blankLiterals`
 * blanks literal content to spaces — which is exactly the text this scan has to
 * read — and its `blankComments` is line-based, which shifts the offsets a
 * balanced expression scan depends on.
 *
 * Two passes, with different strictness (#18656):
 *
 * 1. The forward check reads request, rawFetch, api.<verb> and API_BASE fetch calls in
 *    client/src/services/api*.js. It reports paths it cannot fold as unresolved.
 * 2. The reverse check reads all client sources. It ignores API wrapper exports
 *    that production code never imports or references, then matches calls by
 *    path and method. Standalone URL literals count with an unknown method.
 *    These wider references cannot fail the forward check.
 *
 * How the reverse check tells a call site from a mention: comments are blanked first, test
 * files are never read, and a literal counts only when the whole literal IS the URL
 * (a prose string like `'GET /api/x'` or `'/api/x is gone'` does not start with the
 * prefix or has whitespace in its path). Literals that are an operand of a
 * comparison or a string-matching call (`=== '/api/x'`, `.startsWith('/api/')`,
 * `case`) or sit inside a `console.*(` call are skipped. What remains is a URL the
 * code builds, hands to `fetch`/`EventSource`/`href`/`src` or returns from a
 * builder; a mention that still has that exact shape is indistinguishable from a
 * call statically, so the matcher stays permissive only in that direction.
 *
 * Nothing here records a line number in a checked-in artifact — the results are
 * computed fresh in the test and used only to name a failing call site.
 */

import { parse } from '@babel/parser';
import { treeEntryPath, walkTreeSync } from '../../lib/walkTree.js';
import { readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { escapeRegExp } from '../../lib/textUtils.js';

/** The reference pass reads every non-test source file under here. */
const CLIENT_SRC_DIR = 'client/src';
const CLIENT_SOURCE_FILE = /\.(?:js|jsx)$/;
const CLIENT_TEST_FILE = /(?:\.(?:test|spec)\.[jt]sx?$|(?:^|\/)(?:__tests__|__mocks__|test)\/)/;

/**
 * `apiCore.js` is the transport itself — its `request(endpoint, …)` calls take a
 * caller-supplied path by design, so scanning it would only produce noise.
 */
const TRANSPORT_MODULE = 'apiCore.js';
const API_MODULE = /^services\/api.*\.js$/;
const isScannedWrapper = (file) => API_MODULE.test(file) && file !== `services/${TRANSPORT_MODULE}`;

/** Calls whose first argument may identify a PortOS API route. */
const REQUEST_CALL = /(?<![.\w$])(request|rawFetch|fetch|EventSource|api\.(?:get|post|put|patch|delete))\s*\(/g;
const API_BASE_SCOPE = new Map([['API_BASE', ['']]]);

/**
 * Stand-in for an interpolated value the scan cannot fold to a literal (an id,
 * a query string, a `URLSearchParams`). Braces never occur in a route path, so
 * the marker cannot collide with real path text.
 */
const DYNAMIC = '{dyn}';

/** Every `:param` segment normalizes to this, on both sides of the diff. */
const PARAM_SEGMENT = ':p';

const MAX_DEPTH = 8;

const skipQuoted = (source, start, quote) => {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === quote) return i + 1;
    i++;
  }
  return i;
};

/**
 * Skip a template literal whole, returning the index just past its closing
 * backtick. `depth` counts open braces INSIDE an interpolation, not just `${`
 * — an object literal in there (`${new URLSearchParams({ repoPath })}`) closes
 * a brace the scan never opened, and a counter that only tracked `${` fell out
 * of the interpolation early and then treated the next backtick as the
 * literal's end. A backtick reached while inside an interpolation starts a
 * NESTED template, skipped by recursion.
 */
const skipTemplate = (source, start) => {
  let i = start + 1;
  let depth = 0;
  while (i < source.length) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === '$' && source[i + 1] === '{') { depth += 1; i += 2; continue; }
    if (depth > 0 && source[i] === '{') { depth += 1; i++; continue; }
    if (depth > 0 && source[i] === '}') { depth -= 1; i++; continue; }
    if (source[i] === '`') {
      if (depth === 0) return i + 1;
      i = skipTemplate(source, i);
      continue;
    }
    if (depth > 0 && (source[i] === "'" || source[i] === '"')) { i = skipQuoted(source, i, source[i]); continue; }
    i++;
  }
  return i;
};

/**
 * Replace every comment with spaces, preserving offsets and newlines so line
 * numbers and the balanced-scan below stay accurate. A `//` inside a string or
 * template literal (`'https://…'`) must not start a comment, which is why this
 * walks quote state rather than running a regex.
 */
function stripComments(source) {
  const out = source.split('');
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === '/' && source[i + 1] === '/') {
      let end = i;
      while (end < source.length && source[end] !== '\n') end++;
      for (let k = i; k < end; k++) out[k] = ' ';
      i = end;
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      const found = source.indexOf('*/', i + 2);
      const end = found === -1 ? source.length : found + 2;
      for (let k = i; k < end; k++) if (out[k] !== '\n') out[k] = ' ';
      i = end;
      continue;
    }
    if (char === "'" || char === '"') { i = skipQuoted(source, i, char); continue; }
    if (char === '`') { i = skipTemplate(source, i); continue; }
    i++;
  }
  return out.join('');
}

const CLOSERS = { '(': ')', '[': ']', '{': '}' };

/**
 * Read forward from `start` until a top-level character in `stops`, or the
 * bracket that closes the enclosing group. Strings, template literals, and
 * nested brackets are skipped whole, so a comma inside `f(a, b)` or `${x ? 1 : 2}`
 * does not terminate the scan.
 */
function scanTo(source, start, stops) {
  const stack = [];
  let i = start;
  while (i < source.length) {
    const char = source[i];
    if (char === "'" || char === '"') { i = skipQuoted(source, i, char); continue; }
    if (char === '`') { i = skipTemplate(source, i); continue; }
    if (CLOSERS[char]) { stack.push(CLOSERS[char]); i++; continue; }
    if (char === ')' || char === ']' || char === '}') {
      if (stack.length === 0) return { text: source.slice(start, i), end: i };
      stack.pop();
      i++;
      continue;
    }
    if (stack.length === 0 && stops.includes(char)) return { text: source.slice(start, i), end: i };
    i++;
  }
  return { text: source.slice(start), end: source.length };
}

function splitArguments(text) {
  const args = [];
  let i = 0;
  while (i <= text.length) {
    const { text: arg, end } = scanTo(text, i, [',']);
    args.push(arg.trim());
    if (end >= text.length) break;
    i = end + 1;
  }
  return args;
}

const parseParameter = (text) => {
  const { text: before, end } = scanTo(text, 0, ['=']);
  const name = before.trim();
  return {
    name: /^[A-Za-z_$][\w$]*$/.test(name) ? name : null,
    fallback: end < text.length ? text.slice(end + 1).trim() : null,
  };
};

/**
 * Collect module-level `const name = (args) => <expression>;` path helpers.
 * Block-bodied arrows are skipped: their result is a statement sequence, not an
 * expression this scanner can fold, and the call sites that use one land in
 * `unresolved` where they are visible.
 */
function parsePathHelpers(source) {
  const helpers = new Map();
  const declaration = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*\(/g;
  for (const match of source.matchAll(declaration)) {
    const parenStart = match.index + match[0].length;
    const { text: parameterText, end } = scanTo(source, parenStart, []);
    const arrow = source.slice(end + 1).match(/^\s*=>\s*/);
    if (!arrow) continue;
    const bodyStart = end + 1 + arrow[0].length;
    if (source[bodyStart] === '{') continue;
    // Bounded by the declaration's own semicolon, NOT by the newline: a concise
    // body wrapped across lines would otherwise be truncated to its first line
    // and fold to a WRONG path instead of failing loudly.
    const { text: body } = scanTo(source, bodyStart, [';']);
    helpers.set(match[1], {
      parameters: splitArguments(parameterText).map(parseParameter),
      body: body.trim(),
    });
  }
  return helpers;
}

const stringLiteralValue = (expression) => {
  const match = expression.match(/^(['"])((?:\\.|[^\\])*)\1$/s);
  return match ? match[2].replace(/\\(.)/g, '$1') : null;
};

/**
 * Fold a path expression to the set of strings it can produce, or `null` when
 * the shape is not one this scanner understands. A ternary contributes both
 * branches, so `seriesId ? '/x?s=1' : '/x'` yields both.
 */
function resolvePathExpression(expression, { helpers, scope = new Map(), depth = 0 } = {}) {
  const text = (expression ?? '').trim();
  if (!text || depth > MAX_DEPTH) return null;

  const literal = stringLiteralValue(text);
  if (literal !== null) return [literal];

  if (text.startsWith('`') && skipTemplate(text, 0) === text.length) {
    return resolveTemplate(text, { helpers, scope, depth });
  }

  if (/^[A-Za-z_$][\w$]*$/.test(text)) return scope.get(text) ?? null;

  const condition = scanTo(text, 0, ['?']);
  if (condition.end < text.length && text[condition.end + 1] !== '.') {
    const rest = text.slice(condition.end + 1);
    const branch = scanTo(rest, 0, [':']);
    if (branch.end < rest.length) {
      const consequent = resolvePathExpression(branch.text, { helpers, scope, depth: depth + 1 });
      const alternate = resolvePathExpression(rest.slice(branch.end + 1), { helpers, scope, depth: depth + 1 });
      if (!consequent || !alternate) return null;
      return [...consequent, ...alternate];
    }
  }

  // `request(...scoped('/privacy/vault', options))` — the helper returns the
  // whole `[path, options]` ARGUMENT PAIR, so the request path is the helper's
  // own first argument. (It may append a query string; normalization drops it.)
  if (text.startsWith('...')) {
    const spread = text.slice(3).trimStart();
    const spreadCall = spread.match(/^([A-Za-z_$][\w$]*)\s*\(/);
    if (!spreadCall) return null;
    const [first] = splitArguments(scanTo(spread, spreadCall[0].length, []).text);
    return resolvePathExpression(first, { helpers, scope, depth: depth + 1 });
  }

  const call = text.match(/^([A-Za-z_$][\w$]*)\s*\(/);
  const helper = call && helpers?.get(call[1]);
  if (helper) {
    const args = splitArguments(scanTo(text, call[0].length, []).text);
    const inner = new Map();
    for (const [index, parameter] of helper.parameters.entries()) {
      if (!parameter.name) continue;
      // splitArguments yields '' for a position the call omitted, so `||` (not `??`)
      // is what falls through to the parameter's default expression.
      const argument = args[index] || parameter.fallback;
      inner.set(
        parameter.name,
        argument == null ? [DYNAMIC] : (resolvePathExpression(argument, { helpers, scope, depth: depth + 1 }) ?? [DYNAMIC]),
      );
    }
    return resolvePathExpression(helper.body, { helpers, scope: inner, depth: depth + 1 });
  }

  return null;
}

function resolveTemplate(text, context) {
  const body = text.slice(1, -1);
  let prefixes = [''];
  let chunk = '';
  let i = 0;
  while (i < body.length) {
    if (body[i] === '\\') { chunk += body[i + 1] ?? ''; i += 2; continue; }
    if (body[i] === '$' && body[i + 1] === '{') {
      const { text: inner, end } = scanTo(body, i + 2, []);
      const values = resolvePathExpression(inner, { ...context, depth: context.depth + 1 }) ?? [DYNAMIC];
      prefixes = prefixes.flatMap((prefix) => values.map((value) => prefix + chunk + value));
      chunk = '';
      i = end + 1;
      continue;
    }
    chunk += body[i];
    i++;
  }
  return prefixes.map((prefix) => prefix + chunk);
}

/**
 * Turn one folded string into the `/api/...` path shape the server catalog uses,
 * or `null` when it is not a request path at all.
 *
 * A segment that is entirely dynamic becomes `:p`. A dynamic tail fused onto the
 * END of the last static segment is a query-string builder — `…/projections${qs(f)}`
 * where `qs` returns `'?a=b'` or `''` — so the marker is dropped rather than
 * swallowing the segment. A dynamic fused anywhere else is a genuinely variable
 * segment and normalizes to `:p`.
 */
function normalizeClientPath(raw) {
  const withoutQuery = raw.split('?')[0].split('#')[0];
  if (!withoutQuery.startsWith('/')) return null;
  const segments = withoutQuery.split('/').filter(Boolean);
  const normalized = segments.map((segment, index) => {
    if (!segment.includes(DYNAMIC)) return segment;
    if (segment === DYNAMIC) return PARAM_SEGMENT;
    const isTrailingSuffix = index === segments.length - 1
      && segment.endsWith(DYNAMIC)
      && !segment.slice(0, -DYNAMIC.length).includes(DYNAMIC);
    return isTrailingSuffix ? segment.slice(0, -DYNAMIC.length) : PARAM_SEGMENT;
  });
  return `/api${normalized.map((segment) => `/${segment}`).join('')}`;
}

/** Collapse a server catalog path's named params so both sides compare equal. */
const normalizeServerPath = (path) =>
  path.split('/').map((segment) => (segment.startsWith(':') ? PARAM_SEGMENT : segment)).join('/');

const isWildcard = (segment) => segment.startsWith('*');

/**
 * Express 5 wildcard segments (`/apps/:id/documents/*docPath`) swallow one or
 * more path segments, so the client's `…/documents/:p/:p` is a legitimate match
 * for them and plain string equality is not. Only wildcard routes need the
 * regex; everything else stays in an O(1) Set.
 */
const wildcardMatcher = (path) => new RegExp(`^${
  path.split('/').filter(Boolean)
    .map((segment) => (isWildcard(segment) ? '[^/]+(?:/[^/]+)*' : escapeRegExp(segment)))
    .map((pattern) => `/${pattern}`)
    .join('')
}$`);

/** A literal operand of a comparison or a string-matching call is a test on a URL, not a request for it. */
const MATCHING_CONTEXT = /(?:\.(?:startsWith|endsWith|includes|indexOf|lastIndexOf|replace|replaceAll|match|split|test)\s*\(\s*|[=!]==?\s*|\bcase\s+)$/;

/** Keep a reference only when it names at least one static segment under `/api`. */
const isNamedApiPath = (path) => path !== null && (path.split('/')[2] ?? PARAM_SEGMENT) !== PARAM_SEGMENT;

/**
 * Fold one string or template literal into the `/api/...` path it is the whole
 * URL of, or `null` when it is anything else. The raw literal must BEGIN with
 * `/api/` or `${API_BASE}/`, and its path (up to the query) must hold no
 * whitespace — prose that merely mentions a route fails one or the other. A
 * trailing `/` is a prefix a caller appends an id to (`'/api/x/' + id`).
 */
function foldReferencedLiteral(literal, context) {
  const quoted = stringLiteralValue(literal);
  const isApiBase = literal.startsWith('`${API_BASE}/');
  if (quoted === null && !isApiBase && !/^`(?:\$\{[\w$.]+\})?\/api(?:\/|\$\{)/.test(literal)) return null;
  if (quoted !== null && !quoted.startsWith('/api/')) return null;
  const values = quoted !== null ? [quoted] : resolveTemplate(literal, context);
  const paths = values
    .map((value) => (isApiBase || !/^(?:\{dyn\})?\/api\//.test(value) ? (isApiBase ? value : null) : value.replace(/^(?:\{dyn\})?\/api(?=\/)/, '')))
    .filter((value) => value !== null)
    .filter((value) => !/\s/.test(value.split(/[?#]/)[0]))
    .map((value) => normalizeClientPath(value.endsWith('/') ? `${value}${DYNAMIC}` : value))
    .filter(isNamedApiPath);
  return paths.length ? paths : null;
}

/**
 * A missing options argument uses the transport default. Later properties override earlier ones, so a
 * spread after a literal `method:` could in theory replace it; the scanner keeps the literal because
 * `findWrapperCallsPassingMethod` proves, for named and namespace imports and same-module calls, that no caller
 * supplies a `method` through an options argument it can resolve. A spread with no
 * literal method before it, a computed key or a method-named accessor leaves the method unknown.
 */
function readMethod(options, defaultMethod) {
  if (!options) return defaultMethod;
  if (!options.startsWith('{')) return null;
  const { text, end } = scanTo(options, 1, []);
  if (end !== options.length - 1 || options[end] !== '}') return null;

  let method = defaultMethod;
  let literal = false;
  for (const property of splitArguments(text)) {
    const { text: key, end: colon } = scanTo(property, 0, [':']);
    const name = key.trim();
    if (name.startsWith('...')) {
      if (!literal) method = null;
    } else if (name.startsWith('[')) {
      method = null;
      literal = false;
    } else if (name === 'method' || stringLiteralValue(name) === 'method') {
      const value = property.slice(colon + 1).trim();
      literal = /^(['"`])[A-Za-z]+\1$/.test(value);
      method = literal ? value.slice(1, -1).toUpperCase() : null;
    } else if (/^(?:(?:get|set)\s+)?method\s*\(/.test(name)) {
      method = null;
      literal = false;
    }
  }
  return method;
}

/** A wrapper that hands its own `options` parameter to the transport adds no method of its own. */
const FORWARDED_OPTIONS = /^(?:options|opts)$/;

function callMethod(call, expression, argsAfterPath, forwardsOptions) {
  if (call === 'EventSource') return 'GET';
  if (expression.startsWith('...')) return null;
  const defaultMethod = call.startsWith('api.') ? call.slice(4).toUpperCase() : 'GET';
  const optionsAt = /^(POST|PUT|PATCH)$/.test(defaultMethod) ? 1 : 0;
  if (optionsAt === 1 && argsAfterPath[0]?.startsWith('...')) return null;
  const options = argsAfterPath[optionsAt];
  if (forwardsOptions && FORWARDED_OPTIONS.test(options ?? '')) return defaultMethod;
  return readMethod(options, defaultMethod);
}

/**
 * Find calls to a directly imported factory with one inline path callback.
 * Keep unknown callbacks in
 * the set so a partially foldable factory still reports unresolved requests.
 */
function apiFactoryCalls(files) {
  const calls = new Map();
  for (const [file, source] of files) {
    if (!API_MODULE.test(file)) continue;
    const imports = /\bimport\s*\{\s*(create\w+)\s*\}\s*from\s*['"]\.\/(api\w+\.js)['"]/g;
    for (const [, name, module] of source.matchAll(imports)) {
      const key = `services/${module}:${name}`;
      for (const call of source.matchAll(new RegExp(`(?<![.\\w$])${name}\\s*\\(`, 'g'))) {
        const { text } = scanTo(source, call.index + call[0].length, [',']);
        const arrow = text.trim().match(/^(?:\(\s*([\w$]+)\s*\)|([\w$]+))\s*=>\s*(.+)$/s);
        const callback = arrow ? { parameters: [parseParameter(arrow[1] ?? arrow[2])], body: arrow[3] } : null;
        if (!calls.has(key)) calls.set(key, []);
        calls.get(key).push(callback);
      }
    }
  }
  return calls;
}

function apiFactoryScopes(source, file, helpers, calls) {
  const scopes = [];
  const factories = /^export function (create\w+)\(([\w$]+)\)\s*\{/gm;
  for (const declaration of source.matchAll(factories)) {
    const [, name, parameter] = declaration;
    const callbacks = calls.get(`${file}:${name}`);
    if (!callbacks) continue;
    const start = declaration.index + declaration[0].length;
    const { end } = scanTo(source, start, []);
    const variants = callbacks.map(callback =>
      callback ? new Map([...helpers, [parameter, callback]]) : helpers);
    scopes.push({ start, end, variants });
  }
  return scopes;
}

function scanFile(source, { file, forward, paths, unresolved, referenced, factoryCalls }) {
  const helpers = parsePathHelpers(source);
  const context = { helpers, scope: API_BASE_SCOPE };
  // `options` is the wrapper's own parameter unless the module declares a local of that name.
  const forwardsOptions = isScannedWrapper(file) && !/\b(?:const|let|var)\s+(?:options|opts)\b/.test(source);
  const factoryScopes = isScannedWrapper(file) ? apiFactoryScopes(source, file, helpers, factoryCalls) : [];

  // Literal spans first: a call-shaped text INSIDE a string (`'api.get("/x")'` in help text or a log)
  // is a mention, so the verb scan below skips matches that start inside one.
  const literals = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char !== "'" && char !== '"' && char !== '`') { i++; continue; }
    const end = char === '`' ? skipTemplate(source, i) : skipQuoted(source, i, char);
    // A quote that does not close on its own line is an apostrophe in JSX text, not a literal.
    if (char !== '`' && source.slice(i, end).includes('\n')) { i++; continue; }
    literals.push([i, end]);
    i = end;
  }
  const insideLiteral = (index) => literals.some(([from, to]) => index > from && index < to);

  const callArguments = [];
  for (const match of source.matchAll(REQUEST_CALL)) {
    if (insideLiteral(match.index)) continue;
    const call = match[1];
    const start = match.index + match[0].length;
    const { text, end } = scanTo(source, start, [',']);
    const expression = text.trim();
    const usesApiBase = /\bAPI_BASE\b/.test(expression);
    const checkForward = forward && call !== 'EventSource' && (call !== 'fetch' || usesApiBase);
    const factory = factoryScopes.find(scope => match.index >= scope.start && match.index < scope.end);
    const values = factory
      ? factory.variants.flatMap(variant => resolvePathExpression(expression, { ...context, helpers: variant }) ?? [DYNAMIC])
      : (resolvePathExpression(expression, context)
        ?? (isScannedWrapper(file) && /^[A-Za-z_$][\w$]*$/.test(expression)
          ? resolveForwardedParameter(source, match.index, expression, context) : null));
    const directUrl = call === 'fetch' || call === 'EventSource';
    const resolved = (values ?? []).map((value) => {
      if (!directUrl) return normalizeClientPath(value);
      if (value.startsWith('/api/')) return normalizeClientPath(value.slice(4));
      return usesApiBase ? normalizeClientPath(value) : null;
    }).filter((path) => path !== null);
    const callPaths = resolved.filter(isNamedApiPath);
    if (directUrl && !callPaths.length) callPaths.push(...(foldReferencedLiteral(expression, context) ?? []));
    const argsAfterPath = source[end] === ',' ? splitArguments(scanTo(source, end + 1, []).text) : [];
    const method = callMethod(call, expression, argsAfterPath, forwardsOptions);
    for (const path of callPaths) referenced.push({ path, method });
    if (callPaths.length) callArguments.push([start, end]);

    if (checkForward) {
      const site = { file: `${CLIENT_SRC_DIR}/${file}`, line: lineOf(source, match.index), expression: expression.replace(/\s+/g, ' ') };
      for (const path of resolved) paths.push({ ...site, path, method });
      if (!resolved.length || resolved.length < (values?.length ?? 0)) unresolved.push(site);
    }
  }

  const loggingSpans = [...source.matchAll(/\bconsole\.\w+\s*\(/g)]
    .map((match) => [match.index, scanTo(source, match.index + match[0].length, []).end]);
  for (const [from, to] of literals) {
    const insideLog = loggingSpans.some(([start, stop]) => from > start && from < stop);
    if (insideLog || MATCHING_CONTEXT.test(source.slice(Math.max(0, from - 40), from))) continue;
    // The call has already supplied a method for its URL. A second, unknown-method
    // reference from the same argument would hide uncalled methods again.
    if (callArguments.some(([start, end]) => from >= start && to <= end)) continue;
    for (const path of foldReferencedLiteral(source.slice(from, to), context) ?? []) {
      referenced.push({ path, method: null });
    }
  }
}

/**
 * Module-local helpers that forward a `path` PARAMETER into `request(path, …)`
 * (apiTimeline's `importFile`): the path lives at the helper's call sites, so
 * fold the argument each caller passes in that position. Returns `null` when the
 * expression is not a parameter of an earlier helper or any call site is unfoldable,
 * which leaves the site `unresolved` for the caller to declare.
 */
function resolveForwardedParameter(source, siteIndex, name, context) {
  const declaration = /(?:^|\n)[ \t]*(?:export\s+)?(?:(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(|(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\()/g;
  let helper = null;
  for (const match of source.slice(0, siteIndex).matchAll(declaration)) {
    const { text } = scanTo(source, match.index + match[0].length, []);
    const position = splitArguments(text).map(parseParameter).findIndex((parameter) => parameter.name === name);
    if (position !== -1) helper = { name: match[1] ?? match[2], position, declaredAt: match.index };
  }
  if (!helper) return null;
  const calls = [...source.matchAll(new RegExp(`(?<![.\\w$])${escapeRegExp(helper.name)}\\s*\\(`, 'g'))]
    .filter((call) => call.index > helper.declaredAt + 1 && !/(?:function\s+|(?:const|let)\s+)$/.test(source.slice(Math.max(0, call.index - 12), call.index)));
  const values = [];
  for (const call of calls) {
    const args = splitArguments(scanTo(source, call.index + call[0].length, []).text);
    const folded = resolvePathExpression(args[helper.position], context);
    if (!folded) return null;
    values.push(...folded);
  }
  return values.length ? values : null;
}

const lineOf = (source, index) => source.slice(0, index).split('\n').length;

/** Every non-test `.js`/`.jsx` under client/src, relative to it. */
const listClientSourceFiles = (repoRoot) => {
  const root = join(repoRoot, CLIENT_SRC_DIR);
  // Only physical source files under client/src form the API inventory.
  return walkTreeSync(root)
    .filter(entry => entry.isFile())
    .map(entry => relative(root, treeEntryPath(entry)).split(sep).join('/'))
    .filter(file => CLIENT_SOURCE_FILE.test(file) && !CLIENT_TEST_FILE.test(file))
    .sort();
};

/**
 * Find local wrapper declarations with no production import, re-export or
 * same-module reference. Namespace property reads identify their export. A
 * namespace passed around as a value or obtained by dynamic import can reach any export.
 * The path scanner can then ignore a dead wrapper's calls AND URL literals
 * without changing how it folds a live request.
 */
function unusedApiDeclarations(files) {
  const wrapperFiles = new Set(files.map(([file]) => file).filter(isScannedWrapper));
  const imports = new Map();
  const declarations = new Map();
  const reexports = [];

  for (const [file, source] of files) {
    const wrapper = wrapperFiles.has(file);
    // Only relative specifiers ending in an API module name can reach these files.
    if (!wrapper && !/['"]\.[^'"\n]*\/api[^/'"\n]*['"]/.test(source)) continue;
    const { program, tokens } = parse(source, { sourceType: 'module', sourceFilename: file, plugins: ['jsx'], tokens: wrapper, attachComment: false });
    const resolveModule = (specifier) => {
      if (!specifier?.startsWith('.')) return null;
      const target = posix.normalize(posix.join(posix.dirname(file), specifier));
      return target.endsWith('.js') ? target : `${target}.js`;
    };
    const recordImport = (target, name) => {
      if (!wrapperFiles.has(target)) return;
      if (!imports.has(target)) imports.set(target, new Set());
      imports.get(target).add(name);
    };

    const locals = new Map();
    const exports = new Map();
    const namespaces = new Map();
    for (const statement of program.body) {
      if (statement.source) {
        const target = resolveModule(statement.source.value);
        if (!wrapperFiles.has(target)) continue;
        if (statement.type === 'ExportAllDeclaration') {
          recordImport(target, '*');
          continue;
        }
        for (const specifier of statement.specifiers) {
          if (specifier.type === 'ImportNamespaceSpecifier') {
            namespaces.set(specifier.local.name, target);
            continue;
          }
          const binding = specifier.imported ?? specifier.local;
          const name = specifier.type === 'ImportDefaultSpecifier' ? 'default' : binding?.name ?? binding?.value ?? '*';
          if (wrapper && specifier.exported) {
            reexports.push({ file, exported: specifier.exported.name ?? specifier.exported.value, target, name });
          } else {
            recordImport(target, name);
          }
        }
        continue;
      }
      if (!wrapper) continue;
      const exportNamed = statement.type === 'ExportNamedDeclaration';
      const exportDefault = statement.type === 'ExportDefaultDeclaration';
      const declaration = exportNamed || exportDefault ? statement.declaration : statement;
      if (exportDefault) {
        exports.set('default', declaration.type === 'Identifier'
          ? { local: declaration.name }
          : { span: declaration, local: declaration.id?.name });
      }
      for (const binding of declaration?.declarations ?? [declaration]) {
        if (binding?.id?.type !== 'Identifier') continue;
        locals.set(binding.id.name, binding);
        if (exportNamed) exports.set(binding.id.name, { local: binding.id.name });
      }
      for (const { exported, local } of statement.specifiers ?? []) {
        exports.set(exported.name ?? exported.value, { local: local.name });
      }
    }

    function visit(node, parent) {
      if (!node?.type || node.type === 'ImportDeclaration') return;
      if (node.type === 'ImportExpression') recordImport(resolveModule(node.source.value), '*');
      if (node.type === 'Identifier' && namespaces.has(node.name)) {
        const member = parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression';
        if (member && parent.object === node) {
          const key = parent.computed ? (parent.property.type === 'StringLiteral' ? parent.property.value : '*') : parent.property.name;
          recordImport(namespaces.get(node.name), key);
        } else if (!member || parent.computed) {
          recordImport(namespaces.get(node.name), '*');
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(item => visit(item, node));
        else visit(child, node);
      }
    }
    if (namespaces.size || /\bimport\s*\(/.test(source)) visit(program);

    if (!wrapper) continue;
    const exportLists = program.body.filter(statement =>
      statement.type === 'ExportNamedDeclaration' && !statement.declaration
      || statement.type === 'ExportDefaultDeclaration' && statement.declaration.type === 'Identifier');
    const identifiers = new Map();
    for (const token of tokens) {
      if (token.type.label !== 'name' || !locals.has(token.value)) continue;
      if (exportLists.some(statement => token.start >= statement.start && token.start < statement.end)) continue;
      if (!identifiers.has(token.value)) identifiers.set(token.value, []);
      identifiers.get(token.value).push(token.start);
    }
    declarations.set(file, [...exports].flatMap(([name, { span: explicitSpan, local }]) => {
      const span = explicitSpan ?? locals.get(local);
      if (!span || identifiers.get(local)?.some(start => start < span.start || start >= span.end)) return [];
      return [{ name, start: span.start, end: span.end }];
    }));
  }

  // Propagate live named re-exports through wrapper barrels.
  let changed;
  do {
    changed = false;
    for (const { file, exported, target, name } of reexports) {
      const through = imports.get(file);
      if (!through?.has('*') && !through?.has(exported)) continue;
      if (!imports.has(target)) imports.set(target, new Set());
      const names = imports.get(target);
      if (names.has(name)) continue;
      names.add(name);
      changed = true;
    }
  } while (changed);

  return new Map([...declarations].map(([file, bindings]) => {
    const imported = imports.get(file);
    const liveStarts = new Set(bindings.filter(({ name }) => imported?.has(name)).map(({ start }) => start));
    return [file, imported?.has('*') ? [] : bindings.filter(({ start }) => !liveStarts.has(start))];
  }));
}

function blankUnusedDeclarations(source, declarations) {
  let result = source;
  const spans = new Map(declarations.map(({ start, end }) => [start, end]));
  for (const [start, end] of spans) {
    result = result.slice(0, start) + source.slice(start, end).replace(/[^\r\n]/g, ' ') + result.slice(end);
  }
  return result;
}

/**
 * Scan the client and return the `/api/...` paths its service modules request
 * (`paths`, `unresolved`) and the wider set any client file references (`referenced`).
 *
 * `sources` injects `{ 'apiThing.js': '<source>' }` instead of reading the tree —
 * the parity test's bypass probes use it to prove the matcher still reports a
 * path the server does not mount.
 */
export function scanClientApiPaths({ repoRoot, sources } = {}) {
  const files = sources
    ? Object.entries(sources).filter(([file]) => !CLIENT_TEST_FILE.test(file))
    : listClientSourceFiles(repoRoot).map((file) => [file, readFileSync(join(repoRoot, CLIENT_SRC_DIR, file), 'utf8')]);
  // Probe sources may name a wrapper without its services/ prefix.
  const normalized = files.map(([name, source]) => [
    sources && !name.includes('/') ? `services/${name}` : name, source,
  ]);
  const unused = unusedApiDeclarations(normalized);
  const stripped = normalized.map(([file, source]) => [file, stripComments(source)]);
  const liveSources = new Map(stripped.map(([file, source]) =>
    [file, blankUnusedDeclarations(source, unused.get(file) ?? [])]));
  const factoryCalls = apiFactoryCalls(stripped);
  const liveFactoryCalls = apiFactoryCalls(liveSources);
  const sameFactories = JSON.stringify([...factoryCalls]) === JSON.stringify([...liveFactoryCalls]);

  const paths = [];
  const unresolved = [];
  const referenced = [];
  for (const [file, source] of stripped) {
    const liveSource = liveSources.get(file);
    const scannedWrapper = isScannedWrapper(file);
    const needsSeparateForward = scannedWrapper && (liveSource !== source || !sameFactories);
    if (needsSeparateForward) {
      scanFile(source, { file, forward: true, paths, unresolved, referenced: [], factoryCalls });
    }
    scanFile(liveSource, {
      file, forward: scannedWrapper && !needsSeparateForward,
      paths, unresolved, referenced, factoryCalls: liveFactoryCalls,
    });
  }

  return { paths, unresolved, referenced };
}

/**
 * True when an options argument is provably carrying a request method: an object literal with its own `method`
 * key or a computed key, or a bare identifier or spread operand that the same file declares as such an object
 * literal (`const o = { method: 'DELETE' }`). A value the file cannot resolve (a parameter, a call, an import)
 * is not reported: nearly every caller passes one (`options`, `ownWrite()`), and flagging them all would bury
 * the real cases, so that shape stays a documented gap of the guard.
 */
function optionsMayCarryMethod(argument, source, depth = 0) {
  if (!argument || depth > 6) return false;
  if (/^[A-Za-z_$][\w$]*$/.test(argument)) {
    const declaration = source.match(new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(argument)}\\s*=\\s*(?=\\{)`));
    if (!declaration) return false;
    const { text } = scanTo(source, declaration.index + declaration[0].length, [';', '\n']);
    return optionsMayCarryMethod(text.trim(), source, depth + 1);
  }
  if (!argument.startsWith('{')) return false;
  const { text, end } = scanTo(argument, 1, []);
  if (argument[end] !== '}') return false;
  return splitArguments(text).some((property) => {
    if (property.startsWith('...')) return optionsMayCarryMethod(property.slice(3).trim(), source, depth + 1);
    const name = scanTo(property, 0, [':', '(']).text.trim().replace(/^(?:(?:get|set|async)\s+)/, '');
    return name === 'method' || stringLiteralValue(name) === 'method' || name.startsWith('[');
  });
}

/** Index of the `options`/`opts` parameter of every `export const name = (...) =>` / `export function name(...)` wrapper. */
function wrapperOptionsIndexes(files) {
  const indexes = new Map();
  const declaration = /\bexport\s+(?:const\s+([\w$]+)\s*=\s*(?:async\s*)?\(|(?:async\s+)?function\s+([\w$]+)\s*\()/g;
  for (const [file, source] of files) {
    if (!isScannedWrapper(file)) continue;
    for (const match of source.matchAll(declaration)) {
      const parameters = splitArguments(scanTo(source, match.index + match[0].length, []).text);
      const at = parameters.findIndex((parameter) => FORWARDED_OPTIONS.test(parameter.replace(/\s*=.*$/s, '')));
      if (at >= 0) indexes.set(match[1] ?? match[2], at);
    }
  }
  return indexes;
}

/**
 * Client call sites that may override a service wrapper's method through its options argument
 * (`updateThing(id, { method: 'DELETE' })`). `readMethod` keeps a wrapper's literal method over a later
 * `...options` spread and treats a forwarded `options` as the transport default; both are only sound while no
 * caller supplies a `method`. Checked call shapes: a wrapper brought in by a named import (aliases included), a
 * namespace import (`ns.wrapper(`) and a call inside the wrapper's own services module. In each, the argument in
 * the wrapper's `options`/`opts` position must not be an object literal with a `method` or computed key, either
 * written inline, spread in, or held by a variable the same file declares as one. A value the file cannot resolve
 * (a parameter, a call result) is not reported, because nearly every caller passes one. Only that
 * position counts: a `method` key in a data argument (`mergePullRequest(id, { method: 'squash' })`) is a payload
 * field. Not checked: methods on factory-built wrapper objects (`createXApi(...)` results).
 * `sources` injects `{ 'services/apiThing.js': '...', 'components/Panel.jsx': '...' }`.
 */
export function findWrapperCallsPassingMethod({ repoRoot, sources } = {}) {
  const files = (sources
    ? Object.entries(sources).filter(([file]) => !CLIENT_TEST_FILE.test(file))
    : listClientSourceFiles(repoRoot).map((file) => [file, readFileSync(join(repoRoot, CLIENT_SRC_DIR, file), 'utf8')]))
    .map(([file, source]) => [file, stripComments(source)]);
  const optionsAt = wrapperOptionsIndexes(files);
  const declaredIn = new Map();
  const declaredByFile = new Map();
  for (const [file, source] of files) {
    if (!isScannedWrapper(file)) continue;
    for (const [, name] of source.matchAll(/\bexport\s+(?:const|(?:async\s+)?function)\s+([\w$]+)\b/g)) {
      if (!optionsAt.has(name)) continue;
      declaredIn.set(name, file);
      if (!declaredByFile.has(file)) declaredByFile.set(file, []);
      declaredByFile.get(file).push(name);
    }
  }
  const found = [];
  const checkCall = (file, source, name, matchIndex, argsStart) => {
    const args = splitArguments(scanTo(source, argsStart, []).text);
    if (optionsMayCarryMethod(args[optionsAt.get(name)] ?? '', source)) {
      found.push({ file: `${CLIENT_SRC_DIR}/${file}`, line: lineOf(source, matchIndex), call: name });
    }
  };
  for (const [file, source] of files) {
    // Direct local identifier -> wrapper name (named imports + wrappers declared in this module).
    const localNames = new Map();
    for (const [, names, module] of source.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      if (!/(?:^|\/)api[\w-]*(?:\.js)?$/.test(module)) continue;
      for (const part of names.split(',')) {
        const [original, local = original] = part.trim().split(/\s+as\s+/);
        if (optionsAt.has(original)) localNames.set(local, original);
      }
    }
    for (const name of declaredByFile.get(file) ?? []) {
      localNames.set(name, name);
    }
    if (localNames.size > 0) {
      const pattern = new RegExp(`(?<![.\\w$])(${[...localNames.keys()].map(escapeRegExp).join('|')})\\s*\\(`, 'g');
      for (const call of source.matchAll(pattern)) {
        const name = localNames.get(call[1]);
        const sameModule = declaredIn.get(name) === file;
        // The wrapper's own declaration also matches `name(`: it has parameters, never an options value.
        if (sameModule && /\b(?:function\s+|const\s+)[\w$]*\s*$/.test(source.slice(Math.max(0, call.index - 12), call.index + 1))) continue;
        checkCall(file, source, name, call.index, call.index + call[0].length);
      }
    }
    const namespaces = [];
    for (const [, namespace, module] of source.matchAll(/\bimport\s*\*\s*as\s+([\w$]+)\s+from\s*['"]([^'"]+)['"]/g)) {
      if (/(?:^|\/)api[\w-]*(?:\.js)?$/.test(module)) namespaces.push(namespace);
    }
    if (namespaces.length > 0) {
      // Single pass per file instead of compiling one regex per exported wrapper per namespace.
      const nsPattern = new RegExp(`(?<![\\w$.])(?:${namespaces.map(escapeRegExp).join('|')})\\.([\\w$]+)\\s*\\(`, 'g');
      for (const call of source.matchAll(nsPattern)) {
        const name = call[1];
        if (!optionsAt.has(name)) continue;
        checkCall(file, source, name, call.index, call.index + call[0].length);
      }
    }
  }
  return found;
}

/** Client call sites whose path no mounted server route can serve. */
export const findUnmountedClientPaths = (clientPaths, serverPaths) => {
  const normalized = [...serverPaths].map(normalizeServerPath);
  const exact = new Set(normalized.filter((path) => !path.split('/').some(isWildcard)));
  const wildcards = normalized.filter((path) => path.split('/').some(isWildcard)).map(wildcardMatcher);
  return clientPaths.filter(
    (entry) => !exact.has(entry.path) && !wildcards.some((matcher) => matcher.test(entry.path)),
  );
};

/**
 * Mounted server routes no client wrapper path can reach — the reverse of
 * `findUnmountedClientPaths`, returned as one entry per distinct route path with
 * the uncalled methods declared on it.
 *
 * A route counts as reached when a client path matches it segment by segment, where
 * a `:param` (server) or `:p` (client, fully dynamic) segment matches anything and
 * an Express wildcard swallows one or more segments. A client param does NOT reach a
 * server literal when a sibling mounted route (same segment count, same preceding
 * segments) has a param at that position: Express registers the literal as its own
 * handler, so a wrapper for `/jobs/:id` only hits `/jobs/due` by accident, and
 * counting it as a caller hid dead static routes beside every id wrapper (#18655).
 * A known method covers only that method. An unresolved method or standalone
 * URL reference covers any method on a matching path.
 */
export const findUncalledServerRoutes = (serverRoutes, clientPaths) => {
  const clientMethodsByPath = new Map();
  for (const { path, method } of clientPaths) {
    if (!clientMethodsByPath.has(path)) clientMethodsByPath.set(path, new Set());
    clientMethodsByPath.get(path).add(method ?? null);
  }
  const clients = [...clientMethodsByPath].map(([path, methods]) => ({
    segments: path.split('/').filter(Boolean), methods,
  }));
  const isParam = (segment) => segment.startsWith(':');
  const serverSegments = [...new Set(serverRoutes.map((route) => route.path))]
    .map((path) => path.split('/').filter(Boolean))
    .filter((segments) => !segments.some(isWildcard));
  const siblingParamCache = new Map();
  const hasSiblingParam = (segments, index) => {
    const key = `${segments.join('/')}|${index}`;
    if (!siblingParamCache.has(key)) {
      siblingParamCache.set(key, serverSegments.some((other) =>
        other.length === segments.length
        && isParam(other[index])
        && segments.slice(0, index).every((segment, at) => isParam(segment) || isParam(other[at]) || segment === other[at])));
    }
    return siblingParamCache.get(key);
  };
  const uncalledMethods = (path, methods) => {
    const segments = path.split('/').filter(Boolean);
    const wildcardAt = segments.findIndex(isWildcard);
    const matches = (client) => {
      if (wildcardAt === -1 && client.length !== segments.length) return false;
      if (wildcardAt !== -1 && client.length < segments.length) return false;
      const limit = wildcardAt === -1 ? segments.length : wildcardAt;
      return segments.slice(0, limit).every((segment, index) => {
        if (segment === client[index] || isParam(segment)) return true;
        return isParam(client[index]) && (wildcardAt !== -1 || !hasSiblingParam(segments, index));
      });
    };
    return [...methods].filter((method) => !clients.some((client) =>
      (client.methods.has(null) || client.methods.has(method)) && matches(client.segments))).sort();
  };
  const methodsByPath = new Map();
  for (const { method, path } of serverRoutes) {
    if (!methodsByPath.has(path)) methodsByPath.set(path, new Set());
    methodsByPath.get(path).add(method);
  }
  return [...methodsByPath]
    .map(([path, methods]) => ({ path, methods: uncalledMethods(path, methods) }))
    .filter(({ methods }) => methods.length > 0)
    .sort((a, b) => a.path.localeCompare(b.path));
};
