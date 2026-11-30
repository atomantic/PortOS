/**
 * Two machines, end to end: realtime delete frames, the snapshot safety net,
 * remote delete on the owner, the owner's refusal, and the safety-net cadence.
 *
 * Each machine is a worker thread (../test/peerMachine.js) with its own module
 * graph, temp data root, identity and peer registry, serving the real
 * authGate + sync + peer-media + video-gen routes and a real Socket.IO server
 * on loopback; each dials the other with the real peer relay. Nothing on the
 * event path is mocked. Waits are event-driven (a machine's own history
 * invalidation or frame delivery); the cadence cases shift one machine's
 * Date.now instead of sleeping.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTempDataRoot } from '../lib/mockPathsDataRoot.js';
import { DISPOSABLE_ROOT_MARKER } from '../lib/dataRoot.js';

const SAFETY_NET_INTERVAL_MS = 5 * 60 * 1000;
const SECRET = 'example-pair-secret-'.padEnd(48, 'x');

// Cross-version federation (#20744): PORTOS_E2E_PEER_B_MACHINE names another
// release's server/test/peerMachine.js (a full tree with its own
// server/node_modules), so machine b runs that release's sync, relay and
// Socket.IO stack against this checkout's machine a.
const PEER_B_MACHINE = process.env.PORTOS_E2E_PEER_B_MACHINE;
const machineModule = (name) => (name === 'b' && PEER_B_MACHINE
  ? pathToFileURL(PEER_B_MACHINE)
  : new URL('../test/peerMachine.js', import.meta.url));

function startMachine(name) {
  const root = createTempDataRoot(`portos-e2e-${name}-`);
  writeFileSync(join(root, DISPOSABLE_ROOT_MARKER), '');
  // NODE_ENV=test stays (file backend, database write guard). VITEST goes, as
  // for start.test.js's boot: the real-data write guard resolves "real" through
  // PORTOS_DATA_ROOT, which here is the disposable temp root itself.
  const env = { ...process.env, PORTOS_DATA_ROOT: root };
  delete env.VITEST;
  const worker = new Worker(machineModule(name), {
    workerData: { root, name },
    env,
    stdout: true,
    stderr: true,
  });
  const output = [];
  worker.stdout.on('data', (chunk) => output.push(String(chunk)));
  worker.stderr.on('data', (chunk) => output.push(String(chunk)));
  const pending = new Map();
  let seq = 0;
  let dead = null;
  let markReady;
  let failStart;
  const ready = new Promise((resolve, reject) => { markReady = resolve; failStart = reject; });
  // After a crash or exit every outstanding and later call fails at once,
  // naming the machine, instead of waiting out the test timeout.
  const die = (reason) => {
    if (dead) return;
    dead = new Error(`machine ${name} ${reason}`);
    failStart(dead);
    for (const call of pending.values()) call.reject(dead);
    pending.clear();
  };
  worker.on('error', (err) => die(`crashed: ${err.message}`));
  worker.on('exit', (code) => die(`exited (code ${code})`));
  worker.on('message', (message) => {
    if (message.ready) return markReady();
    const call = pending.get(message.id);
    pending.delete(message.id);
    if (!call) return;
    if (!message.error) return call.resolve(message.result);
    const err = new Error(`${name}: ${message.error.message}`);
    Object.assign(err, { status: message.error.status, code: message.error.code });
    call.reject(err);
  });
  const call = (cmd, args) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, cmd, args });
  });
  return { name, root, ready, call, output, terminate: () => worker.terminate() };
}

// Teardown that runs even when a worker crashed or hangs: bounded stop, then
// terminate and remove the root regardless.
async function shutDown(machine) {
  try {
    let timer;
    const bound = new Promise((resolve) => { timer = setTimeout(resolve, 5000); });
    await Promise.race([machine.call('stop').catch(() => {}), bound]);
    clearTimeout(timer);
  } finally {
    await machine.terminate().catch(() => {});
    rmSync(machine.root, { recursive: true, force: true });
  }
}

const peerRecord = (m, port) => ({
  id: `rec-${m}`, instanceId: `inst-${m}`, name: `Machine ${m.toUpperCase()}`, address: '127.0.0.1', port,
  enabled: true, status: 'online', syncSecret: SECRET, peerAuthAccepted: true, mediaDeleteAllowed: true,
  syncCategories: { videoHistory: true, goals: true },
});

let a;
let b;

// The other machine applied (or this one committed) a video add/delete.
async function whenApplied(machine, op, id, trigger) {
  const { token } = await machine.call('armHistoryChange', { op, id });
  const result = await trigger();
  await machine.call('awaitHistoryChange', { token });
  return result;
}

const ids = async (machine) => (await machine.call('rows')).map((row) => row.id);
const row = async (machine, id) => (await machine.call('rows')).find((r) => r.id === id);
const syncPulls = (requests, category) => requests.filter((r) => r === `GET /api/sync/${category}/checksum`).length;

// A renders `id` while B's relay is subscribed to A, so B holds A's row.
async function renderOnAHeldByB(id) {
  await whenApplied(b, 'upsert', id, () => a.call('seedVideo', { id }));
  expect(await row(b, id)).toMatchObject({ originInstanceId: 'inst-a' });
}

beforeAll(async () => {
  a = startMachine('a');
  b = startMachine('b');
  await Promise.all([a.ready, b.ready]);
  const [{ port: portA }, { port: portB }] = await Promise.all([a.call('listen'), b.call('listen')]);
  await a.call('writeRegistry', { self: { instanceId: 'inst-a', name: 'Machine A' }, peers: [peerRecord('b', portB)] });
  await b.call('writeRegistry', { self: { instanceId: 'inst-b', name: 'Machine B' }, peers: [peerRecord('a', portA)] });
}, 120_000);

afterAll(async () => {
  await Promise.allSettled([a, b].filter(Boolean).map(shutDown));
});

// A failing case prints what both machines logged while it ran.
beforeEach(({ onTestFailed }) => {
  const marks = [a, b].map((machine) => machine?.output.length ?? 0);
  onTestFailed(() => {
    for (const [i, machine] of [a, b].entries()) {
      const logged = machine?.output.slice(marks[i]).join('');
      if (logged) process.stderr.write(`\n--- machine ${machine.name} output ---\n${logged}`);
    }
  });
});

describe('media deletes between two machines', () => {
  it('delete on A removes the row on B within the event path without a snapshot', async () => {
    await b.call('connectRelay', { peerId: 'rec-a' });
    await renderOnAHeldByB('v-event');
    await a.call('takeRequests');

    const result = await whenApplied(b, 'delete', 'v-event', () => a.call('deleteVideo', { id: 'v-event' }));

    expect(result.status).toBe('deleted');
    expect(await a.call('files', { id: 'v-event' })).toEqual({ video: false, thumbnail: false });
    expect(await a.call('trashed')).toEqual(expect.arrayContaining([expect.stringMatching(/-v-event\.mp4$/), expect.stringMatching(/-v-event\.jpg$/)]));
    expect(await ids(b)).not.toContain('v-event');
    expect(await b.call('tombstones')).toContain('v-event');
    // B never pulled a snapshot from A: the frame alone carried the delete.
    expect((await a.call('takeRequests')).filter((r) => r.startsWith('GET /api/sync/'))).toEqual([]);
    await b.call('disconnectRelay', { peerId: 'rec-a' });
  });

  it('B offline during delete converges on reconnect via snapshot', async () => {
    await b.call('connectRelay', { peerId: 'rec-a' });
    await renderOnAHeldByB('v-offline');
    await b.call('disconnectRelay', { peerId: 'rec-a' });

    await a.call('deleteVideo', { id: 'v-offline' });
    expect((await a.call('awaitDelivery', { op: 'delete', id: 'v-offline' })).sockets).toBe(0);
    expect(await ids(b)).toContain('v-offline');

    // B comes back: the orchestrator's peer:online handler pulls A's snapshot,
    // whose tombstone retires the row.
    await b.call('startOrchestrator');
    await a.call('takeRequests');
    const sync = await whenApplied(b, 'delete', 'v-offline', () => b.call('emitPeerOnline', { peerId: 'rec-a' }));
    await b.call('stopOrchestrator');

    expect(sync.error ?? null).toBeNull();

    expect(await ids(b)).not.toContain('v-offline');
    expect(await b.call('tombstones')).toContain('v-offline');
    expect(await a.call('takeRequests')).toContain('GET /api/sync/videoHistory/snapshot');
  });

  it('delete on B of an A-owned video removes files on A and the row on both', async () => {
    await b.call('connectRelay', { peerId: 'rec-a' });
    await renderOnAHeldByB('v-remote');
    await a.call('takeRequests');

    const result = await b.call('deleteVideo', { id: 'v-remote' });

    expect(result).toMatchObject({ status: 'deleted', peerName: 'Machine A' });
    expect(await a.call('takeRequests')).toContain('POST /api/peer-media/delete');
    expect(await a.call('files', { id: 'v-remote' })).toEqual({ video: false, thumbnail: false });
    // Moved to A's trash (the OS trash stand-in), not erased.
    expect(await a.call('trashed')).toEqual(expect.arrayContaining([expect.stringMatching(/-v-remote\.mp4$/), expect.stringMatching(/-v-remote\.jpg$/)]));
    expect(await ids(a)).not.toContain('v-remote');
    expect(await ids(b)).not.toContain('v-remote');
    expect(await a.call('tombstones')).toContain('v-remote');
    expect(await b.call('tombstones')).toContain('v-remote');
    // The owner announced its own delete, and the frame reached B's relay.
    expect((await a.call('awaitDelivery', { op: 'delete', id: 'v-remote' })).sockets).toBe(1);
    await b.call('disconnectRelay', { peerId: 'rec-a' });
  });

  it("capability off on A refuses B's delete", async () => {
    await b.call('connectRelay', { peerId: 'rec-a' });
    await renderOnAHeldByB('v-refused');
    await a.call('setPeerFields', { peerId: 'rec-b', fields: { mediaDeleteAllowed: false } });

    const response = await b.call('deleteVideoFromUi', { id: 'v-refused' });

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('MEDIA_DELETE_FORBIDDEN');
    expect(await a.call('files', { id: 'v-refused' })).toEqual({ video: true, thumbnail: true });
    expect(await ids(a)).toContain('v-refused');
    expect(await a.call('tombstones')).not.toContain('v-refused');
    expect(await b.call('tombstones')).not.toContain('v-refused');
    // B's card is back to normal: no pending-delete badge, not hidden.
    const held = await row(b, 'v-refused');
    expect(held.pendingDelete).toBeUndefined();
    expect(held.hidden).not.toBe(true);
    await a.call('setPeerFields', { peerId: 'rec-b', fields: { mediaDeleteAllowed: true } });
  });
});

// #14087: a backup restore brings back the row and bytes of a deleted video.
describe('restoring a deleted video from a backup', () => {
  it('the owner un-deletes it and a peer holding the delete receives it again', async () => {
    await b.call('connectRelay', { peerId: 'rec-a' });
    await renderOnAHeldByB('v-restore-own');
    const original = await a.call('fullRow', { id: 'v-restore-own' });
    await whenApplied(b, 'delete', 'v-restore-own', () => a.call('deleteVideo', { id: 'v-restore-own' }));
    expect(await b.call('tombstones')).toContain('v-restore-own');

    const restored = await whenApplied(b, 'upsert', 'v-restore-own', () => a.call('restoreVideoFromBackup', { row: original }));

    expect(restored.videos).toEqual(['v-restore-own']);
    expect(await a.call('tombstones')).not.toContain('v-restore-own');
    expect((await row(a, 'v-restore-own')).restoredAt).toEqual(expect.any(String));
    // B admitted the row past its copy of the delete and dropped that copy.
    expect(await row(b, 'v-restore-own')).toMatchObject({ originInstanceId: 'inst-a', restoredAt: expect.any(String) });
    expect(await b.call('tombstones')).not.toContain('v-restore-own');
    await b.call('disconnectRelay', { peerId: 'rec-a' });
  });

  it("a peer-owned restored row keeps the owner's delete record", async () => {
    await b.call('connectRelay', { peerId: 'rec-a' });
    await renderOnAHeldByB('v-restore-peer');
    const held = await b.call('fullRow', { id: 'v-restore-peer' });
    await b.call('deleteVideo', { id: 'v-restore-peer' });
    expect(await b.call('tombstones')).toContain('v-restore-peer');
    const mark = b.output.length;

    const restored = await b.call('restoreVideoFromBackup', { row: held });

    expect(restored.videos).toEqual([]);
    expect(await b.call('tombstones')).toContain('v-restore-peer');
    expect(b.output.slice(mark).join('')).toMatch(/Restored video v-restore-peer keeps its delete record: owned by inst-a/);
    await b.call('disconnectRelay', { peerId: 'rec-a' });
  });
});

describe('safety-net cadence', () => {
  afterAll(async () => {
    await a?.call('shiftClock', { ms: 0 });
    await a?.call('disconnectRelay', { peerId: 'rec-b' });
  });

  it('the safety-net tick does not re-sync a realtime-connected peer within 5 minutes but does after', async () => {
    await a.call('connectRelay', { peerId: 'rec-b' });
    await b.call('takeRequests');

    // First sync with the peer in this process: always pulls.
    await a.call('syncTick');
    let pulled = await b.call('takeRequests');
    expect(syncPulls(pulled, 'videoHistory')).toBe(1);
    expect(syncPulls(pulled, 'goals')).toBe(1);

    await a.call('shiftClock', { ms: 60_000 });
    await a.call('syncTick');
    pulled = await b.call('takeRequests');
    expect(syncPulls(pulled, 'videoHistory')).toBe(0);
    expect(syncPulls(pulled, 'goals')).toBe(1);

    // peer:online and a manual sync still pull every category.
    await a.call('syncWithPeer', { peerId: 'rec-b' });
    expect(syncPulls(await b.call('takeRequests'), 'videoHistory')).toBe(1);

    await a.call('shiftClock', { ms: 60_000 + SAFETY_NET_INTERVAL_MS + 1000 });
    await a.call('syncTick');
    expect(syncPulls(await b.call('takeRequests'), 'videoHistory')).toBe(1);
  });

  it('a peer without a realtime subscription keeps the 60s cadence', async () => {
    // Same peer, freshly synced, but no live subscription (an older peer never
    // advertises one; an unpaired one is never sent frames).
    await a.call('disconnectRelay', { peerId: 'rec-b' });
    expect(await a.call('realtimeSince', { peerId: 'rec-b' })).toBeNull();
    await b.call('takeRequests');

    await a.call('syncTick');
    expect(syncPulls(await b.call('takeRequests'), 'videoHistory')).toBe(1);
    await a.call('shiftClock', { ms: 60_000 + SAFETY_NET_INTERVAL_MS + 61_000 });
    await a.call('syncTick');
    expect(syncPulls(await b.call('takeRequests'), 'videoHistory')).toBe(1);
  });
});

// A renders `id`; B pulls A's snapshot (the row) and byte inventory, and holds
// a copy of the bytes, so each machine is a holder B knows of.
async function heldOnBoth(id) {
  await a.call('seedVideo', { id });
  await b.call('syncWithPeer', { peerId: 'rec-a' });
  expect(await row(b, id)).toMatchObject({ originInstanceId: 'inst-a' });
  await b.call('copyBytes', { id });
}

const holdersOf = async (machine, id) => (await machine.call('holders')).items[`video:${id}.mp4`] ?? null;

describe('media held by both machines', () => {
  beforeAll(async () => {
    await Promise.all([a, b].map((machine) => machine.call('shiftClock', { ms: 0 })));
  });

  it('moves a collection to a peer, preserving distinct bytes and collection membership', async () => {
    const ids = ['v-collection-copy', 'v-collection-duplicate', 'v-collection-conflict'];
    for (const id of ids) await b.call('seedVideo', { id });
    await a.call('copyBytes', { id: ids[1] });
    await a.call('copyBytes', { id: ids[2], bytes: 'different peer render' });
    const created = await b.call('collectionRequest', { body: { name: 'Collection primary test' } });
    expect(created.status).toBe(201);
    const path = `/${created.body.id}`;
    const added = await b.call('collectionRequest', { path: `${path}/items/bulk`, body: {
      add: ids.map((ref) => ({ kind: 'video', ref })),
    } });
    expect(added.status).toBe(200);
    const requested = await b.call('collectionRequest', { path: `${path}/primary`, body: { instanceId: 'inst-a' } });
    expect(requested.status).toBe(202);

    await vi.waitFor(async () => {
      const status = await b.call('collectionRequest', { path: `${path}/primary` });
      expect(status.body).toMatchObject({
        instanceId: 'inst-a',
        run: { running: false, completed: 3, released: 2, kept: 1, pending: 0, failed: 0 },
      });
    }, { timeout: 10_000 });
    for (const id of ids.slice(0, 2)) {
      expect((await b.call('files', { id })).video).toBe(false);
      expect(await b.call('fetchOwnVideo', { id })).toEqual({ status: 200, location: 'remote', body: `synthetic-video-${id}` });
    }
    expect((await b.call('files', { id: ids[2] })).video).toBe(true);
    expect((await a.call('fetchOwnVideo', { id: ids[2] })).body).toBe('different peer render');
    expect(await b.call('tombstones')).not.toContain(ids[0]);
    const collection = await b.call('collectionRequest', { path });
    expect(collection.body.items.map(({ ref }) => ref)).toEqual(ids);
  });

  it('keeps an offline duplicate that changes before its verified release drains', async () => {
    const ref = 'v-collection-offline';
    await heldOnBoth(ref);
    const created = await b.call('collectionRequest', { body: { name: 'Collection pending release' } });
    const path = `/${created.body.id}`;
    await b.call('collectionRequest', { path: `${path}/items`, body: { kind: 'video', ref } });
    await b.call('setPeerFields', { peerId: 'rec-a', fields: { status: 'offline' } });
    try {
      const requested = await b.call('collectionRequest', { path: `${path}/primary`, body: { instanceId: 'inst-b' } });
      expect(requested.status).toBe(202);
      await vi.waitFor(async () => {
        const status = await b.call('collectionRequest', { path: `${path}/primary` });
        expect(status.body.run).toMatchObject({ running: false, completed: 1, pending: 1 });
      });
      await a.call('copyBytes', { id: ref, bytes: 'updated while offline' });
    } finally {
      await b.call('setPeerFields', { peerId: 'rec-a', fields: { status: 'online' } });
    }

    expect(await b.call('drainReleases', { peerId: 'rec-a' })).toBe(0);
    expect((await a.call('fetchOwnVideo', { id: ref })).body).toBe('updated while offline');
    expect((await b.call('fetchOwnVideo', { id: ref })).body).toBe(`synthetic-video-${ref}`);
  });

  it('lists both holders, and Make primary releases the other copy, which then streams from the primary', async () => {
    await heldOnBoth('v-multi');
    const before = await holdersOf(b, 'v-multi');
    expect(before).toMatchObject({ cardKeys: ['video:v-multi'] });
    expect(before.holders.map((h) => h.name)).toEqual(['This machine', 'Machine A']);
    await a.call('takeRequests');

    const result = await b.call('makePrimary', { kind: 'video', filename: 'v-multi.mp4', instanceId: 'inst-b' });

    expect(result).toMatchObject({ primaryInstanceId: 'inst-b', released: [{ name: 'Machine A' }], pending: [], kept: [] });
    expect(await a.call('takeRequests')).toContain('POST /api/peer-media/release');
    // A's bytes went to its trash; its row stays, now naming B as primary.
    expect((await a.call('files', { id: 'v-multi' })).video).toBe(false);
    expect(await a.call('trashed')).toEqual(expect.arrayContaining([expect.stringMatching(/-v-multi\.mp4$/)]));
    expect(await a.call('fullRow', { id: 'v-multi' })).toMatchObject({ primaryInstanceId: 'inst-b' });
    expect((await a.call('hostedEntries'))['video:v-multi.mp4']).toMatchObject({ peerId: 'inst-b' });
    expect(await a.call('fetchOwnVideo', { id: 'v-multi' })).toEqual({ status: 200, location: 'remote', body: 'synthetic-video-v-multi' });
    // B keeps its copy and is the only holder left.
    expect((await b.call('files', { id: 'v-multi' })).video).toBe(true);
    expect(await holdersOf(b, 'v-multi')).toBeNull();
  });

  it('making the other machine primary has it confirm first, then releases the copy here', async () => {
    await heldOnBoth('v-there');
    await a.call('takeRequests');

    const result = await b.call('makePrimary', { kind: 'video', filename: 'v-there.mp4', instanceId: 'inst-a' });

    expect(result).toMatchObject({ primaryInstanceId: 'inst-a', released: [{ name: 'This machine' }] });
    // A confirmed through the release route and kept its copy.
    expect(await a.call('takeRequests')).toContain('POST /api/peer-media/release');
    expect((await a.call('files', { id: 'v-there' })).video).toBe(true);
    expect(await a.call('fullRow', { id: 'v-there' })).toMatchObject({ primaryInstanceId: 'inst-a' });
    expect((await b.call('files', { id: 'v-there' })).video).toBe(false);
    expect(await b.call('fetchOwnVideo', { id: 'v-there' })).toEqual({ status: 200, location: 'remote', body: 'synthetic-video-v-there' });
  });

  it('a holder that is offline keeps its copy, shown pending, until its queued release is delivered', async () => {
    await heldOnBoth('v-queued');
    await b.call('setPeerFields', { peerId: 'rec-a', fields: { status: 'offline' } });

    const result = await b.call('makePrimary', { kind: 'video', filename: 'v-queued.mp4', instanceId: 'inst-b' });

    expect(result).toMatchObject({ released: [], pending: [{ name: 'Machine A' }] });
    expect((await a.call('files', { id: 'v-queued' })).video).toBe(true);
    const waiting = await holdersOf(b, 'v-queued');
    expect(waiting.holders).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Machine A', releasePending: true })]));

    await b.call('setPeerFields', { peerId: 'rec-a', fields: { status: 'online' } });
    expect(await b.call('drainReleases', { peerId: 'rec-a' })).toBe(1);
    expect((await a.call('files', { id: 'v-queued' })).video).toBe(false);
    expect(await holdersOf(b, 'v-queued')).toBeNull();
  });

  it('a holder that refuses media delete for this machine keeps its copy and says so', async () => {
    await heldOnBoth('v-refused');
    await a.call('setPeerFields', { peerId: 'rec-b', fields: { mediaDeleteAllowed: false } });

    const result = await b.call('makePrimary', { kind: 'video', filename: 'v-refused.mp4', instanceId: 'inst-b' });

    expect(result).toMatchObject({ released: [], pending: [], kept: [{ name: 'Machine A', reason: 'media delete is turned off there' }] });
    expect((await a.call('files', { id: 'v-refused' })).video).toBe(true);
    expect((await holdersOf(b, 'v-refused')).holders).toHaveLength(2);
    await a.call('setPeerFields', { peerId: 'rec-b', fields: { mediaDeleteAllowed: true } });
  });

  it('refuses a primary that does not hold the bytes', async () => {
    await heldOnBoth('v-gone');
    // A deletes its copy while B is not listening, so B still lists A as a holder.
    await a.call('deleteVideo', { id: 'v-gone' });
    await expect(b.call('makePrimary', { kind: 'video', filename: 'v-gone.mp4', instanceId: 'inst-a' }))
      .rejects.toMatchObject({ code: 'PRIMARY_NOT_HOLDING' });
    expect((await b.call('files', { id: 'v-gone' })).video).toBe(true);
    expect((await holdersOf(b, 'v-gone'))).toBeNull();
  });
});
