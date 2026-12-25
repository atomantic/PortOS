import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock peerFetch so no network calls go out.
vi.mock('../../lib/peer/peerHttpClient.js', async (importOriginal) => ({
  readPeerBody: (await importOriginal()).readPeerBody,
  peerFetch: vi.fn(),
  peerSocketOptions: {},
}));

// Mock peerUrl for deterministic base URL generation.
vi.mock('../../lib/peer/peerUrl.js', async () => ({
  peerBaseUrl: vi.fn((peer) => `http://${peer.instanceId}.test:5555`),
}));

// Mock instances.js — peer list is controlled per test.
vi.mock('../instances.js', async () => ({
  getPeers: vi.fn(),
  resolveEffectiveCategories: vi.fn(),
}));

// Mock instanceIdentity.js — deterministic local id for manifest assertions.
vi.mock('../instanceIdentity.js', async () => ({
  UNKNOWN_INSTANCE_ID: 'unknown',
  getInstanceId: vi.fn().mockResolvedValue('local-instance'),
}));

// Mock peerSync.js — we test integrity.js logic, not asset hashing.
vi.mock('./peerSync.js', async () => ({
  assetIntegrityForRecord: vi.fn().mockResolvedValue({ assetHashes: [], metadataMissing: false }),
  getRecordPayloadForPeer: vi.fn(),
  assetShaListForRecord: vi.fn().mockResolvedValue([]),
  PEER_SUBSCRIBABLE_KINDS: ['universe', 'series', 'mediaCollection'],
}));
vi.mock('./peerSyncAssets.js', () => ({ referenceCollectionAssetManifest: vi.fn() }));
vi.mock('../peer/peerHostedMedia.js', async (importOriginal) => ({
  hostedCountsByPeer: (await importOriginal()).hostedCountsByPeer,
  hostedByForCollectionItems: vi.fn().mockResolvedValue({}),
  listHostedEntries: vi.fn().mockResolvedValue({}),
}));

// Mock mediaCollections, universeBuilder, series so tests control the record set.
vi.mock('../mediaCollections.js', async () => ({
  listCollections: vi.fn(),
}));
vi.mock('../universeBuilder.js', async () => ({
  listUniverses: vi.fn(),
}));
vi.mock('../pipeline/series.js', async () => ({
  listSeries: vi.fn(),
}));
vi.mock('../fableLoom/records.js', () => ({ listLooms: vi.fn() }));
vi.mock('../authors/index.js', () => ({ listAuthors: vi.fn() }));
vi.mock('../artists/index.js', () => ({ listArtists: vi.fn() }));
vi.mock('../albums/index.js', () => ({ listAlbums: vi.fn() }));
vi.mock('../tracks/index.js', () => ({ listTracks: vi.fn() }));
vi.mock('../creativeDirector/local.js', () => ({ listProjects: vi.fn() }));
vi.mock('../moodBoard/index.js', () => ({ listBoards: vi.fn() }));
vi.mock('../musicVideo/projects/projects.js', () => ({ listProjects: vi.fn() }));
vi.mock('../writersRoom/sync.js', () => ({
  listWorksForIntegrity: vi.fn(), listFoldersForIntegrity: vi.fn(), listExercisesForIntegrity: vi.fn(),
  buildWorkBodyManifest: vi.fn().mockResolvedValue([]),
}));
vi.mock('../writersRoom/bibleSync.js', () => ({ buildWorkBibleManifest: vi.fn().mockResolvedValue([]) }));
vi.mock('../creativeCommissions/feedbackStore.js', () => ({ listCommissionFeedbackForIntegrity: vi.fn() }));
vi.mock('../creativeCommissions/store.js', () => ({ listCommissionsForIntegrity: vi.fn() }));
vi.mock('../decks.js', () => ({ listDecksForIntegrity: vi.fn() }));
vi.mock('../storyboards/sync.js', () => ({ listStoryboardsForIntegrity: vi.fn() }));

