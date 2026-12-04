/**
 * Host-control coverage over registered default-namespace Socket.IO inbound
 * events (#21402).
 *
 * Mirrors `hostControlCoverage.test.js` for HTTP routes:
 *   - Discovers every default-namespace inbound `socket.on` / `socket.once`
 *     handler reachable from `SOCKET_HANDLER_REGISTRARS` in `services/socket.js`
 *     (following imported registrars and local-registrar helper imports).
 *   - Pins 100% of registered inbound events against either
 *     `isHostControlSocketEvent` (`lib/socketAccessPolicy.js`) or the explicit,
 *     reviewed `OPEN_SOCKET_EVENTS` allowlist below.
 *   - Fails if any new `socket.on` handler is unclassified, if any dynamic
 *     `socket.on(expr, ...)` bypasses static extraction, or if any entry in
 *     `HOST_CONTROL_SOCKET_EVENTS` / `HOST_CONTROL_SOCKET_EXEMPT_EVENTS` /
 *     `HOST_CONTROL_SOCKET_PREFIXES` stops matching a live registered event.
 */
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HOST_CONTROL_SOCKET_EVENTS,
  HOST_CONTROL_SOCKET_EXEMPT_EVENTS,
  HOST_CONTROL_SOCKET_PREFIXES,
  isHostControlSocketEvent,
} from '../../../lib/socketAccessPolicy.js';
import { parseStrictRuntimeAst } from '../../guardSources.js';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const SERVER_ROOT = join(REPO_ROOT, 'server');
const SOCKET_ENTRY = join(SERVER_ROOT, 'services/socket.js');

// Socket.IO transport lifecycle events — not inbound client packets.
const LIFECYCLE_EVENTS = new Set(['disconnect']);

// Modules under `server/sockets/` that mount a dedicated non-default namespace
// with its own handshake auth gate rather than `SOCKET_HANDLER_REGISTRARS`.
const DEDICATED_NAMESPACE_MODULES = new Set([
  'sockets/fableLoomHosted.js',
]);

// Every default-namespace inbound socket event that is NOT gated by
// `isHostControlSocketEvent`, mapped to its reviewed admission category.
// Adding a new inbound `socket.on` event fails this guard until it is either
// gated in `lib/socketAccessPolicy.js` or explicitly reviewed here.
const OPEN_SOCKET_EVENTS = {
  // Owner-scoped teardown / cleanup / unsubscribe — releases only this socket's
  // own membership or preview/voice state, never starts host work.
  'agent-processes:unsubscribe': 'cleanup',
  'agents:unsubscribe': 'cleanup',
  'beeper:unsubscribe': 'cleanup',
  'browser:unsubscribe': 'cleanup',
  'code-animation:unsubscribe': 'cleanup',
  'codex-account:unsubscribe': 'cleanup',
  'command:unsubscribe': 'cleanup',
  'cos:unsubscribe': 'cleanup',
  'eidoverse-travel:unsubscribe': 'cleanup',
  'errors:unsubscribe': 'cleanup',
  'fableloom:unsubscribe': 'cleanup',
  'fleet-host:unsubscribe': 'cleanup',
  'generated-preview:close': 'cleanup',
  'instances:unsubscribe': 'cleanup',
  'loaded-models:unsubscribe': 'cleanup',
  'logs:unsubscribe': 'cleanup',
  'loops:unsubscribe': 'cleanup',
  'media-jobs:unsubscribe': 'cleanup',
  'notifications:unsubscribe': 'cleanup',
  'peer:sync:unsubscribe': 'cleanup',
  'processes:unsubscribe': 'cleanup',
  'provider-readiness:unsubscribe': 'cleanup',
  'provider-status:unsubscribe': 'cleanup',
  'readiness:unsubscribe': 'cleanup',
  'voice-readiness:unsubscribe': 'cleanup',
  'voice:call:detach': 'cleanup',
  'voice:capture:stop': 'cleanup',
  'voice:realtime:stop': 'cleanup',

  // Peer-relay room membership (per-peer category-gated on outbound delivery).
  'peer:sync:subscribe': 'peer',

  // Read-only / payload-free invalidation subscriptions & in-memory replays
  // mirroring open HTTP GET surfaces (peer sockets are isolated or disconnected
  // by `PEER_RELAY_ALLOWED_EVENTS` in `services/socket.js`).
  'agents:subscribe': 'read-subscription',
  'app:operations:list': 'read-subscription',
  'beeper:subscribe': 'read-subscription',
  'browser:subscribe': 'read-subscription',
  'code-animation:subscribe': 'read-subscription',
  'cos:subscribe': 'read-subscription',
  'eidoverse-travel:subscribe': 'read-subscription',
  'errors:subscribe': 'read-subscription',
  'fableloom:subscribe': 'read-subscription',
  'importer:progress:replay': 'read-subscription',
  'instances:subscribe': 'read-subscription',
  'loaded-models:subscribe': 'read-subscription',
  'loops:subscribe': 'read-subscription',
  'media-jobs:subscribe': 'read-subscription',
  'notifications:subscribe': 'read-subscription',
  'provider-readiness:subscribe': 'read-subscription',
  'provider-status:subscribe': 'read-subscription',
  'readiness:subscribe': 'read-subscription',

  // Conversational & browser-tab voice events: host-control tools are gated
  // per-tool inside `services/voice/pipeline.js` (`hostControl: true`).
  'voice:debug:timing': 'voice-client',
  'voice:image:attach': 'voice-client',
  'voice:image:remove': 'voice-client',
  'voice:interrupt': 'voice-client',
  'voice:reset': 'voice-client',
  'voice:screenshot:result': 'voice-client',
  'voice:text': 'voice-client',
  'voice:turn': 'voice-client',
  'voice:ui:index': 'voice-client',
  'voice:ui:read-response': 'voice-client',
  'voice:vision:state': 'voice-client',
};

