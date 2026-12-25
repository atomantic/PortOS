/**
 * Host-mode media: the index, the location resolver, and the static-mount
 * fallback that renders a peer-hosted file through an unchanged local URL.
 * Real files under a temp data root; only the peer transport is faked.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { Readable } from 'node:stream';
import { get } from 'node:http';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeLoopbackServer, request, startLoopbackServer } from '../../lib/testHelper.js';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-peer-hosted-media-');
const { readJSONFileSpy, snapshotSpy, statSpy } = vi.hoisted(() => ({
  readJSONFileSpy: vi.fn(),
  snapshotSpy: vi.fn(),
  statSpy: vi.fn(),
}));
let actualStat;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  actualStat = actual.stat;
  statSpy.mockImplementation((...args) => actualStat(...args));
  return { ...actual, stat: (...args) => statSpy(...args) };
});
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  const proxied = makePathsProxy(actual, { dataRoot: tempRoot });
  return new Proxy(proxied, {
    get(target, property, receiver) {
      if (property === 'readJSONFile') {
        return (...args) => {
          readJSONFileSpy(...args);
          return actual.readJSONFile(...args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
});
let actualLocalMediaFilenames;
vi.mock('../../lib/mediaFileInfo.js', async (importOriginal) => {
  const actual = await importOriginal();
  actualLocalMediaFilenames = actual.localMediaFilenames;
  snapshotSpy.mockImplementation((...args) => actualLocalMediaFilenames(...args));
  return { ...actual, localMediaFilenames: (...args) => snapshotSpy(...args) };
});
afterAll(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const PEER = { id: 'p1', instanceId: 'peer-instance-1', name: 'Studio Mac', host: 'peer.example.com', port: 5555 };
const getPeers = vi.fn(async () => [PEER]);
vi.mock('../instances.js', () => ({ getPeers: (...args) => getPeers(...args) }));

const streamRequest = vi.fn();
const peerFetch = vi.fn();
vi.mock('../../lib/peer/peerHttpClient.js', () => ({ peerStreamRequest: (...args) => streamRequest(...args), peerFetch: (...args) => peerFetch(...args) }));
const { peerStreamRequest: realPeerStreamRequest } = await vi.importActual('../../lib/peer/peerHttpClient.js');

const { markHosted, unmarkHosted, hostFileOn, reconcileHostedMedia, releasedHostedKeys, takeHostedAssets, resolveMediaLocations, hostedByForCollectionItems, hostedCountsByPeer, hostedKeysOf, peerServesFile, listHostedEntries, __resetPeerCooldown } = await import('./peerHostedMedia.js');
const { mountAssetRoutes } = await import('../assetMounts.js');
const { saveHistory } = await import('../videoGen/history.js');

let app;
beforeAll(() => {
  mkdirSync(join(tempRoot, 'images'), { recursive: true });
  mkdirSync(join(tempRoot, 'videos'), { recursive: true });
  writeFileSync(join(tempRoot, 'images', 'local.png'), 'LOCALBYTES');
  app = express();
  mountAssetRoutes(app);
});

beforeEach(async () => {
  streamRequest.mockReset();
  peerFetch.mockReset();
  __resetPeerCooldown();
  readJSONFileSpy.mockClear();
  snapshotSpy.mockReset();
  snapshotSpy.mockImplementation((...args) => actualLocalMediaFilenames(...args));
  statSpy.mockReset();
  statSpy.mockImplementation((...args) => actualStat(...args));
  getPeers.mockImplementation(async () => [PEER]);
  rmSync(join(tempRoot, 'peer-hosted-media.json'), { force: true });
  rmSync(join(tempRoot, 'video-history.json'), { force: true });
});

describe('hosted index reads', () => {
  it('reuses a frozen parsed index until a write, then exposes the new entry', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'first.png' }]);
    readJSONFileSpy.mockClear();

    const first = await listHostedEntries();
    const second = await listHostedEntries();
    expect(first).toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(readJSONFileSpy).toHaveBeenCalledTimes(1);

    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'second.png' }]);
    expect(await listHostedEntries()).toHaveProperty('image:second.png');
  });

  it('picks up an externally replaced index on the next read', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'before.png' }]);
    expect(await listHostedEntries()).toHaveProperty('image:before.png');

    const replacement = join(tempRoot, 'peer-hosted-media-replacement.json');
    writeFileSync(replacement, JSON.stringify({ version: 1, entries: { 'image:after.png': { peerId: PEER.instanceId } } }));
    renameSync(replacement, join(tempRoot, 'peer-hosted-media.json'));

    expect(await listHostedEntries()).toHaveProperty('image:after.png');
  });
});

const upstream = (body, status = 200, headers = {}) => ({
  status,
  headers: { 'content-type': 'image/png', 'content-length': String(body.length), ...headers },
  stream: Readable.from([Buffer.from(body)]),
});

describe('Make-primary release marks', () => {
  it('survive fresh host evidence from the same peer (inventory reconcile and markHosted)', async () => {
    await hostFileOn('image', 'released.png', PEER.instanceId);
    await hostFileOn('video', 'released.mp4', PEER.instanceId);
    await reconcileHostedMedia(PEER.instanceId, 'image', ['released.png'], ['released.png']);
    await markHosted(PEER.instanceId, [{ kind: 'video', filename: 'released.mp4' }]);
    expect(await releasedHostedKeys()).toEqual(new Set(['image:released.png', 'video:released.mp4']));
  });
});

describe('hostedByForCollectionItems', () => {
  it('maps only absent, hosted collection files to their hosts', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'remote.png' }, { kind: 'image', filename: 'local.png' }]);
    await markHosted('peer-instance-2', [{ kind: 'image', filename: 'remote.png' }]);
    const hostedBy = await hostedByForCollectionItems([
      { kind: 'image', ref: 'local.png' }, { kind: 'image', ref: 'remote.png' }, { kind: 'image', ref: 'nowhere.png' },
    ]);
    expect(hostedBy).toEqual({ 'image:remote.png': [PEER.instanceId, 'peer-instance-2'] });
    expect(hostedCountsByPeer(hostedBy)).toEqual({ [PEER.instanceId]: 1, 'peer-instance-2': 1 });
  });

  it('snapshots only needed kinds once, skips symlinks to regular files, and reuses caller localByKind', async () => {
    const linkPath = join(tempRoot, 'images', 'hostedby-linked.png');
    await markHosted(PEER.instanceId, [
      { kind: 'image', filename: 'hostedby-remote-1.png' },
      { kind: 'image', filename: 'hostedby-remote-2.png' },
      { kind: 'image', filename: 'hostedby-linked.png' },
    ]);
    symlinkSync('local.png', linkPath, 'file');
    try {
      snapshotSpy.mockClear();
      const items = [
        { kind: 'image', ref: 'hostedby-remote-1.png' },
        { kind: 'image', ref: 'hostedby-remote-2.png' },
        { kind: 'image', ref: 'hostedby-linked.png' },
        { kind: 'video', ref: 'unhosted-video.mp4' },
      ];
      expect(await hostedByForCollectionItems(items)).toEqual({
        'image:hostedby-remote-1.png': [PEER.instanceId],
        'image:hostedby-remote-2.png': [PEER.instanceId],
      });
      expect(snapshotSpy.mock.calls).toEqual([[join(tempRoot, 'images')]]);

      snapshotSpy.mockClear();
      const localByKind = new Map([['image', new Set(['hostedby-linked.png', 'hostedby-remote-1.png'])]]);
      expect(await hostedByForCollectionItems(items, { localByKind })).toEqual({
        'image:hostedby-remote-2.png': [PEER.instanceId],
      });
      expect(snapshotSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(linkPath, { force: true });
    }
  });
});

describe('markHosted and reconcileHostedMedia async stat revalidation', () => {
  it('markHosted uses bounded async stat without full directory snapshots and skips symlinks to regular files', async () => {
    const linkPath = join(tempRoot, 'images', 'mark-linked.png');
    symlinkSync('local.png', linkPath, 'file');
    try {
      snapshotSpy.mockClear();
      statSpy.mockClear();
      const changed = await markHosted(PEER.instanceId, [
        { kind: 'image', filename: 'local.png' },
        { kind: 'image', filename: 'mark-linked.png' },
        { kind: 'image', filename: 'mark-remote-1.png' },
        { kind: 'image', filename: 'mark-remote-2.png' },
        { kind: 'image', filename: 'mark-remote-2.png' },
        { kind: 'video', filename: 'mark-video-1.mp4' },
        { kind: 'unknown', filename: 'ignored.bin' },
      ]);
      expect(changed).toBe(4);
      expect(snapshotSpy).not.toHaveBeenCalled();
      const mediaStats = statSpy.mock.calls.map(([p]) => p).filter((p) => !p.endsWith('peer-hosted-media.json')).sort();
      expect(mediaStats).toEqual([
        join(tempRoot, 'images', 'local.png'),
        join(tempRoot, 'images', 'mark-linked.png'),
        join(tempRoot, 'images', 'mark-remote-1.png'),
        join(tempRoot, 'images', 'mark-remote-2.png'),
        join(tempRoot, 'videos', 'mark-video-1.mp4'),
      ].sort());
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set([
        'image:mark-remote-1.png',
        'image:mark-remote-2.png',
        'video:mark-video-1.mp4',
      ]));

      snapshotSpy.mockClear();
      statSpy.mockClear();
      expect(await markHosted(PEER.instanceId, [{ kind: 'unknown', filename: 'ignored.bin' }])).toBe(0);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(statSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(linkPath, { force: true });
    }
  });

  it('reconcileHostedMedia uses bounded async stat without full directory snapshots, skips symlinks, and skips stat when empty', async () => {
    const linkPath = join(tempRoot, 'images', 'reconcile-linked.png');
    symlinkSync('local.png', linkPath, 'file');
    try {
      snapshotSpy.mockClear();
      statSpy.mockClear();
      await reconcileHostedMedia(
        PEER.instanceId,
        'image',
        ['local.png', 'reconcile-linked.png', 'reconcile-remote-1.png', 'reconcile-remote-2.png'],
        ['local.png', 'reconcile-linked.png', 'reconcile-remote-1.png', 'reconcile-remote-2.png'],
      );
      expect(snapshotSpy).not.toHaveBeenCalled();
      const mediaStats = statSpy.mock.calls.map(([p]) => p).filter((p) => !p.endsWith('peer-hosted-media.json')).sort();
      expect(mediaStats).toEqual([
        join(tempRoot, 'images', 'local.png'),
        join(tempRoot, 'images', 'reconcile-linked.png'),
        join(tempRoot, 'images', 'reconcile-remote-1.png'),
        join(tempRoot, 'images', 'reconcile-remote-2.png'),
      ].sort());
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set([
        'image:reconcile-remote-1.png',
        'image:reconcile-remote-2.png',
      ]));

      snapshotSpy.mockClear();
      statSpy.mockClear();
      await reconcileHostedMedia(PEER.instanceId, 'image', [], ['reconcile-remote-1.png']);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(statSpy.mock.calls.map(([p]) => p).filter((p) => !p.endsWith('peer-hosted-media.json'))).toEqual([]);
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set(['image:reconcile-remote-2.png']));
    } finally {
      rmSync(linkPath, { force: true });
    }
  });

  it('commits concurrent reconcileHostedMedia and markHosted calls in invocation order when queued stat is delayed', async () => {
    const firstStatStarted = Promise.withResolvers();
    const firstStatRelease = Promise.withResolvers();
    const raceAPath = join(tempRoot, 'images', 'race-a.png');
    statSpy.mockImplementation(async (targetPath, ...rest) => {
      if (targetPath === raceAPath) {
        firstStatStarted.resolve();
        await firstStatRelease.promise;
      }
      return actualStat(targetPath, ...rest);
    });

    // Older reconcile says peer has race-a.png; newer reconcile says peer has race-b.png (not race-a.png).
    const older = reconcileHostedMedia(PEER.instanceId, 'image', ['race-a.png'], ['race-a.png', 'race-b.png']);
    await firstStatStarted.promise;
    const newer = reconcileHostedMedia(PEER.instanceId, 'image', ['race-b.png'], ['race-a.png', 'race-b.png']);

    firstStatRelease.resolve();
    await Promise.all([older, newer]);

    expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set(['image:race-b.png']));

    // Older markHosted held inside its queued stat followed by a newer empty reconcile (no stat).
    const markStatStarted = Promise.withResolvers();
    const markStatRelease = Promise.withResolvers();
    const raceMarkPath = join(tempRoot, 'images', 'race-mark.png');
    statSpy.mockImplementation(async (targetPath, ...rest) => {
      if (targetPath === raceMarkPath) {
        markStatStarted.resolve();
        await markStatRelease.promise;
      }
      return actualStat(targetPath, ...rest);
    });
    const olderMark = markHosted(PEER.instanceId, [{ kind: 'image', filename: 'race-mark.png' }]);
    await markStatStarted.promise;
    const newerClear = reconcileHostedMedia(PEER.instanceId, 'image', [], ['race-mark.png']);

    markStatRelease.resolve();
    await Promise.all([olderMark, newerClear]);

    expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set(['image:race-b.png']));
  });

  it('observes local file arrival while mutations are waiting in queueWrite', async () => {
    const markPath = join(tempRoot, 'images', 'arriving-mark.png');
    const reconcilePath = join(tempRoot, 'images', 'arriving-reconcile.png');
    const takePath = join(tempRoot, 'images', 'arriving-take.png');
    const gatePath = join(tempRoot, 'images', 'arrival-gate.png');
    const gateStarted = Promise.withResolvers();
    const gateRelease = Promise.withResolvers();
    statSpy.mockImplementation(async (targetPath, ...rest) => {
      if (targetPath === gatePath) {
        gateStarted.resolve();
        await gateRelease.promise;
      }
      return actualStat(targetPath, ...rest);
    });
    try {
      const gatePromise = markHosted(PEER.instanceId, [{ kind: 'image', filename: 'arrival-gate.png' }]);
      await gateStarted.promise;

      const sha = 'c'.repeat(64);
      const markPromise = markHosted(PEER.instanceId, [{ kind: 'image', filename: 'arriving-mark.png' }]);
      const reconcilePromise = reconcileHostedMedia(PEER.instanceId, 'image', ['arriving-reconcile.png'], ['arriving-reconcile.png']);
      const takePromise = takeHostedAssets(
        PEER.instanceId,
        [{ kind: 'image', filename: 'arriving-take.png', sha256: sha }],
        new Set(['image:arriving-take.png']),
      );

      // Local copies arrive on disk before the queued mutations run their commit-boundary stat.
      writeFileSync(markPath, 'LOCAL-ARRIVED');
      writeFileSync(reconcilePath, 'LOCAL-ARRIVED');
      writeFileSync(takePath, 'LOCAL-ARRIVED');
      gateRelease.resolve();

      const [, markChanged, , remaining] = await Promise.all([gatePromise, markPromise, reconcilePromise, takePromise]);
      expect(markChanged).toBe(0);
      expect(remaining.map((a) => a.filename)).toEqual(['arriving-take.png']);
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set(['image:arrival-gate.png']));
    } finally {
      rmSync(markPath, { force: true });
      rmSync(reconcilePath, { force: true });
      rmSync(takePath, { force: true });
    }
  });

  it('observes local file removal while mutations are waiting in queueWrite', async () => {
    const markPath = join(tempRoot, 'images', 'vanishing-mark.png');
    const reconcilePath = join(tempRoot, 'images', 'vanishing-reconcile.png');
    const takePath = join(tempRoot, 'images', 'vanishing-take.png');
    const gatePath = join(tempRoot, 'images', 'removal-gate.png');
    writeFileSync(markPath, 'TEMP-LOCAL');
    writeFileSync(reconcilePath, 'TEMP-LOCAL');
    writeFileSync(takePath, 'TEMP-LOCAL');
    const gateStarted = Promise.withResolvers();
    const gateRelease = Promise.withResolvers();
    statSpy.mockImplementation(async (targetPath, ...rest) => {
      if (targetPath === gatePath) {
        gateStarted.resolve();
        await gateRelease.promise;
      }
      return actualStat(targetPath, ...rest);
    });
    try {
      const gatePromise = markHosted(PEER.instanceId, [{ kind: 'image', filename: 'removal-gate.png' }]);
      await gateStarted.promise;

      const sha = 'd'.repeat(64);
      const markPromise = markHosted(PEER.instanceId, [{ kind: 'image', filename: 'vanishing-mark.png' }]);
      const reconcilePromise = reconcileHostedMedia(PEER.instanceId, 'image', ['vanishing-reconcile.png'], ['vanishing-reconcile.png']);
      const takePromise = takeHostedAssets(
        PEER.instanceId,
        [{ kind: 'image', filename: 'vanishing-take.png', sha256: sha }],
        new Set(['image:vanishing-take.png']),
      );

      // Local copies are removed before the queued mutations run their commit-boundary stat.
      rmSync(markPath, { force: true });
      rmSync(reconcilePath, { force: true });
      rmSync(takePath, { force: true });
      gateRelease.resolve();

      const [, markChanged, , remaining] = await Promise.all([gatePromise, markPromise, reconcilePromise, takePromise]);
      expect(markChanged).toBe(1);
      expect(remaining).toEqual([]);
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set([
        'image:removal-gate.png',
        'image:vanishing-mark.png',
        'image:vanishing-reconcile.png',
        'image:vanishing-take.png',
      ]));
    } finally {
      rmSync(markPath, { force: true });
      rmSync(reconcilePath, { force: true });
      rmSync(takePath, { force: true });
    }
  });
});

describe('resolveMediaLocations', () => {
  it('reports local, peer-hosted (with the host name) and missing files', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'remote.png' }, { kind: 'video', filename: 'v1.mp4' }]);
    const result = await resolveMediaLocations([
      { kind: 'image', ref: 'local.png' },
      { kind: 'image', ref: 'remote.png' },
      { kind: 'video', ref: 'v1' }, // bare video id → v1.mp4
      { kind: 'image', ref: 'nobody-has-this.png' },
    ]);
    expect(result).toEqual([
      { location: 'local' },
      { location: 'remote', hostPeerId: PEER.instanceId, hostPeerName: 'Studio Mac' },
      { location: 'remote', hostPeerId: PEER.instanceId, hostPeerName: 'Studio Mac' },
      { location: 'missing' },
    ]);
  });

  it('snapshots only the needed directory once and treats symlinks to regular files as local', async () => {
    symlinkSync('local.png', join(tempRoot, 'images', 'linked.png'), 'file');
    mkdirSync(join(tempRoot, 'images', 'folder.png'));
    const names = ['folder.png', ...Array(20).fill('linked.png')];
    const result = await resolveMediaLocations(names.map(ref => ({ kind: 'image', ref })));
    expect(result.map(item => item.location)).toEqual(['missing', ...Array(20).fill('local')]);
    expect(snapshotSpy.mock.calls).toEqual([[join(tempRoot, 'images')]]);
  });

  it('never marks a file that already exists locally as hosted', async () => {
    expect(await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'local.png' }])).toBe(0);
  });

  it('drops the entry only once the bytes are actually local', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'arriving.png' }]);
    expect(await unmarkHosted('image', 'arriving.png')).toBe(false); // pull failed: keep host entry
    writeFileSync(join(tempRoot, 'images', 'arriving.png'), 'BYTES');
    expect(await unmarkHosted('image', 'arriving.png')).toBe(true);
  });
});

describe('takeHostedAssets', () => {
  it.each(['video', 'image'])('does not replace a %s host with a digest-less legacy manifest', async (kind) => {
    await markHosted('owner', [{ kind, filename: 'legacy.mp4' }]);
    const missing = [{ kind, filename: 'legacy.mp4' }];
    expect(await takeHostedAssets(PEER.instanceId, missing, new Set([`${kind}:legacy.mp4`]))).toEqual(missing);
    expect((await resolveMediaLocations([{ kind, ref: 'legacy.mp4' }]))[0].hostPeerId).toBe('owner');
  });

  it('hosts absent collection-owned files and leaves everything else to the copy path', async () => {
    const missing = [
      { kind: 'image', filename: 'coll-only.png', sha256: 'a'.repeat(64) },
      { kind: 'image', filename: 'universe-art.png' }, // not collection-owned → still copied
      { kind: 'image', filename: 'local.png' },        // exists locally with a different hash → still copied
    ];
    const keys = new Set(['image:coll-only.png', 'image:local.png']);
    const remaining = await takeHostedAssets(PEER.instanceId, missing, keys);
    expect(remaining.map((a) => a.filename)).toEqual(['universe-art.png', 'local.png']);
    expect((await resolveMediaLocations([{ kind: 'image', ref: 'coll-only.png' }]))[0].location).toBe('remote');
  });

  it('stats only eligible owned candidates once (no discarded directory scan or double check) and treats symlinks as local', async () => {
    const linkPath = join(tempRoot, 'images', 'take-linked.png');
    symlinkSync('local.png', linkPath, 'file');
    try {
      snapshotSpy.mockClear();
      statSpy.mockClear();
      const sha = 'b'.repeat(64);
      const missing = [
        { kind: 'image', filename: 'take-remote-1.png', sha256: sha },
        { kind: 'image', filename: 'take-remote-2.png', sha256: sha },
        { kind: 'image', filename: 'take-linked.png', sha256: sha },
        { kind: 'video', filename: 'ineligible.mp4', sha256: sha }, // not in eligibleKeys → must not stat videos
      ];
      const keys = new Set(['image:take-remote-1.png', 'image:take-remote-2.png', 'image:take-linked.png']);
      const remaining = await takeHostedAssets(PEER.instanceId, missing, keys);
      expect(remaining.map((a) => a.filename)).toEqual(['take-linked.png', 'ineligible.mp4']);
      expect(snapshotSpy).not.toHaveBeenCalled();
      const mediaStats = statSpy.mock.calls.map(([p]) => p).filter((p) => !p.endsWith('peer-hosted-media.json')).sort();
      expect(mediaStats).toEqual([
        join(tempRoot, 'images', 'take-linked.png'),
        join(tempRoot, 'images', 'take-remote-1.png'),
        join(tempRoot, 'images', 'take-remote-2.png'),
      ].sort());
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set([
        'image:take-remote-1.png',
        'image:take-remote-2.png',
      ]));
    } finally {
      rmSync(linkPath, { force: true });
    }
  });
});

describe('peerServesFile', () => {
  const head = (status, location) => ({ status, ok: status >= 200 && status < 300, headers: { get: (name) => (name === 'x-portos-media-location' ? location ?? null : null) } });

  it('HEADs the kind mount and reads only a peer-local copy as held', async () => {
    peerFetch.mockResolvedValueOnce(head(200));
    expect(await peerServesFile(PEER, 'image-ref', 'init-1.png')).toBe('held');
    expect(peerFetch.mock.calls[0][0]).toBe('https://peer.example.com:5555/data/image-refs/init-1.png');
    expect(peerFetch.mock.calls[0][1].method).toBe('HEAD');
    peerFetch.mockResolvedValueOnce(head(200, 'remote'));
    expect(await peerServesFile(PEER, 'audio', 'memo.webm')).toBe('not-held');
    peerFetch.mockResolvedValueOnce(head(404));
    expect(await peerServesFile(PEER, 'model', 'ship.glb')).toBe('not-held');
    peerFetch.mockResolvedValueOnce(head(500));
    expect(await peerServesFile(PEER, 'model', 'ship.glb')).toBe('unreachable');
    peerFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await peerServesFile(PEER, 'video', 'clip.mp4')).toBe('unreachable');
    expect(peerFetch.mock.calls[4][0]).toBe('https://peer.example.com:5555/data/videos/clip.mp4');
  });

  it('never dials for an unknown kind or a non-basename', async () => {
    expect(await peerServesFile(PEER, 'music', 'song.mp3')).toBe('not-held');
    expect(await peerServesFile(PEER, 'audio', '../secret.wav')).toBe('not-held');
    expect(peerFetch).not.toHaveBeenCalled();
  });
});

describe('static-mount fallback', () => {
  it('streams from a verified alternative when the first host is disabled or returns 404', async () => {
    const other = { ...PEER, instanceId: 'other', host: 'other.example.com' };
    await markHosted(PEER.instanceId, [{ kind: 'video', filename: 'alternate.mp4' }]);
    await markHosted(other.instanceId, [{ kind: 'video', filename: 'alternate.mp4' }]);
    getPeers.mockResolvedValue([{ ...PEER, enabled: false }, other]);
    streamRequest.mockImplementation(async (_url, _options, peer) => upstream(peer.instanceId === 'other' ? 'ALTERNATE' : '', peer.instanceId === 'other' ? 200 : 404));
    expect((await request(app).get('/data/videos/alternate.mp4')).status).toBe(200);
    expect(streamRequest).toHaveBeenCalledTimes(1);
    getPeers.mockResolvedValue([PEER, other]);
    streamRequest.mockClear();
    const res = await request(app).get('/data/videos/alternate.mp4');
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('ALTERNATE');
    expect(streamRequest).toHaveBeenCalledTimes(2);
    expect((await resolveMediaLocations([{ kind: 'video', ref: 'alternate.mp4' }]))[0].hostPeerId).toBe('other');
  });

  it('does not erase newer evidence when an older request returns 404', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'video', filename: 'race.mp4' }]);
    let finish;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    streamRequest.mockImplementation(() => new Promise((resolve) => { finish = resolve; started(); }));
    const response = request(app).get('/data/videos/race.mp4').then((res) => res);
    await startedPromise;
    await markHosted(PEER.instanceId, [{ kind: 'video', filename: 'race.mp4' }]);
    finish(upstream('', 404));
    expect((await response).status).toBe(404);
    expect((await resolveMediaLocations([{ kind: 'video', ref: 'race.mp4' }]))[0]).toMatchObject({ hostPeerId: PEER.instanceId });
  });

  it('streams a peer-hosted image through the unchanged local URL', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'remote.png' }]);
    streamRequest.mockResolvedValue(upstream('REMOTEBYTES'));
    const res = await request(app).get('/data/images/remote.png');
    expect(res.status).toBe(200);
    expect(res.headers['x-portos-media-location']).toBe('remote');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(streamRequest.mock.calls[0][0]).toBe('https://peer.example.com:5555/data/images/remote.png');
  });

  it('prefers the local copy over a recorded host', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'shadowed.png' }]);
    writeFileSync(join(tempRoot, 'images', 'shadowed.png'), 'LOCALWINS');
    const res = await request(app).get('/data/images/shadowed.png');
    expect(res.status).toBe(200);
    expect(res.text).toBe('LOCALWINS');
    expect(streamRequest).not.toHaveBeenCalled();
  });

  it('forwards Range and retains attachment semantics when downloading a hosted video', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'video', filename: 'clip.mp4' }]);
    streamRequest.mockResolvedValue(upstream('PART', 206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/100' }));
    const res = await request(app).get('/data/videos/clip.mp4?download=1').set('Range', 'bytes=0-3');
    expect(res.status).toBe(206);
    expect(res.headers['content-disposition']).toBe('attachment; filename=clip.mp4');
    expect(streamRequest.mock.calls[0][1].headers.Range).toBe('bytes=0-3');
  });

  it('serves a hosted video poster from the peer (stem lookup)', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'video', filename: 'clip2.mp4' }]);
    streamRequest.mockResolvedValue(upstream('JPEG', 200, { 'content-type': 'image/jpeg' }));
    const res = await request(app).get('/data/video-thumbnails/clip2.jpg');
    expect(res.status).toBe(200);
    expect(streamRequest.mock.calls[0][0]).toBe('https://peer.example.com:5555/data/video-thumbnails/clip2.jpg');
  });

  it('streams hosted image thumbnails and resolves custom video posters through history', async () => {
    const other = { ...PEER, id: 'p2', instanceId: 'peer-instance-2' };
    getPeers.mockImplementation(async () => [PEER, other]);
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'remote-image.png' }, { kind: 'video', filename: 'clip.mp4' }]);
    await markHosted(other.instanceId, [{ kind: 'video', filename: 'clip-poster-123.mp4' }]);
    await saveHistory([{ id: 'clip', filename: 'clip.mp4', thumbnail: 'clip-poster-123.jpg' }]);
    streamRequest.mockImplementation(async () => upstream('POSTER'));

    expect((await request(app).get('/data/image-thumbnails/remote-image.webp')).status).toBe(200);
    expect(streamRequest.mock.calls[0][0]).toBe('https://peer.example.com:5555/data/image-thumbnails/remote-image.webp');
    expect((await request(app).get('/data/video-thumbnails/clip-poster-123.jpg')).status).toBe(200);
    expect(streamRequest.mock.calls[1][2].instanceId).toBe(PEER.instanceId);
    expect(streamRequest.mock.calls[1][0]).toBe('https://peer.example.com:5555/data/video-thumbnails/clip-poster-123.jpg');

    // A same-stem video cannot stand in for the poster's recorded owner.
    await saveHistory([{ id: 'other', filename: 'unhosted.mp4', thumbnail: 'clip-poster-123.jpg' }]);
    streamRequest.mockClear();
    expect((await request(app).get('/data/video-thumbnails/clip-poster-123.jpg')).status).toBe(404);
    expect(streamRequest).not.toHaveBeenCalled();
  });

  it('times out stalled posters without losing their host, while a slow original can still stream a range', async () => {
    let posterArrived;
    let imageArrived;
    let videoArrived;
    let bodyTimeoutArmed;
    let videoResponse;
    let errorStream;
    const posterRequest = new Promise(resolve => { posterArrived = resolve; });
    const imageRequest = new Promise(resolve => { imageArrived = resolve; });
    const videoRequest = new Promise(resolve => { videoArrived = resolve; });
    const bodyTimeout = new Promise(resolve => { bodyTimeoutArmed = resolve; });
    const peerApp = express();
    peerApp.get('/data/video-thumbnails/:name', (req, res) => {
      if (req.params.name === 'stall-body.jpg') res.status(200).type('jpeg').flushHeaders(); // no body
      else if (req.params.name === 'error-body.jpg') res.status(403).flushHeaders(); // no body
      else posterArrived(); // no headers
    });
    peerApp.get('/data/image-thumbnails/:name', () => imageArrived()); // no headers
    peerApp.get('/data/videos/:name', (req, res) => {
      videoResponse = { req, res };
      videoArrived();
    });
    const peerServer = await startLoopbackServer(peerApp);
    const localServer = await startLoopbackServer(app);
    const peer = { ...PEER, host: undefined, address: '127.0.0.1', port: peerServer.address().port };
    getPeers.mockResolvedValue([peer]);
    streamRequest.mockImplementation(async (...args) => {
      const upstream = await realPeerStreamRequest(...args);
      if (args[0].endsWith('/error-body.jpg')) errorStream = upstream.stream;
      if (args[0].endsWith('/stall-body.jpg')) {
        // Drive the socket's idle callback with the fake clock; the real stream
        // and HTTP connections still exercise pipeline destruction.
        upstream.stream.setTimeout = (ms, callback) => {
          setTimeout(callback, ms);
          bodyTimeoutArmed();
          return upstream.stream;
        };
      }
      return upstream;
    });
    await markHosted(peer.instanceId, [{ kind: 'video', filename: 'stall.mp4' }, { kind: 'image', filename: 'stall.png' }]);
    await saveHistory([
      { id: 'stall', filename: 'stall.mp4', thumbnail: 'stall-poster.jpg' },
      { id: 'body', filename: 'stall.mp4', thumbnail: 'stall-body.jpg' },
      { id: 'error-body', filename: 'stall.mp4', thumbnail: 'error-body.jpg' },
    ]);

    const localGet = (path, headers = {}) => new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port: localServer.address().port, path, headers }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        res.on('aborted', () => reject(new Error('response aborted')));
        res.on('error', reject);
      }).on('error', reject);
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let posterSettled = false;
      const poster = localGet('/data/video-thumbnails/stall-poster.jpg').finally(() => { posterSettled = true; });
      await posterRequest;
      await vi.advanceTimersByTimeAsync(2999);
      expect(posterSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await poster).status).toBe(502);
      expect((await resolveMediaLocations([{ kind: 'video', ref: 'stall.mp4' }]))[0].location).toBe('remote');

      const image = localGet('/data/image-thumbnails/stall.webp');
      await imageRequest;
      await vi.advanceTimersByTimeAsync(3000);
      expect((await image).status).toBe(502);
      expect((await resolveMediaLocations([{ kind: 'image', ref: 'stall.png' }]))[0].location).toBe('remote');

      let bodySettled = false;
      const body = localGet('/data/video-thumbnails/stall-body.jpg')
        .then(response => response.status, () => 'disconnected')
        .finally(() => { bodySettled = true; });
      await bodyTimeout;
      await vi.advanceTimersByTimeAsync(2999);
      expect(bodySettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect([502, 'disconnected']).toContain(await body);
      expect((await resolveMediaLocations([{ kind: 'video', ref: 'stall.mp4' }]))[0].location).toBe('remote');
      expect(warn).not.toHaveBeenCalled();

      // Error status is forwarded immediately; its unused body must not hold
      // the peer connection open forever if the peer never finishes sending it.
      expect((await localGet('/data/video-thumbnails/error-body.jpg')).status).toBe(502);
      expect(errorStream.destroyed).toBe(true);

      const video = localGet('/data/videos/stall.mp4', { Range: 'bytes=0-3' });
      await videoRequest;
      await vi.advanceTimersByTimeAsync(5000); // longer than the thumbnail deadline
      expect(videoResponse.req.headers.range).toBe('bytes=0-3');
      videoResponse.res.status(206).set({ 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-3/100' }).end('PART');
      const result = await video;
      expect(result).toMatchObject({ status: 206, body: 'PART' });
      expect(result.headers['content-range']).toBe('bytes 0-3/100');
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
      peerServer.closeAllConnections();
      localServer.closeAllConnections();
      await Promise.all([closeLoopbackServer(peerServer), closeLoopbackServer(localServer)]);
    }
  });

  describe.each([
    ['image-ref', 'image-refs', 'init-ref.png', 'image/png'],
    ['audio', 'audio', 'memo.webm', 'audio/webm'],
    ['model', 'models', 'ship.glb', 'model/gltf-binary'],
  ])('a hosted %s file', (kind, dir, filename, type) => {
    it(`streams from the host through /data/${dir}, forwarding Range`, async () => {
      await markHosted(PEER.instanceId, [{ kind, filename }]);
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set([`${kind}:${filename}`]));
      streamRequest.mockResolvedValue(upstream('PART', 206, { 'content-type': type, 'content-range': 'bytes 0-3/100', 'accept-ranges': 'bytes' }));
      const res = await request(app).get(`/data/${dir}/${filename}`).set('Range', 'bytes=0-3');
      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toBe('bytes 0-3/100');
      expect(res.headers['x-portos-media-location']).toBe('remote');
      expect(streamRequest.mock.calls[0][0]).toBe(`https://peer.example.com:5555/data/${dir}/${filename}`);
      expect(streamRequest.mock.calls[0][1].headers.Range).toBe('bytes=0-3');
    });

    it('serves the local copy instead, and is never recorded once one exists', async () => {
      await markHosted(PEER.instanceId, [{ kind, filename: `shadow-${filename}` }]);
      mkdirSync(join(tempRoot, dir), { recursive: true });
      writeFileSync(join(tempRoot, dir, `shadow-${filename}`), 'LOCALWINS');
      const res = await request(app).get(`/data/${dir}/shadow-${filename}`);
      expect(res.status).toBe(200);
      expect(res.headers['x-portos-media-location']).toBeUndefined();
      expect(streamRequest).not.toHaveBeenCalled();
      rmSync(join(tempRoot, 'peer-hosted-media.json'), { force: true });
      expect(await markHosted(PEER.instanceId, [{ kind, filename: `shadow-${filename}` }])).toBe(0);
    });

    it('forgets the entry once the host answers 404', async () => {
      await markHosted(PEER.instanceId, [{ kind, filename: `gone-${filename}` }]);
      streamRequest.mockResolvedValue(upstream('nope', 404));
      expect((await request(app).get(`/data/${dir}/gone-${filename}`)).status).toBe(404);
      expect(await hostedKeysOf(PEER.instanceId)).toEqual(new Set());
    });
  });

  it('404s a file nobody hosts', async () => {
    const res = await request(app).get('/data/images/unknown.png');
    expect(res.status).toBe(404);
    expect(streamRequest).not.toHaveBeenCalled();
  });

  it('answers 502 when the host peer is unreachable', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'offline.png' }]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      streamRequest.mockRejectedValue(new Error('ECONNREFUSED peer.example.com'));
      expect((await request(app).get('/data/images/offline.png')).status).toBe(502);
      expect((await request(app).get('/data/images/offline.png')).status).toBe(502);
      const lines = log.mock.calls.map((c) => c[0]).filter((l) => l.includes('peerHostedMedia'));
      expect(lines).toEqual(['🐢 peerHostedMedia: stream /data/images from peer failed (transport error)']);
      // Cooldown: the second request failed fast without dialing the peer again.
      expect(streamRequest).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('never streams from a disabled peer', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'paused.png' }]);
    getPeers.mockImplementation(async () => [{ ...PEER, enabled: false }]);
    const res = await request(app).get('/data/images/paused.png');
    expect(res.status).toBe(404);
    expect(streamRequest).not.toHaveBeenCalled();
  });

  it('forgets a hosted entry once the peer answers 404, so it stops reading as remote', async () => {
    await markHosted(PEER.instanceId, [{ kind: 'image', filename: 'gone.png' }]);
    streamRequest.mockResolvedValue(upstream('nope', 404));
    expect((await request(app).get('/data/images/gone.png')).status).toBe(404);
    expect((await resolveMediaLocations([{ kind: 'image', ref: 'gone.png' }]))[0].location).toBe('missing');
  });
});