import { peerFetch } from '../../lib/peer/peerHttpClient.js';
import { getPeers } from '../instances.js';
import { hostedByForCollectionItems, listHostedEntries } from '../peer/peerHostedMedia.js';
import { assetIntegrityForRecord, getRecordPayloadForPeer } from './peerSync.js';
import { referenceCollectionAssetManifest } from './peerSyncAssets.js';
import { listCollections } from '../mediaCollections.js';
import { listUniverses } from '../universeBuilder.js';
import { listSeries } from '../pipeline/series.js';
import { listLooms } from '../fableLoom/records.js';
import { listAuthors } from '../authors/index.js';
import { listArtists } from '../artists/index.js';
import { listAlbums } from '../albums/index.js';
import { listTracks } from '../tracks/index.js';
import { listProjects as listCreativeDirectorProjects } from '../creativeDirector/local.js';
import { listBoards } from '../moodBoard/index.js';
import { listProjects as listMusicVideoProjects } from '../musicVideo/projects/projects.js';
import { listWorksForIntegrity, listFoldersForIntegrity, listExercisesForIntegrity, buildWorkBodyManifest } from '../writersRoom/sync.js';
import { buildWorkBibleManifest } from '../writersRoom/bibleSync.js';
import { listCommissionFeedbackForIntegrity } from '../creativeCommissions/feedbackStore.js';
import { listCommissionsForIntegrity } from '../creativeCommissions/store.js';
import { listDecksForIntegrity } from '../decks.js';
import { listStoryboardsForIntegrity } from '../storyboards/sync.js';
import { PEER_SUBSCRIBABLE_KINDS } from './peerSyncShared.js';
import { buildLocalManifest, getPeerIntegrity, INTEGRITY_RECORD_LISTERS } from './integrity.js';
import { INTEGRITY_STATUS } from '../../lib/syncIntegrity.js';

const makeCollection = (overrides = {}) => ({
  id: 'col-1',
  name: 'My Collection',
  updatedAt: '2026-05-23T00:00:00.000Z',
  deleted: false,
  items: [],
  ...overrides,
});

const makePeer = (id = 'peer-x') => ({ instanceId: id, name: `Peer ${id}` });

const kindListers = {
  universe: listUniverses, series: listSeries, mediaCollection: listCollections,
  author: listAuthors, artist: listArtists, album: listAlbums, track: listTracks,
  creativeDirectorProject: listCreativeDirectorProjects, moodBoard: listBoards, fableLoom: listLooms,
  writersRoomWork: listWorksForIntegrity, writersRoomFolder: listFoldersForIntegrity,
  writersRoomExercise: listExercisesForIntegrity, musicVideoProject: listMusicVideoProjects,
  commissionFeedback: listCommissionFeedbackForIntegrity, creativeCommission: listCommissionsForIntegrity,
  deck: listDecksForIntegrity, storyboard: listStoryboardsForIntegrity,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPeers).mockResolvedValue([]);
  vi.mocked(listCollections).mockResolvedValue([]);
  vi.mocked(listUniverses).mockResolvedValue([]);
  vi.mocked(listSeries).mockResolvedValue([]);
  for (const lister of Object.values(kindListers)) vi.mocked(lister).mockResolvedValue([]);
  vi.mocked(assetIntegrityForRecord).mockResolvedValue({ assetHashes: [], metadataMissing: false });
  vi.mocked(buildWorkBodyManifest).mockResolvedValue([]);
  vi.mocked(buildWorkBibleManifest).mockResolvedValue([]);
  vi.mocked(listHostedEntries).mockResolvedValue({});
  vi.mocked(hostedByForCollectionItems).mockResolvedValue({});
});