const isMember = (node) => ['MemberExpression', 'OptionalMemberExpression'].includes(node?.type);
const isCall = (node) => ['CallExpression', 'OptionalCallExpression'].includes(node?.type);
const memberName = (node) => (node.computed ? node.property?.value : node.property?.name);

const isSocketListenerCall = (node) => isCall(node)
  && isMember(node.callee)
  && node.callee.object?.type === 'Identifier'
  && node.callee.object.name === 'socket'
  && ['on', 'once'].includes(memberName(node.callee));

const paramName = (param) => {
  if (param?.type === 'Identifier') return param.name;
  if (param?.type === 'AssignmentPattern' && param.left?.type === 'Identifier') return param.left.name;
  return null;
};

const walkAst = (node, visit) => {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) walkAst(child, visit);
    } else if (value?.type) {
      walkAst(value, visit);
    }
  }
};

/**
 * Extract all inbound `socket.on` / `socket.once` event names from one source
 * module. Resolves direct string literals and local helper wrappers whose call
 * sites pass string literals (e.g. `registerSubscriber(socket, 'cos', ...)` or
 * `guard(socket, 'generated-preview:open', ...)`). Any dynamic registration
 * that cannot be resolved to concrete string literals is returned in
 * `unresolved`.
 */
function scanSocketListeners(source, path = null) {
  const { program } = parseStrictRuntimeAst(path, source);
  const localFunctions = new Map();
  const callsByName = new Map();

  walkAst(program, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      localFunctions.set(node.id.name, node.params.map(paramName));
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
      && ['ArrowFunctionExpression', 'FunctionExpression'].includes(node.init?.type)) {
      localFunctions.set(node.id.name, node.init.params.map(paramName));
    }
    if (isCall(node) && node.callee?.type === 'Identifier') {
      const list = callsByName.get(node.callee.name) || [];
      list.push(node);
      callsByName.set(node.callee.name, list);
    }
  });

  const events = new Set();
  const unresolved = [];
  const fnStack = [];

  const resolveViaHelper = (paramIdentifier, transform) => {
    for (let i = fnStack.length - 1; i >= 0; i -= 1) {
      const fnName = fnStack[i];
      const params = localFunctions.get(fnName);
      const paramIndex = params?.indexOf(paramIdentifier) ?? -1;
      if (paramIndex === -1) continue;
      const calls = callsByName.get(fnName) || [];
      if (!calls.length) return null;
      const resolved = [];
      for (const call of calls) {
        const arg = call.arguments[paramIndex];
        if (arg?.type !== 'StringLiteral') return null;
        resolved.push(transform(arg.value));
      }
      return resolved;
    }
    return null;
  };

  const resolveEventArg = (arg) => {
    if (arg?.type === 'StringLiteral') return [arg.value];
    if (arg?.type === 'Identifier') return resolveViaHelper(arg.name, (value) => value);
    if (arg?.type === 'TemplateLiteral') {
      if (arg.expressions.length === 0) return [arg.quasis[0]?.value?.cooked ?? ''];
      if (arg.expressions.length === 1 && arg.expressions[0]?.type === 'Identifier') {
        const [prefix, suffix] = arg.quasis.map((q) => q.value.cooked ?? '');
        return resolveViaHelper(arg.expressions[0].name, (value) => `${prefix}${value}${suffix}`);
      }
    }
    return null;
  };

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;

    let pushed = false;
    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      fnStack.push(node.id.name);
      pushed = true;
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
      && ['ArrowFunctionExpression', 'FunctionExpression'].includes(node.init?.type)) {
      fnStack.push(node.id.name);
      pushed = true;
    }

    if (isSocketListenerCall(node)) {
      const resolved = resolveEventArg(node.arguments[0]);
      if (resolved) {
        for (const event of resolved) {
          if (!LIFECYCLE_EVENTS.has(event)) events.add(event);
        }
      } else {
        const line = source.slice(0, node.start).split(/\r\n?|[\n\u2028\u2029]/).length;
        unresolved.push(`${path ? relative(SERVER_ROOT, path) : '<source>'}:${line}`);
      }
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child);
      } else if (value?.type) {
        visit(value);
      }
    }

    if (pushed) fnStack.pop();
  };

  visit(program);
  return { events: [...events].sort(), unresolved };
}

