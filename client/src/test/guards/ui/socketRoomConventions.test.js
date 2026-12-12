/**
 * Rule: Literal room-only events must declare the namespace that delivers them.
 * Scans inline event lists and lists declared as module-level constants.
 */

import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseSync } from 'vite';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';
import { trackedSourceFiles } from '../../trackedFiles.js';

// Hosted client shards install only client dependencies. Server schema parity
// checks that this published snapshot mirrors the live contracts.
const { sockets } = JSON.parse(readText(join(REPO_ROOT, 'server/lib/schema/fixtures/publishedContracts.snapshot.json')));
const CLIENT_ROOT = join(REPO_ROOT, 'client');
const rooms = new Map(Object.entries(sockets).flatMap(([event, contract]) => {
  const outbound = contract.direction === 'server-to-client' ? contract : contract['server-to-client'];
  return outbound?.room ? [[event, outbound.room]] : [];
}));
const roomEvents = [...rooms.keys()];
const HOOK_CALL = /\buseSocket(?:Resource|Event)\s*\(/;
const stringValue = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;

function property(object, name) {
  return object?.type === 'ObjectExpression'
    ? object.properties.findLast(prop => prop.type === 'Property'
      && ((!prop.computed && prop.key.name === name) || stringValue(prop.key) === name))?.value
    : undefined;
}

function* calls(program) {
  const pending = [program];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'CallExpression' && /^useSocket(?:Resource|Event)$/.test(node.callee.name)) yield node;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) pending.push(child);
      } else if (value?.type) {
        pending.push(value);
      }
    }
  }
}

function roomViolations(source, file = 'fixture.jsx') {
  if (!HOOK_CALL.test(source)) return [];
  if (!roomEvents.some(event => source.includes(event)) && !source.includes('\\')) return [];
  const { program, errors } = parseSync(file, source);
  expect(errors, file).toEqual([]);
  const constants = new Map();
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.kind !== 'const') continue;
    for (const { id, init } of declaration.declarations) constants.set(id.name, init);
  }
  const resolve = node => node?.type === 'Identifier' ? constants.get(node.name) : node;
  const violations = [];
  for (const call of calls(program)) {
    const isResource = call.callee.name === 'useSocketResource';
    const options = resolve(call.arguments[isResource ? 1 : 2]);
    const list = resolve(property(options, 'events'));
    const events = isResource ? list?.elements ?? [] : [resolve(call.arguments[0])];
    const namespace = stringValue(resolve(property(options, 'namespace')));
    for (const event of events.map(stringValue)) {
      const room = rooms.get(event);
      if (room && namespace !== room) {
        const line = source.slice(0, call.start).split('\n').length;
        violations.push(`${line}: ${event} requires namespace '${room}' (found ${namespace ?? 'none'})`);
      }
    }
  }
  return violations.reverse();
}

it('joins the subscriber namespace for literal room-only hook events', () => {
  const files = trackedSourceFiles(CLIENT_ROOT);
  expect(files.length).toBeGreaterThan(100);
  const violations = files.flatMap(file => roomViolations(readText(join(CLIENT_ROOT, file)), file)
    .map(violation => `${file}:${violation}`));
  expect(violations).toEqual([]);
});

it('detects omitted and incorrect namespaces on both hook call forms', () => {
  expect(roomViolations(`
    const EVENTS = ['providers:changed', 'capabilities:changed'];
    useSocketResource(() => read({ silent: true }), { events: EVENTS });
    useSocketEvent('fleet-host:changed', refresh, { namespace: 'readiness' });
    useSocketResource(read, { events: ['capabilities:changed'], namespace: 'readiness' });
    useSocketEvent('provider-readiness:changed', refresh, { namespace: 'provider-readiness' });
  `)).toEqual([
    "3: capabilities:changed requires namespace 'readiness' (found none)",
    "4: fleet-host:changed requires namespace 'fleet-host' (found readiness)",
  ]);
});