describe('buildLocalManifest', () => {
  it('covers each subscribable kind with live records and tombstones', async () => {
    expect(Object.keys(kindListers).sort()).toEqual([...PEER_SUBSCRIBABLE_KINDS].sort());
    for (const kind of PEER_SUBSCRIBABLE_KINDS) {
      const live = { id: `${kind}-live`, title: 'Title', updatedAt: '2026-01-01', cards: [{ imageRefs: ['card.png'] }] };
      const tombstone = { id: `${kind}-deleted`, updatedAt: '2026-01-02', deleted: true };
      vi.mocked(kindListers[kind]).mockResolvedValue([live, tombstone]);
      const manifest = await buildLocalManifest(kind);
      expect(manifest).toEqual([
        { id: live.id, name: 'Title', updatedAt: live.updatedAt, deleted: false, assetHashes: [], metadataMissing: false },
        { id: tombstone.id, name: undefined, updatedAt: tombstone.updatedAt, deleted: true, assetHashes: [], metadataMissing: false },
      ]);
      if (kind !== 'writersRoomWork') expect(assetIntegrityForRecord).toHaveBeenCalledWith(kind, live);
      expect(assetIntegrityForRecord).not.toHaveBeenCalledWith(kind, tombstone);
    }
  });

  it('omits live ephemeral records without hashing them but retains their tombstones', async () => {
    const live = makeCollection({ id: 'private', ephemeral: true });
    const tombstone = makeCollection({ id: 'deleted', ephemeral: true, deleted: true });
    vi.mocked(listUniverses).mockResolvedValue([live, tombstone]);
    expect(await buildLocalManifest('universe')).toEqual([expect.objectContaining({ id: 'deleted', deleted: true })]);
    expect(assetIntegrityForRecord).not.toHaveBeenCalled();
  });

  it('includes draft and bible hashes for live works in sorted asset hashes', async () => {
    vi.mocked(listWorksForIntegrity).mockResolvedValue([{ id: 'work', updatedAt: '2026-01-01' }]);
    vi.mocked(buildWorkBodyManifest).mockResolvedValue([{ sha256: 'z' }, { sha256: 'a' }]);
    vi.mocked(buildWorkBibleManifest).mockResolvedValue([{ sha256: 'm' }]);
    expect(await buildLocalManifest('writersRoomWork')).toEqual([expect.objectContaining({ assetHashes: ['a', 'm', 'z'] })]);
    expect(assetIntegrityForRecord).not.toHaveBeenCalled();
  });
  it('returns an empty array when no records exist', async () => {
    vi.mocked(listCollections).mockResolvedValue([]);
    const result = await buildLocalManifest('mediaCollection');
    expect(result).toEqual([]);
  });

  it('returns one row per collection with the correct shape', async () => {
    const col = makeCollection();
    vi.mocked(listCollections).mockResolvedValue([col]);
    vi.mocked(assetIntegrityForRecord).mockResolvedValue({ assetHashes: ['aabb', 'ccdd'], metadataMissing: true });

    const result = await buildLocalManifest('mediaCollection');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'col-1',
      name: 'My Collection',
      updatedAt: '2026-05-23T00:00:00.000Z',
      deleted: false,
      assetHashes: ['aabb', 'ccdd'],
      metadataMissing: true,
    });
    expect(assetIntegrityForRecord).toHaveBeenCalledWith('mediaCollection', col);
  });

  it('marks deleted collections as deleted:true and skips asset hashing for them', async () => {
    const col = makeCollection({ deleted: true });
    vi.mocked(listCollections).mockResolvedValue([col]);

    const result = await buildLocalManifest('mediaCollection');
    expect(result[0].deleted).toBe(true);
    // Tombstones are never hashed — computeRecordIntegrity ignores assets for
    // deleted records, so the file I/O would be wasted.
    expect(result[0].assetHashes).toEqual([]);
    expect(assetIntegrityForRecord).not.toHaveBeenCalled();
  });

  it('passes includeDeleted:true so listCollections returns tombstones', async () => {
    await buildLocalManifest('mediaCollection');
    expect(listCollections).toHaveBeenCalledWith({ includeDeleted: true });
  });

  it('passes includeDeleted:true to listUniverses', async () => {
    await buildLocalManifest('universe');
    expect(listUniverses).toHaveBeenCalledWith({ includeDeleted: true });
  });

  it('passes includeDeleted:true to listSeries', async () => {
    await buildLocalManifest('series');
    expect(listSeries).toHaveBeenCalledWith({ includeDeleted: true });
  });

  it('returns empty array for an unrecognised kind', async () => {
    const result = await buildLocalManifest('unknown-kind');
    expect(result).toEqual([]);
  });

  it('handles multiple collections and calls assetIntegrityForRecord for each', async () => {
    const col1 = makeCollection({ id: 'c1', name: 'C1' });
    const col2 = makeCollection({ id: 'c2', name: 'C2' });
    vi.mocked(listCollections).mockResolvedValue([col1, col2]);
    vi.mocked(assetIntegrityForRecord)
      .mockResolvedValueOnce({ assetHashes: ['hash-a'], metadataMissing: false })
      .mockResolvedValueOnce({ assetHashes: ['hash-b'], metadataMissing: true });

    const result = await buildLocalManifest('mediaCollection');
    expect(result).toHaveLength(2);
    expect(result.find((r) => r.id === 'c1').assetHashes).toEqual(['hash-a']);
    expect(result.find((r) => r.id === 'c2').assetHashes).toEqual(['hash-b']);
    expect(result.find((r) => r.id === 'c2').metadataMissing).toBe(true);
  });

  it('observes each collection localByKind and host entries after its asset hash scan instead of a stale pre-loop snapshot', async () => {
    const col1 = makeCollection({ id: 'c1', items: [{ kind: 'image', ref: 'a.png' }] });
    const col2 = makeCollection({ id: 'c2', items: [{ kind: 'image', ref: 'arrived.png' }] });
    const entriesBefore = { 'image:a.png': { peerId: 'peer-1' }, 'image:arrived.png': { peerId: 'peer-1' } };
    const entriesAfter = { 'image:a.png': { peerId: 'peer-1' } };
    const local1 = new Map([['image', new Set()], ['video', new Set()]]);
    const local2 = new Map([['image', new Set(['arrived.png'])], ['video', new Set()]]);
    const callOrder = [];

    vi.mocked(listCollections).mockResolvedValue([col1, col2]);
    vi.mocked(assetIntegrityForRecord)
      .mockImplementationOnce(async () => {
        callOrder.push('hash:c1');
        return { assetHashes: [], metadataMissing: false, localByKind: local1 };
      })
      .mockImplementationOnce(async () => {
        callOrder.push('hash:c2');
        return { assetHashes: ['hash-arrived'], metadataMissing: false, localByKind: local2 };
      });
    vi.mocked(listHostedEntries)
      .mockImplementationOnce(async () => {
        callOrder.push('entries:c1');
        return entriesBefore;
      })
      .mockImplementationOnce(async () => {
        callOrder.push('entries:c2');
        return entriesAfter;
      });
    vi.mocked(hostedByForCollectionItems)
      .mockImplementationOnce(async (items, opts) => {
        callOrder.push('hosted:c1');
        expect(opts).toEqual({ entries: entriesBefore, localByKind: local1 });
        return { 'image:a.png': ['peer-1'] };
      })
      .mockImplementationOnce(async (items, opts) => {
        callOrder.push('hosted:c2');
        expect(opts).toEqual({ entries: entriesAfter, localByKind: local2 });
        return {};
      });

    const manifest = await buildLocalManifest('mediaCollection');

    expect(callOrder).toEqual(['hash:c1', 'entries:c1', 'hosted:c1', 'hash:c2', 'entries:c2', 'hosted:c2']);
    expect(manifest.find((r) => r.id === 'c1').hostedBy).toEqual({ 'peer-1': 1 });
    expect(manifest.find((r) => r.id === 'c2').assetHashes).toEqual(['hash-arrived']);
    expect(manifest.find((r) => r.id === 'c2').hostedBy).toBeUndefined();
  });
});