/**
 * Discover all modules participating in `SOCKET_HANDLER_REGISTRARS` in
 * `services/socket.js` (including imported registrars and any imported helpers
 * invoked by local registrars such as `registerSubscriptionHandlers`).
 */
function discoverDefaultNamespaceRegistrarModules() {
  const source = readText(SOCKET_ENTRY);
  const { program } = parseStrictRuntimeAst(SOCKET_ENTRY, source);
  const imports = new Map();
  const localDecls = new Map();
  let registrarNames = [];

  for (const stmt of program.body) {
    if (stmt.type === 'ImportDeclaration' && stmt.source.value.startsWith('.')) {
      const target = resolve(dirname(SOCKET_ENTRY), stmt.source.value);
      for (const spec of stmt.specifiers) {
        if (spec.local?.name) imports.set(spec.local.name, target);
      }
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      localDecls.set(stmt.id.name, stmt);
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.name === 'SOCKET_HANDLER_REGISTRARS' && decl.init?.type === 'ArrayExpression') {
          registrarNames = decl.init.elements.map((el) => el?.name).filter(Boolean);
        } else if (decl.id?.name) {
          localDecls.set(decl.id.name, decl.init);
        }
      }
    }
  }

  const modules = new Set([SOCKET_ENTRY]);
  for (const name of registrarNames) {
    if (imports.has(name)) {
      modules.add(imports.get(name));
      continue;
    }
    const localNode = localDecls.get(name);
    if (!localNode) continue;
    walkAst(localNode, (node) => {
      if (isCall(node) && node.callee?.type === 'Identifier' && imports.has(node.callee.name)) {
        const takesSocket = node.arguments.some((arg) => arg?.type === 'Identifier' && arg.name === 'socket');
        if (takesSocket) modules.add(imports.get(node.callee.name));
      }
    });
  }

  // Follow relative imports/re-exports staying inside `server/sockets/` so
  // split protocol modules (e.g. `sockets/voice/*.js`) are reached and scanned
  // for `socket.on` / `socket.once` listeners alongside their entry registrar.
  const socketsRoot = join(SERVER_ROOT, 'sockets');
  const isWithinSockets = (filePath) => {
    const rel = relative(socketsRoot, filePath);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const queue = [...modules].filter(isWithinSockets);
  for (const filePath of queue) {
    const { program: modProgram } = parseStrictRuntimeAst(filePath, readText(filePath));
    for (const stmt of modProgram.body) {
      const sourcePath = (stmt.type === 'ImportDeclaration'
        || stmt.type === 'ExportNamedDeclaration'
        || stmt.type === 'ExportAllDeclaration')
        ? stmt.source?.value
        : null;
      if (!sourcePath?.startsWith('.')) continue;
      const target = resolve(dirname(filePath), sourcePath);
      if (isWithinSockets(target) && !modules.has(target)) {
        modules.add(target);
        queue.push(target);
      }
    }
  }

  return [...modules].sort();
}

