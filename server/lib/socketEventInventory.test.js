import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSocketEventInventory,
  getSocketEventInventory,
} from './socketEventInventory.js';

const write = (root, path, source) => {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, source, 'utf8');
};

const tempRoots = [];
const makeTempRoot = (prefix) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
};

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// Server-emitted events with no client reference today. Each is either an
// external consumer (a federated peer server, not the browser) or tracked debt:
// an unlistened emit is either dead and should be deleted, or a missing client
// feature. The guard below pins this list exactly so it can only shrink on
// purpose and a NEW unlistened emit fails the suite instead of landing silently.
const EXTERNAL_CONSUMER_EVENTS = [
  'peer:sync:available', // consumed by peer servers through peerSyncEventBus
  'peer:sync:event',
];
const TRACKED_UNLISTENED_EVENTS = [
  'calendar:sync:failed', 'calendar:sync:started',
  'error:occurred', // broadcast-to-all duplicate skipped by useErrorNotifications in favor of error:notified
  'messages:sync:auth-required', 'messages:sync:failed', 'messages:sync:started',
  'provider:error',
];
const isAckOrTemplate = (event) => /:(?:un)?subscribed$/.test(event) || /[{}]/.test(event);

describe('Socket.IO event inventory', () => {
  it('flags a server emit that no client source names, and accepts constant-array listeners', async () => {
    const root = makeTempRoot('portos-socket-parity-');
    write(root, 'server/services/socket.js', `io.emit('demo:orphan', {}); io.emit('demo:listened', {}); io.emit('demo:array', {});`);
    write(root, 'client/src/demo.jsx', `socket.on('demo:listened', h); const EVENTS = ['demo:array']; useSocketEvent('demo:clientonly', h); subscribeSocketEvent('demo:subscribed', h);`);
    const { events } = await buildSocketEventInventory({ repoRoot: root });
    const byName = Object.fromEntries(events.map((event) => [event.event, event]));
    expect(byName['demo:orphan']).toMatchObject({ serverEmitted: true, clientReferenced: false });
    expect(byName['demo:listened']).toMatchObject({ serverEmitted: true, clientReferenced: true });
    expect(byName['demo:array']).toMatchObject({ serverEmitted: true, clientReferenced: true });
    expect(byName['demo:clientonly']).toMatchObject({ serverEmitted: false, clientReferenced: true });
    expect(byName['demo:subscribed']).toMatchObject({ directions: ['server-to-client'], clientReferenced: true });
  });

  it('every server-to-client event emitted by server/ has a client listener or an explicit exemption', async () => {
    const { events } = await getSocketEventInventory();
    expect(events.find(event => event.event === 'cos:jobs:changed')).toMatchObject({
      serverEmitted: true, clientReferenced: true,
    });
    const unlistened = events
      .filter((event) => event.serverEmitted && !event.clientReferenced && !isAckOrTemplate(event.event))
      .map((event) => event.event)
      .sort();
    expect(unlistened).toEqual([...EXTERNAL_CONSUMER_EVENTS, ...TRACKED_UNLISTENED_EVENTS].sort());
  });

  it('detects req.app.get(io), getIo(), alias and room-scoped emits', async () => {
    const root = makeTempRoot('portos-socket-shapes-');
    write(root, 'server/routes/shapes.js', `
      req.app.get('io')?.emit('shape:route', {});
      req.app.get("io").emit('shape:route-strict', {});
      getIo()?.emit('shape:getio', {});
      boundIo?.emit('shape:bound', {});
      providersIo?.emit('shape:providers', {});
      ioRef?.emit('shape:ref', {});
      io.of('/ns').to(\`session:\${id}\`).emit('shape:room', {});
      io.to(roomFor(id)).except(sid).emit('shape:except', {});
      ns.to(room).emit('shape:ns', {});
      emitToOperatorsOn(io, 'shape:operator-io', {});
      emitToOperators('shape:operator-global', {});
      emitToOperatorsOn(req.app.get('io'), 'shape:operator-route', {});
      emitToOperatorsOn(getIo()?.except(room), 'shape:operator-except', {});
    `);
    write(root, 'client/src/empty.js', 'export default {};');
    const { events } = await buildSocketEventInventory({ repoRoot: root });
    expect(events.filter((e) => e.serverEmitted).map((e) => e.event).sort()).toEqual([
      'shape:bound', 'shape:except', 'shape:getio', 'shape:providers', 'shape:ref',
      'shape:room', 'shape:route', 'shape:route-strict', 'shape:ns',
      'shape:operator-io', 'shape:operator-global', 'shape:operator-route', 'shape:operator-except',
    ].sort());
  });

  it('merges client/server declarations and normalizes bounded template events', async () => {
    const root = makeTempRoot('portos-socket-inventory-');
    write(root, 'server/services/socket.js', `
      socket.on('demo:start', handler);
      io.emit('demo:done', data);
      io?.emit('demo:optional', data);
      socket.emit(\`demo:step:\${kind}\`, data);
    `);
    write(root, 'server/sockets/empty.js', 'export default {};');
    write(root, 'client/src/demo.jsx', `
      socket.emit('demo:start', {});
      socket.on('demo:done', handler);
    `);
    const inventory = await buildSocketEventInventory({ repoRoot: root });
    expect(inventory.events.find((event) => event.event === 'demo:start').directions).toEqual(['client-to-server']);
    expect(inventory.events.find((event) => event.event === 'demo:done').directions).toEqual(['server-to-client']);
    expect(inventory.events.map((event) => event.event)).toContain('demo:optional');
    expect(inventory.events.map((event) => event.event)).toContain('demo:step:{kind}');
    expect(inventory.events.every((event) => !('sources' in event) && !('line' in event))).toBe(true);
  });

  it('treats the runner client as private and the peer relay as a client end', async () => {
    const root = makeTempRoot('portos-socket-client-end-');
    write(root, 'server/services/cos/cosRunnerClient.js', `socket.on('agent:output', h);`);
    write(root, 'server/services/peer/peerSocketRelay.js', `
      socket.emit('peer:sync:subscribe');
      socket.on('peer:sync:event', h);
    `);
    write(root, 'client/src/empty.js', 'export default {};');
    const { events } = await buildSocketEventInventory({ repoRoot: root });
    expect(events.map(({ event, directions, serverEmitted }) => ({ event, directions, serverEmitted }))).toEqual([
      { event: 'peer:sync:event', directions: ['server-to-client'], serverEmitted: false },
      { event: 'peer:sync:subscribe', directions: ['client-to-server'], serverEmitted: false },
    ]);
  });

  it('excludes transport lifecycle hooks, raw net.Socket events, comments, realtime transport and isolated runner trees', async () => {
    const root = makeTempRoot('portos-socket-file-');
    write(root, 'server/sockets/empty.js', 'export default {};');
    write(root, 'server/cos-runner/isolated.js', `socket.emit('runner:internal');`);
    write(root, 'server/lib/realtime/engineServer.js', `socket.on('error', noop); socket.once('close', noop);`);
    write(root, 'server/lib/connectivity.js', `
      socket.once('connect', done);
      socket.once('timeout', done);
      socket.once('end', done);
      socket.once('close', done);
      socket.once('error', done);
      socket.once('finish', done);
    `);
    write(root, 'client/src/socket.js', `
      // greps for socket.emit('literal')
      /* socket.on('comment:ghost', handler) */
      socket.on('connect', handler);
      socket.on('connect_error', handler);
      socket.on('disconnect', handler);
      socket.on('shell:output', handler);
      socket.emit('shell:start', {});
    `);
    const names = (await buildSocketEventInventory({ repoRoot: root })).events.map((event) => event.event);
    expect(names).toEqual(['shell:output', 'shell:start']);
  });

  it('recognizes broadcastToSet, subscribers.broadcast, bindSubscriber, SIMPLE_BRIDGES, modelObservation, loops, maps and voice emit callbacks', async () => {
    const root = makeTempRoot('portos-socket-patterns-');
    write(root, 'server/services/socket/simpleBridges.js', `
      export const SIMPLE_BRIDGES = [
        { emitter: ev, event: 'updated', channel: 'bridge:alpha' },
        { emitter: ev, event: 'status', channel: 'bridge:beta', payload: noPayload },
      ];
    `);
    write(root, 'server/services/socket/subscribers.js', `
      export function registerDefaultSubscribers(socket, registry) {
        bindSubscriber(socket, 'media-jobs', registry, 'media-jobs');
      }
    `);
    write(root, 'server/services/modelObservation.js', `
      export function registerModelObservationSocket(socket) {
        register('loaded-models');
      }
    `);
    write(root, 'server/services/socket/bridges.js', `
      const ITEM_EVENTS = ['created', 'deleted'];
      const RECORD_MAP = { a: 'record:alpha', b: 'record:beta' };
      const TUPLE_CHANNELS = [['src', 'tuple:one'], ['src2', 'tuple:two']];
      const CONST_EVENT = 'const:emitted';
      const pending = new Set();
      pending.add(flag ? 'queued:one' : 'queued:two');
      const queued = [...pending];
      for (const socket of sockets) {
        for (const ev of queued) socket.emit(ev, {});
      }
      broadcastToSet(set, 'set:broadcast', {});
      subscribers.broadcast('topic', 'topic:push', {});
      emitToOperators(CONST_EVENT);
      const channel = RECORD_MAP[kind];
      if (channel) emitToOperators(channel, {});
      for (const event of ITEM_EVENTS) {
        ev.on(event, (d) => subscribers.broadcast('topic', \`item:\${event}\`, d));
      }
      for (const [src, target] of TUPLE_CHANNELS) {
        ev.on(src, (d) => broadcastToCos(target, d));
      }
      for (const [emitter, prefix] of [[img, 'img'], [vid, 'vid']]) {
        for (const step of ['started', 'done']) {
          emitter.on(step, (d) => emitToOperators(\`\${prefix}:\${step}\`, d));
        }
      }
    `);
    write(root, 'server/services/voice/realtimeSession.js', `
      emit('voice:realtime:audio', { pcm });
      emit('voice:realtime:interrupt', { replyId: null });
    `);
    write(root, 'client/src/empty.js', 'export default {};');
    const { events } = await buildSocketEventInventory({ repoRoot: root });
    const byName = Object.fromEntries(events.map((e) => [e.event, e]));
    for (const serverEvent of [
      'bridge:alpha', 'bridge:beta', 'media-jobs:subscribed', 'media-jobs:unsubscribed',
      'loaded-models:changed', 'queued:one', 'queued:two', 'set:broadcast', 'topic:push',
      'const:emitted', 'record:alpha', 'record:beta', 'item:created', 'item:deleted',
      'tuple:one', 'tuple:two', 'img:started', 'img:done', 'vid:started', 'vid:done',
      'voice:realtime:audio', 'voice:realtime:interrupt',
    ]) {
      expect(byName[serverEvent], serverEvent).toMatchObject({ directions: ['server-to-client'], serverEmitted: true });
    }
    for (const clientEvent of ['media-jobs:subscribe', 'media-jobs:unsubscribe', 'loaded-models:subscribe', 'loaded-models:unsubscribe']) {
      expect(byName[clientEvent], clientEvent).toMatchObject({ directions: ['client-to-server'], serverEmitted: false });
    }
    expect(byName['item:{event}']).toBeUndefined();
  });

  it('derives a unique current inventory with representative lifecycle events', async () => {
    const inventory = await getSocketEventInventory();
    expect(inventory.stats.events).toBeGreaterThan(100);
    expect(new Set(inventory.events.map((event) => event.event)).size).toBe(inventory.events.length);
    const names = new Set(inventory.events.map((event) => event.event));
    for (const event of [
      'cos:mind:event',
      'cos:subscribe',
      'voice:text',
      'shell:start',
      'image-gen:completed',
      'error:occurred',
      'backup:failed',
      'calendar:sync:started',
      'digital-twin:test-progress',
      'sharing:inbox-updated',
    ]) {
      expect(names.has(event), event).toBe(true);
    }
  });

  it('shares the first-use scan across the server process', async () => {
    // test-memo: never — Scans the source tree through a defaulted repository root.
    const first = getSocketEventInventory();
    const second = getSocketEventInventory();
    expect(second).toBe(first);
    expect((await first).stats.events).toBeGreaterThan(100);
  });
});