describe('buildLocalManifest single-flight', () => {
  it('shares one pass between concurrent callers for a kind and rebuilds afterward', async () => {
    let release;
    vi.mocked(listAuthors).mockImplementation(() => new Promise((resolve) => { release = () => resolve([]); }));
    const first = buildLocalManifest('author');
    const second = buildLocalManifest('author');
    expect(second).toBe(first);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await first;
    expect(listAuthors).toHaveBeenCalledTimes(1);

    vi.mocked(listAuthors).mockResolvedValue([]);
    await buildLocalManifest('author');
    expect(listAuthors).toHaveBeenCalledTimes(2);
  });
});

describe('getPeerIntegrity', () => {
  afterEach(() => vi.useRealTimers());

  it('compares filenames for a single collection, including files neither machine can supply', async () => {
    const record = makeCollection({
      items: [
        { kind: 'image', ref: 'local.png' }, { kind: 'image', ref: 'peer.png' },
        { kind: 'image', ref: 'different.png' }, { kind: 'image', ref: 'same.png' },
        { kind: 'video', ref: 'missing-video' },
      ],
    });
    const image = (filename, hex) => ({ kind: 'image', filename, sha256: hex.repeat(64), sidecarSha256: '0'.repeat(64) });
    vi.mocked(referenceCollectionAssetManifest).mockReturnValue([
      ...record.items.slice(0, 4).map(({ kind, ref }) => ({ kind, filename: ref })),
      { kind: 'video', filename: 'missing-video.mp4' },
    ]);
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(getRecordPayloadForPeer).mockResolvedValue({
      record, assetManifest: [image('local.png', 'a'), image('different.png', 'b'), image('same.png', 'c')],
    });
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        kind: 'mediaCollection', sourceInstanceId: 'peer-x', record,
        assetManifest: [image('peer.png', 'b'), image('different.png', 'a'), image('same.png', 'c'), image('unrelated.png', 'd')],
      }),
    });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection', recordId: record.id })).toEqual({
      available: true,
      records: [{
        id: record.id, name: record.name, status: INTEGRITY_STATUS.ASSETS_MISSING,
        assetDifferences: [
          { kind: 'image', filename: 'local.png', availability: 'local' },
          { kind: 'image', filename: 'peer.png', availability: 'peer' },
          { kind: 'image', filename: 'different.png', availability: 'different' },
          { kind: 'video', filename: 'missing-video.mp4', availability: 'neither', itemKey: 'video:missing-video' },
        ],
      }],
    });
    expect(peerFetch).toHaveBeenCalledWith('http://peer-x.test:5555/api/peer-sync/record?kind=mediaCollection&id=col-1&collectionIntegrity=1', expect.any(Object), makePeer());
    expect(listCollections).not.toHaveBeenCalled();
  });

  it('treats a file one machine streams from the other (host mode) as in parity', async () => {
    const record = makeCollection({ items: [{ kind: 'image', ref: 'here.png' }, { kind: 'image', ref: 'there.png' }] });
    const image = (filename, hex) => ({ kind: 'image', filename, sha256: hex.repeat(64), sidecarSha256: '0'.repeat(64) });
    vi.mocked(referenceCollectionAssetManifest).mockReturnValue(record.items.map(({ kind, ref }) => ({ kind, filename: ref })));
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(getRecordPayloadForPeer).mockResolvedValue({
      record, sourceInstanceId: 'local-instance', assetManifest: [image('here.png', 'a')],
      hostedBy: { 'image:there.png': ['peer-x'] },
    });
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        kind: 'mediaCollection', sourceInstanceId: 'peer-x', record,
        assetManifest: [image('there.png', 'b')], hostedBy: { 'image:here.png': ['local-instance'] },
      }),
    });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection', recordId: record.id })).toEqual({
      available: true,
      records: [{ id: record.id, name: record.name, status: INTEGRITY_STATUS.IN_PARITY, assetDifferences: [] }],
    });
  });

  it('still reports a file hosted by some other machine as a difference', async () => {
    const record = makeCollection({ items: [{ kind: 'image', ref: 'here.png' }] });
    const image = (filename, hex) => ({ kind: 'image', filename, sha256: hex.repeat(64), sidecarSha256: '0'.repeat(64) });
    vi.mocked(referenceCollectionAssetManifest).mockReturnValue([{ kind: 'image', filename: 'here.png' }]);
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(getRecordPayloadForPeer).mockResolvedValue({ record, sourceInstanceId: 'local-instance', assetManifest: [image('here.png', 'a')] });
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ kind: 'mediaCollection', sourceInstanceId: 'peer-x', record, assetManifest: [], hostedBy: { 'image:here.png': ['third-machine'] } }),
    });
    const { records } = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection', recordId: record.id });
    expect(records[0]).toMatchObject({ status: INTEGRITY_STATUS.ASSETS_MISSING, assetDifferences: [{ kind: 'image', filename: 'here.png', availability: 'local' }] });
  });

  it('matches history filenames to collection video refs when peers use different storage names', async () => {
    const record = makeCollection({ items: [{ kind: 'video', ref: 'video-id' }] });
    const video = (filename) => ({ kind: 'video', filename, sha256: 'a'.repeat(64) });
    vi.mocked(referenceCollectionAssetManifest).mockReturnValue([{ kind: 'video', filename: 'video-id.mp4' }]);
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(getRecordPayloadForPeer).mockResolvedValue({
      record, assetManifest: [video('imported.mp4')], videoFilenames: { 'video-id.mp4': 'imported.mp4' },
    });
    const remote = { kind: 'mediaCollection', sourceInstanceId: 'peer-x', record };
    vi.mocked(peerFetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ...remote, assetManifest: [video('video-id.mp4')] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ...remote, assetManifest: [] }) });
    const options = { peerId: 'peer-x', kind: 'mediaCollection', recordId: record.id };
    expect((await getPeerIntegrity(options)).records[0]).toMatchObject({
      status: INTEGRITY_STATUS.IN_PARITY, assetDifferences: [],
    });
    expect((await getPeerIntegrity(options)).records[0]).toMatchObject({
      status: INTEGRITY_STATUS.ASSETS_MISSING,
      assetDifferences: [{ kind: 'video', filename: 'imported.mp4', availability: 'local' }],
    });
  });

  it('uses the category manifest when the peer record endpoint returns 404', async () => {
    const collection = makeCollection();
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(listCollections).mockResolvedValue([collection, makeCollection({ id: 'other' })]);
    vi.mocked(peerFetch)
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ records: [] }) });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection', recordId: collection.id })).toEqual({
      available: true,
      records: [{ id: collection.id, name: collection.name, status: INTEGRITY_STATUS.LOCAL_ONLY }],
    });
  });

  it('treats unsupported older peer inventories as unavailable while accepting current manifests', async () => {
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(listAuthors).mockResolvedValue([{ id: 'author-1', updatedAt: '2026-01-01' }]);
    vi.mocked(peerFetch).mockResolvedValue({ ok: true, status: 200, json: async () => ({ records: [] }) });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'author' })).toEqual({
      available: false, reason: 'peer-too-old', records: [],
    });
    vi.mocked(peerFetch).mockResolvedValue({ ok: true, status: 200, json: async () => ({ manifestVersion: 1, records: [] }) });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'author' })).toEqual({
      available: true, records: [{ id: 'author-1', name: 'author-1', status: INTEGRITY_STATUS.LOCAL_ONLY }],
    });
  });

  it('builds the local manifest while the peer fetch is still in flight', async () => {
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(listUniverses).mockResolvedValue([{ id: 'u1', updatedAt: '2026-01-01' }]);
    let finishFetch;
    vi.mocked(peerFetch).mockImplementation(() => new Promise((resolve) => {
      finishFetch = () => resolve({ ok: true, status: 200, json: async () => ({ records: [] }) });
    }));
    const pending = getPeerIntegrity({ peerId: 'peer-x', kind: 'universe' });
    await vi.waitFor(() => expect(assetIntegrityForRecord).toHaveBeenCalledTimes(1));
    expect(finishFetch).toBeTypeOf('function');
    finishFetch();
    expect(await pending).toEqual({
      available: true, records: [{ id: 'u1', name: 'u1', status: INTEGRITY_STATUS.LOCAL_ONLY }],
    });
  });

  it('ignores a failing local build when the peer is unreachable', async () => {
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(listUniverses).mockRejectedValue(new Error('disk gone'));
    vi.mocked(peerFetch).mockRejectedValue(new Error('offline'));
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'universe' })).toEqual({
      available: false, reason: 'peer-unreachable', records: [],
    });
  });

  it('reports differing work bibles even when the work clock matches', async () => {
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    vi.mocked(listWorksForIntegrity).mockResolvedValue([{ id: 'work', updatedAt: '2026-01-01' }]);
    vi.mocked(buildWorkBibleManifest).mockResolvedValue([{ sha256: 'local-bible' }]);
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ manifestVersion: 1, records: [{ id: 'work', updatedAt: '2026-01-01', assetHashes: ['peer-bible'] }] }),
    });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'writersRoomWork' })).toEqual({
      available: true, records: [{ id: 'work', name: 'work', status: INTEGRITY_STATUS.ASSETS_MISSING }],
    });
  });

  it.each(['stalled', 'oversized'])('rejects a %s manifest body without computing a misleading diff', async (failure) => {
    vi.useFakeTimers();
    vi.mocked(getPeers).mockResolvedValue([makePeer()]);
    const cancel = vi.fn();
    let started;
    const bodyStarted = new Promise(resolve => { started = resolve; });
    const stream = new ReadableStream({
      start(controller) {
        if (failure === 'oversized') controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
      },
      pull() { started(); },
      cancel,
    });
    vi.mocked(peerFetch).mockResolvedValue(new Response(stream));
    const pending = getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    await bodyStarted;
    if (failure === 'stalled') await vi.advanceTimersByTimeAsync(15000);
    expect(await pending).toEqual({ available: false, reason: 'fetch-failed', records: [] });
    expect(cancel).toHaveBeenCalled();
    const [, options] = vi.mocked(peerFetch).mock.calls.at(-1);
    expect(options.maxBytes).toBe(16 * 1024 * 1024);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns available:false with reason peer-not-found when peer is unknown', async () => {
    vi.mocked(getPeers).mockResolvedValue([]);
    const result = await getPeerIntegrity({ peerId: 'no-such-peer', kind: 'mediaCollection' });
    expect(result).toEqual({ available: false, reason: 'peer-not-found', records: [] });
  });

  it('returns available:false with reason peer-too-old on 404 from peer', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(peerFetch).mockResolvedValue({ ok: false, status: 404 });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result).toEqual({ available: false, reason: 'peer-too-old', records: [] });
  });

  it('returns available:false with reason peer-unreachable when peerFetch throws', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(peerFetch).mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result).toEqual({ available: false, reason: 'peer-unreachable', records: [] });
  });

  it('passes a timeout signal to peerFetch', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(peerFetch).mockResolvedValue({ ok: false, status: 503 });

    await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });

    const [, options] = vi.mocked(peerFetch).mock.calls.at(-1);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns available:false with reason fetch-failed on non-404 error status', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(peerFetch).mockResolvedValue({ ok: false, status: 500 });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result).toEqual({ available: false, reason: 'fetch-failed', records: [] });
  });

  it('returns available:true with classified records when peer responds ok', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);

    const ts = '2026-05-23T00:00:00.000Z';
    const localCol = makeCollection({ id: 'col-1', updatedAt: ts });
    vi.mocked(listCollections).mockResolvedValue([localCol]);
    vi.mocked(assetIntegrityForRecord).mockResolvedValue({ assetHashes: [], metadataMissing: false });

    const remoteRecords = [
      { id: 'col-1', name: 'My Collection', updatedAt: ts, deleted: false, assetHashes: [] },
    ];
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ records: remoteRecords }),
    });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result.available).toBe(true);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      id: 'col-1',
      status: INTEGRITY_STATUS.IN_PARITY,
    });
  });

  it('does not throw on a hostile/malformed peer manifest (nulls, scalars, id-less objects)', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    const ts = '2026-05-23T00:00:00.000Z';
    vi.mocked(listCollections).mockResolvedValue([makeCollection({ id: 'col-1', updatedAt: ts })]);
    vi.mocked(assetIntegrityForRecord).mockResolvedValue({ assetHashes: [], metadataMissing: false });
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ records: [
        null,
        'not-an-object',
        42,
        { name: 'no id here' },          // missing id
        { id: 42 },                       // non-string id
        { id: 'col-1', name: 'My Collection', updatedAt: ts, deleted: false, assetHashes: [] }, // the only valid one
      ] }),
    });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result.available).toBe(true);
    // Only the one well-formed remote row is diffed; the junk is filtered out.
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ id: 'col-1', status: INTEGRITY_STATUS.IN_PARITY });
  });

  it('surfaces PEER_ONLY records from peer that are absent locally', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(listCollections).mockResolvedValue([]);

    const remoteRecords = [
      {
        id: 'col-remote',
        name: 'Remote Only',
        updatedAt: '2026-05-23T00:00:00.000Z',
        deleted: false,
        assetHashes: [],
      },
    ];
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ records: remoteRecords }),
    });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result.available).toBe(true);
    expect(result.records[0]).toMatchObject({
      id: 'col-remote',
      status: INTEGRITY_STATUS.PEER_ONLY,
    });
  });

  it('reports a malformed peer body as unavailable instead of an empty inventory', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(listCollections).mockResolvedValue([]);

    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ unexpected: 'shape' }),
    });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result).toEqual({ available: false, reason: 'fetch-failed', records: [] });
  });

  it('returns unavailable when peer json parsing fails', async () => {
    const peer = makePeer('peer-x');
    vi.mocked(getPeers).mockResolvedValue([peer]);
    vi.mocked(listCollections).mockResolvedValue([]);
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw new Error('invalid json'); },
    });

    const result = await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' });
    expect(result).toEqual({ available: false, reason: 'fetch-failed', records: [] });
  });

  it('reports differently formatted tied clocks as unverified at the integrity boundary', async () => {
    vi.mocked(getPeers).mockResolvedValue([makePeer('peer-x')]);
    vi.mocked(listCollections).mockResolvedValue([makeCollection({ updatedAt: '2026-05-23T00:00:00Z' })]);
    vi.mocked(assetIntegrityForRecord).mockResolvedValue({ assetHashes: [], metadataMissing: false });
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ records: [{ id: 'col-1', updatedAt: '2026-05-23T00:00:00.000Z', assetHashes: [] }] }),
    });
    expect(await getPeerIntegrity({ peerId: 'peer-x', kind: 'mediaCollection' })).toMatchObject({
      available: true,
      records: [{ id: 'col-1', status: 'diverged', assessment: 'unknown', reason: 'timestamp-tie' }],
    });
  });
});

describe('INTEGRITY_RECORD_LISTERS', () => {
  it('has a lister for every subscribable kind and no extras', () => {
    expect(Object.keys(INTEGRITY_RECORD_LISTERS).sort()).toEqual([...PEER_SUBSCRIBABLE_KINDS].sort());
  });

  it('does not resolve prototype members as kinds', () => {
    expect(INTEGRITY_RECORD_LISTERS.constructor).toBeUndefined();
  });
});