function collectRegisteredInboundEvents() {
  const modules = discoverDefaultNamespaceRegistrarModules();
  const events = new Set();
  const unresolved = [];
  for (const filePath of modules) {
    const scan = scanSocketListeners(readText(filePath), filePath);
    for (const event of scan.events) events.add(event);
    unresolved.push(...scan.unresolved);
  }
  return { modules, events: [...events].sort(), unresolved };
}

function findUnclassifiedOpenEvents(events) {
  return events.filter((event) => !isHostControlSocketEvent(event) && !Object.hasOwn(OPEN_SOCKET_EVENTS, event));
}

let cachedInventory;
const inventory = () => (cachedInventory ??= collectRegisteredInboundEvents());

describe('Socket.IO host-control coverage (#21402)', () => {
  it('reaches every non-dedicated module under server/sockets/ via SOCKET_HANDLER_REGISTRARS', () => {
    const { modules } = inventory();
    const reachedRel = new Set(modules.map((filePath) => relative(SERVER_ROOT, filePath).replaceAll('\\', '/')));
    const socketFiles = trackedFiles(join(SERVER_ROOT, 'sockets'), ['*.js'])
      .filter((file) => !file.endsWith('.test.js'))
      .map((file) => `sockets/${file}`);
    const unreached = socketFiles.filter((file) => !reachedRel.has(file) && !DEDICATED_NAMESPACE_MODULES.has(file));
    expect(unreached).toEqual([]);
  });

  it('resolves every inbound socket.on / socket.once handler without opaque dynamic names', () => {
    const { events, unresolved } = inventory();
    expect(events.length).toBeGreaterThan(50);
    expect(unresolved).toEqual([]);
  });

  it('pins 100% of open inbound socket events to the reviewed allowlist', () => {
    const { events } = inventory();
    const open = Object.fromEntries(
      events
        .filter((event) => !isHostControlSocketEvent(event))
        .map((event) => [event, OPEN_SOCKET_EVENTS[event] ?? 'UNCLASSIFIED']),
    );
    expect(open).toEqual(OPEN_SOCKET_EVENTS);
  });

  it('keeps HOST_CONTROL_SOCKET_EVENTS, prefixes, and exemptions aligned with live registered events', () => {
    const { events } = inventory();
    const registered = new Set(events);
    const staleEvents = [...HOST_CONTROL_SOCKET_EVENTS].filter((event) => !registered.has(event));
    const staleExempt = [...HOST_CONTROL_SOCKET_EXEMPT_EVENTS].filter((event) => !registered.has(event));
    const unusedPrefixes = HOST_CONTROL_SOCKET_PREFIXES.filter(
      (prefix) => !events.some((event) => event.startsWith(prefix)),
    );
    expect(staleEvents).toEqual([]);
    expect(staleExempt).toEqual([]);
    expect(unusedPrefixes).toEqual([]);
  });

  it('rejects unclassified literal and unresolvable dynamic inbound socket.on handlers', () => {
    const literalScan = scanSocketListeners(`
      export function registerDemo(socket) {
        socket.on('demo:unclassified', () => {});
        socket.on('shell:start', () => {});
        socket.on('disconnect', () => {});
      }
    `);
    expect(literalScan.unresolved).toEqual([]);
    expect(findUnclassifiedOpenEvents(literalScan.events)).toEqual(['demo:unclassified']);

    const dynamicScan = scanSocketListeners(`
      export function registerDynamic(socket, name) {
        socket.on(name, () => {});
      }
    `);
    expect(dynamicScan.unresolved).toEqual(['<source>:3']);
  });
});
