/**
 *  Source-derived Socket.IO event inventory, cached once per server process.
 *
 * Cached source-derived Socket.IO event inventory: event names and directions only, with no checked-in
 * manifest or positional source metadata.
 */

import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { mapWithConcurrency } from './mapWithConcurrency.js';
import { blankLiterals, matchBracket } from './sourceScan.js';

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..');
const SERVER_ROOT = 'server';
const CLIENT_ROOT = 'client/src';
const FILE_READ_CONCURRENCY = 32;
const EXCLUDED_DIRECTORY_NAMES = new Set(['node_modules', 'coverage', 'dist']);
// `cosRunnerClient.js` is PortOS's own connection to the isolated runner, so its events
// are not ones PortOS accepts from clients.
const EXCLUDED_SERVER_PREFIXES = Object.freeze(['server/cos-runner/', 'server/lib/realtime/', 'server/services/cos/cosRunnerClient.js']);
// Server files that are the client end of a connection to another PortOS: their
// `on`/`emit` calls run in the client direction.
const CLIENT_SIDE_SERVER_FILES = new Set(['server/services/peer/peerSocketRelay.js']);
// Socket.IO transport lifecycle hooks (RESERVED_EVENTS in server/lib/realtime/protocol.js)
// and raw Node net.Socket / stream / HTTP upgrade lifecycle events are never application events.
const TRANSPORT_LIFECYCLE_EVENTS = new Set([
  'connect', 'connect_error', 'disconnect', 'disconnecting', 'newListener', 'removeListener',
  'close', 'end', 'finish', 'timeout', 'error', 'data', 'drain', 'lookup', 'ready', 'readable',
]);
const EVENT_NAME_SOURCE = /(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/.source;
const IDENT_SOURCE = /[A-Za-z_$][\w$]*/.source;
const SOCKET_CALL_RE = new RegExp(String.raw`\bsocket\??\.(on|once|emit)\(\s*${EVENT_NAME_SOURCE}`, 'g');
// Server emit receivers: the `io` aliases the services bind, `getIo()`, and the
// `req.app.get('io')` route form. Room/namespace hops (`.to/.in/.except/.of`) may
// sit between the receiver and `.emit(` (one level of nested call parens allowed).
const SERVER_EMIT_RECEIVER = String.raw`(?:\b(?:io|ioInstance|boundIo|providersIo|ioRef|ns|job\.io)|\bgetIo\(\)|\.get\(\s*['"]io['"]\s*\))`;
const SERVER_EMIT_HOPS = String.raw`(?:\??\.(?:to|in|except|of)\((?:[^()]|\([^()]*\))*\))*`;
const CLIENT_LISTENER_RE = new RegExp(String.raw`\b(?:useSocketEvent|subscribeSocketEvent)\(\s*${EVENT_NAME_SOURCE}`, 'g');
const SERVER_EMIT_RE = new RegExp(
  `${SERVER_EMIT_RECEIVER}\\??${SERVER_EMIT_HOPS}\\??\\.emit\\(\\s*${EVENT_NAME_SOURCE}`,
  'g',
);
const OPERATOR_EMIT_RE = new RegExp(String.raw`\b(?:emitToOperatorsOn\(\s*(?:req\.app)?${SERVER_EMIT_RECEIVER}\??${SERVER_EMIT_HOPS}\s*,|emitToOperators\()\s*${EVENT_NAME_SOURCE}`, 'g');
const CALLBACK_EMIT_PREFIXES = ['server/lib/aiToolkit/', 'server/services/voice/'];
const CALLBACK_EMIT_RE = new RegExp(String.raw`(?<![.\w$])emit(?:\?\.)?\(\s*${EVENT_NAME_SOURCE}`, 'g');
const SERVER_BROADCAST_RE = new RegExp(String.raw`\bbroadcastTo(?!Set\b)[A-Za-z]*\(\s*${EVENT_NAME_SOURCE}`, 'g');
const BROADCAST_TO_SET_RE = new RegExp(String.raw`\bbroadcastToSet\(\s*[^,]+,\s*${EVENT_NAME_SOURCE}`, 'g');
const SUBSCRIBERS_BROADCAST_RE = new RegExp(String.raw`\bsubscribers\.broadcast\(\s*[^,]+,\s*${EVENT_NAME_SOURCE}`, 'g');
const SERVER_EMIT_CALL_PREFIX = String.raw`(?:\bsocket\??\.emit\(\s*|\bemitToOperators\(\s*|\bbroadcastTo(?!Set\b)[A-Za-z]*\(\s*|\bbroadcastToSet\(\s*[^,]+,\s*|\bsubscribers\.broadcast\(\s*[^,]+,\s*|\bemitToOperatorsOn\(\s*(?:req\.app)?${SERVER_EMIT_RECEIVER}\??${SERVER_EMIT_HOPS}\s*,\s*)`;
// Identifier or map-indexed event arguments passed to server emitters (e.g. `emitToOperators(EVENT_CONST)`,
// `socket.emit(EVENTS[name])`, `emitToOperators(channel)` where `channel = MAP[k]`).
const SERVER_EMIT_IDENT_RE = new RegExp(String.raw`${SERVER_EMIT_CALL_PREFIX}(${IDENT_SOURCE})(?:\s*\[\s*[^\]]+\])?`, 'g');
// Quoted colon-namespaced names. Clients often listen through constant arrays
// (`const EVENTS = ['brain:changed']`) rather than a literal `socket.on(...)`, so
// "has a client listener" means "the client source names the event".
const CLIENT_EVENT_LITERAL_RE = /(['"`])([a-z][\w-]*(?::[\w-]+)+)\1/g;
const REGISTER_SUBSCRIBER_RE = /\b(?:registerSubscriber|bindSubscriber)\(\s*socket\s*,\s*(['"])([^'"\n]+)\1/g;
const QUOTED_STRING_RE = /(['"])([^'"\n]+)\1/g;
const CONST_STRING_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]+)\2/g;
const CONST_ARRAY_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g;
const CONST_OBJECT_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g;
const CONST_MAP_LOOKUP_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\[/g;
const CONST_SET_SPREAD_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\[\s*\.\.\.([A-Za-z_$][\w$]*)\s*\]/g;
const SIMPLE_BRIDGES_RE = /\bSIMPLE_BRIDGES\s*=\s*\[/g;
const BRIDGE_CHANNEL_RE = new RegExp(String.raw`\bchannel\s*:\s*${EVENT_NAME_SOURCE}`, 'g');
const MODEL_OBS_FN_RE = /\bfunction\s+registerModelObservationSocket\s*\([^)]*\)\s*\{/g;
const MODEL_OBS_REGISTER_RE = /\bregister\(\s*(['"])([^'"\n]+)\1\s*\)/g;
const FOR_OF_RE = /\bfor\s*\(\s*const\s+(?:([A-Za-z_$][\w$]*)|\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\])\s+of\s+(?:(\[)|([A-Za-z_$][\w$]*))/g;
const LOOP_SERVER_EMIT_CALL_RE = new RegExp(String.raw`${SERVER_EMIT_CALL_PREFIX}(?:(${IDENT_SOURCE})\b|${EVENT_NAME_SOURCE})`, 'g');

const toPosix = (path) => path.split(sep).join('/');

const walk = async (path) => (await Promise.all(
  (await readdir(path, { withFileTypes: true }))
    .filter((entry) => !EXCLUDED_DIRECTORY_NAMES.has(entry.name))
    .map(async (entry) => {
      const target = join(path, entry.name);
      return entry.isDirectory() ? walk(target) : [target];
    }),
)).flat();

const sourceFiles = async (repoRoot) => (await Promise.all([
  walk(join(repoRoot, SERVER_ROOT)),
  walk(join(repoRoot, CLIENT_ROOT)),
])).flat().filter((path) => {
  const relativePath = toPosix(relative(repoRoot, path));
  return /\.(?:js|jsx)$/.test(path)
    && !path.endsWith('.test.js')
    && !path.endsWith('.test.jsx')
    && !EXCLUDED_SERVER_PREFIXES.some((prefix) => relativePath.startsWith(prefix));
});

const parseEventExpression = (expression) => {
  const quote = expression[0];
  const body = expression.slice(1, -1);
  if (quote !== '`') return body;
  if (/\$\{(?![A-Za-z_$][\w$]*\})/.test(body)) return null;
  const normalized = body.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, '{$1}');
  // A leading placeholder is an internal helper pattern (for example
  // `${namespace}:subscribed`), not a callable address. Concrete call sites
  // and registerSubscriber expansion contribute the real event names.
  return normalized.startsWith('{') ? null : normalized;
};

const directionFor = ({ side, method }) => {
  if (side === 'server') return method === 'emit' ? 'server-to-client' : 'client-to-server';
  return method === 'emit' ? 'client-to-server' : 'server-to-client';
};

const parseArrayLiteral = (code, blanked, openIdx) => {
  const closeIdx = matchBracket(blanked, openIdx);
  if (closeIdx === -1) return null;
  const innerCode = code.slice(openIdx + 1, closeIdx - 1);
  const innerBlanked = blanked.slice(openIdx + 1, closeIdx - 1);
  if (!innerBlanked.includes('[') && !innerBlanked.includes('{')) {
    const values = [...innerCode.matchAll(QUOTED_STRING_RE)].map((match) => match[2]);
    return { kind: 'strings', values, closeIdx };
  }
  if (innerBlanked.includes('[')) {
    const tuples = [];
    for (let i = 0; i < innerBlanked.length; i += 1) {
      if (innerBlanked[i] !== '[') continue;
      const end = matchBracket(innerBlanked, i);
      if (end === -1) break;
      const tupleCode = innerCode.slice(i + 1, end - 1);
      const tupleBlanked = innerBlanked.slice(i + 1, end - 1);
      const parts = [];
      let start = 0;
      let depth = 0;
      for (let j = 0; j <= tupleBlanked.length; j += 1) {
        const ch = tupleBlanked[j];
        if (ch === '(' || ch === '[' || ch === '{') depth += 1;
        else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
        else if ((ch === ',' && depth === 0) || j === tupleBlanked.length) {
          const piece = tupleCode.slice(start, j).trim();
          const literal = /^(['"])([^'"\n]+)\1$/.exec(piece);
          parts.push(literal ? literal[2] : null);
          start = j + 1;
        }
      }
      tuples.push(parts);
      i = end - 1;
    }
    if (tuples.length) return { kind: 'tuples', tuples, closeIdx };
  }
  return { kind: 'other', closeIdx };
};

const collectServerBindings = (code, blanked) => {
  const stringConsts = new Map();
  const stringArrays = new Map();
  const tupleArrays = new Map();
  const stringMaps = new Map();

  for (const match of code.matchAll(CONST_STRING_RE)) {
    stringConsts.set(match[1], match[3]);
  }
  for (const match of code.matchAll(CONST_ARRAY_RE)) {
    const openIdx = match.index + match[0].length - 1;
    const parsed = parseArrayLiteral(code, blanked, openIdx);
    if (parsed?.kind === 'strings' && parsed.values.length) stringArrays.set(match[1], parsed.values);
    else if (parsed?.kind === 'tuples' && parsed.tuples.length) tupleArrays.set(match[1], parsed.tuples);
  }
  for (const match of code.matchAll(CONST_OBJECT_RE)) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = matchBracket(blanked, openIdx);
    if (closeIdx === -1) continue;
    const body = code.slice(openIdx + 1, closeIdx - 1);
    const values = [...body.matchAll(/:\s*(['"])([^'"\n]+)\1/g)].map((m) => m[2]);
    if (values.length) stringMaps.set(match[1], values);
  }
  for (const match of code.matchAll(CONST_MAP_LOOKUP_RE)) {
    const values = stringMaps.get(match[2]);
    if (values) stringMaps.set(match[1], values);
  }
  for (const match of code.matchAll(CONST_SET_SPREAD_RE)) {
    const setName = match[2];
    const addRe = new RegExp(String.raw`\b${setName}\.add\(`, 'g');
    const values = [];
    for (const addMatch of code.matchAll(addRe)) {
      const openParen = addMatch.index + addMatch[0].length - 1;
      const closeParen = matchBracket(blanked, openParen);
      if (closeParen === -1) continue;
      for (const lit of code.slice(openParen + 1, closeParen - 1).matchAll(QUOTED_STRING_RE)) {
        values.push(lit[2]);
      }
    }
    if (values.length) stringArrays.set(match[1], values);
  }
  return { stringConsts, stringArrays, tupleArrays, stringMaps };
};

const expandTemplateWithEnv = (expression, env) => {
  if (expression[0] !== '`') return null;
  const body = expression.slice(1, -1);
  if (/\$\{(?![A-Za-z_$][\w$]*\})/.test(body)) return null;
  const placeholders = [...body.matchAll(/\$\{([A-Za-z_$][\w$]*)\}/g)].map((m) => m[1]);
  if (!placeholders.length || !placeholders.every((name) => env.has(name))) return null;
  let results = [body];
  for (const name of new Set(placeholders)) {
    const values = env.get(name);
    results = results.flatMap((text) => values.map((val) => text.replaceAll(`\${${name}}`, val)));
  }
  return results;
};

const scanForOfLoops = (code, blanked, bindings, env, emitEvent, expandedTemplates) => {
  const re = new RegExp(FOR_OF_RE.source, 'g');
  let cursor = 0;
  while (cursor < code.length) {
    re.lastIndex = cursor;
    const match = re.exec(code);
    if (!match) break;
    const [, singleVar, tupleVar0, tupleVar1, inlineBracket, iterableIdent] = match;
    let afterIterable = match.index + match[0].length;
    const nextEnv = new Map(env);
    let resolved = false;

    if (inlineBracket) {
      const parsed = parseArrayLiteral(code, blanked, afterIterable - 1);
      if (!parsed) {
        cursor = afterIterable;
        continue;
      }
      afterIterable = parsed.closeIdx;
      if (singleVar && parsed.kind === 'strings' && parsed.values.length) {
        nextEnv.set(singleVar, parsed.values);
        resolved = true;
      } else if (tupleVar0 && parsed.kind === 'tuples') {
        const col0 = parsed.tuples.map((t) => t[0]).filter(Boolean);
        const col1 = parsed.tuples.map((t) => t[1]).filter(Boolean);
        if (col0.length) nextEnv.set(tupleVar0, col0);
        if (col1.length) nextEnv.set(tupleVar1, col1);
        resolved = col0.length > 0 || col1.length > 0;
      }
    } else if (iterableIdent) {
      if (singleVar && bindings.stringArrays.has(iterableIdent)) {
        nextEnv.set(singleVar, bindings.stringArrays.get(iterableIdent));
        resolved = true;
      } else if (tupleVar0 && bindings.tupleArrays.has(iterableIdent)) {
        const tuples = bindings.tupleArrays.get(iterableIdent);
        const col0 = tuples.map((t) => t[0]).filter(Boolean);
        const col1 = tuples.map((t) => t[1]).filter(Boolean);
        if (col0.length) nextEnv.set(tupleVar0, col0);
        if (col1.length) nextEnv.set(tupleVar1, col1);
        resolved = col0.length > 0 || col1.length > 0;
      }
    }

    const closeParen = blanked.indexOf(')', afterIterable);
    if (closeParen === -1) break;
    let bodyStart = closeParen + 1;
    while (bodyStart < blanked.length && /\s/.test(blanked[bodyStart])) bodyStart += 1;
    let bodyEnd = -1;
    if (blanked[bodyStart] === '{') {
      bodyEnd = matchBracket(blanked, bodyStart);
    } else {
      const semi = blanked.indexOf(';', bodyStart);
      const nl = blanked.indexOf('\n', bodyStart);
      bodyEnd = semi !== -1 && (nl === -1 || semi < nl) ? semi + 1 : (nl !== -1 ? nl : blanked.length);
    }
    if (bodyEnd === -1) {
      cursor = closeParen + 1;
      continue;
    }

    const bodyCode = code.slice(bodyStart, bodyEnd);
    const bodyBlanked = blanked.slice(bodyStart, bodyEnd);
    if (resolved) {
      for (const callMatch of bodyCode.matchAll(LOOP_SERVER_EMIT_CALL_RE)) {
        const [, ident, expr] = callMatch;
        if (ident && nextEnv.has(ident)) {
          for (const event of nextEnv.get(ident)) emitEvent(event);
        } else if (expr) {
          const expanded = expandTemplateWithEnv(expr, nextEnv);
          if (expanded) {
            const normalized = parseEventExpression(expr);
            if (normalized) expandedTemplates.add(normalized);
            for (const event of expanded) emitEvent(event);
          }
        }
      }
    }
    scanForOfLoops(bodyCode, bodyBlanked, bindings, resolved ? nextEnv : env, emitEvent, expandedTemplates);
    cursor = bodyEnd;
  }
};

const scanSocketEventSource = (source, filePath, repoRoot, prelexed = null) => {
  const path = toPosix(relative(repoRoot, filePath));
  const side = path.startsWith('server/') && !CLIENT_SIDE_SERVER_FILES.has(path) ? 'server' : 'client';
  const { code, blanked } = prelexed ?? blankLiterals(source, { includeCommentOnly: true });
  const declarations = [];
  const expandedTemplates = new Set();
  const add = (event, direction) => {
    if (event && !TRANSPORT_LIFECYCLE_EVENTS.has(event)) {
      declarations.push({ event, direction });
    }
  };
  const record = (match, method, expression = match[2]) => {
    const event = parseEventExpression(expression);
    if (event && !expandedTemplates.has(event)) add(event, directionFor({ side, method }));
  };

  if (side === 'server') {
    const emitServer = (event) => add(event, 'server-to-client');
    const bindings = collectServerBindings(code, blanked);
    scanForOfLoops(code, blanked, bindings, new Map(), emitServer, expandedTemplates);
    for (const match of code.matchAll(SERVER_EMIT_RE)) record(match, 'emit', match[1]);
    for (const match of code.matchAll(OPERATOR_EMIT_RE)) record(match, 'emit', match[1]);
    if (CALLBACK_EMIT_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      for (const match of code.matchAll(CALLBACK_EMIT_RE)) record(match, 'emit', match[1]);
    }
    for (const match of code.matchAll(SERVER_BROADCAST_RE)) record(match, 'emit', match[1]);
    for (const match of code.matchAll(BROADCAST_TO_SET_RE)) record(match, 'emit', match[1]);
    for (const match of code.matchAll(SUBSCRIBERS_BROADCAST_RE)) record(match, 'emit', match[1]);
    for (const match of code.matchAll(SERVER_EMIT_IDENT_RE)) {
      const name = match[1];
      if (bindings.stringConsts.has(name)) emitServer(bindings.stringConsts.get(name));
      else if (bindings.stringMaps.has(name)) {
        for (const event of bindings.stringMaps.get(name)) emitServer(event);
      }
    }
    for (const match of code.matchAll(SIMPLE_BRIDGES_RE)) {
      const openIdx = match.index + match[0].length - 1;
      const closeIdx = matchBracket(blanked, openIdx);
      if (closeIdx === -1) continue;
      for (const channelMatch of code.slice(openIdx, closeIdx).matchAll(BRIDGE_CHANNEL_RE)) {
        record(channelMatch, 'emit', channelMatch[1]);
      }
    }
    for (const match of code.matchAll(REGISTER_SUBSCRIBER_RE)) {
      for (const suffix of ['subscribe', 'unsubscribe']) {
        add(`${match[2]}:${suffix}`, 'client-to-server');
      }
      for (const suffix of ['subscribed', 'unsubscribed']) {
        add(`${match[2]}:${suffix}`, 'server-to-client');
      }
    }
    for (const match of code.matchAll(MODEL_OBS_FN_RE)) {
      const openIdx = match.index + match[0].length - 1;
      const closeIdx = matchBracket(blanked, openIdx);
      if (closeIdx === -1) continue;
      for (const regMatch of code.slice(openIdx, closeIdx).matchAll(MODEL_OBS_REGISTER_RE)) {
        add(`${regMatch[2]}:subscribe`, 'client-to-server');
        add(`${regMatch[2]}:unsubscribe`, 'client-to-server');
        add(`${regMatch[2]}:changed`, 'server-to-client');
      }
    }
  }
  for (const match of code.matchAll(SOCKET_CALL_RE)) record(match, match[1]);
  if (side === 'client') {
    for (const match of code.matchAll(CLIENT_LISTENER_RE)) record(match, 'on', match[1]);
  }
  return declarations;
};

export async function buildSocketEventInventory({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const byEvent = new Map();
  const clientReferenced = new Set();
  const serverEmitted = new Set();
  let sourceFileCount = 0;
  const files = await sourceFiles(repoRoot);
  const scans = await mapWithConcurrency(files, FILE_READ_CONCURRENCY, async (filePath) => {
    const source = await readFile(filePath, 'utf8');
    const prelexed = blankLiterals(source, { includeCommentOnly: true });
    const path = toPosix(relative(repoRoot, filePath));
    const isClient = path.startsWith(`${CLIENT_ROOT}/`);
    return {
      isClient,
      isClientEnd: CLIENT_SIDE_SERVER_FILES.has(path),
      declarations: scanSocketEventSource(source, filePath, repoRoot, prelexed),
      literals: isClient ? [...prelexed.code.matchAll(CLIENT_EVENT_LITERAL_RE)].map((match) => match[2]) : [],
    };
  });
  for (const { isClient, isClientEnd, declarations, literals } of scans) {
    if (declarations.length) sourceFileCount += 1;
    for (const event of literals) clientReferenced.add(event);
    for (const declaration of declarations) {
      const directions = byEvent.get(declaration.event) || new Set();
      directions.add(declaration.direction);
      byEvent.set(declaration.event, directions);
      // Outside client-end files, a server file declares server-to-client only through an emit/broadcast.
      if (!isClient && !isClientEnd && declaration.direction === 'server-to-client') serverEmitted.add(declaration.event);
    }
  }

  const events = [...byEvent.entries()]
    .map(([event, directions]) => ({
      event,
      directions: [...directions].sort(),
      serverEmitted: serverEmitted.has(event),
      clientReferenced: clientReferenced.has(event),
    }))
    .sort((a, b) => a.event.localeCompare(b.event));
  return {
    derivedFrom: ['server/**/*.js', ...EXCLUDED_SERVER_PREFIXES.map((prefix) => (prefix.endsWith('/') ? `!${prefix}**` : `!${prefix}`)), 'client/src/**/*.{js,jsx}'],
    events,
    stats: {
      events: events.length,
      clientToServer: events.filter((event) => event.directions.includes('client-to-server')).length,
      serverToClient: events.filter((event) => event.directions.includes('server-to-client')).length,
      bidirectional: events.filter((event) => event.directions.length > 1).length,
      sourceFiles: sourceFileCount,
    },
  };
}

let cachedInventoryPromise;

export const getSocketEventInventory = () => {
  cachedInventoryPromise ??= buildSocketEventInventory();
  return cachedInventoryPromise;
};
