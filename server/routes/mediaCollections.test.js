import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Real mediaCollections service (collection store on disk) over a temp data root.
const { hostedWrite } = vi.hoisted(() => ({ hostedWrite: vi.fn() }));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  const proxied = makePathsProxy(actual, { dataRoot: () => lazyTempDataRoot('portos-media-collections-') });
  return new Proxy(proxied, {
    get(target, property, receiver) {
      if (property === 'atomicWrite') return (path, ...args) => {
        if (path.endsWith('peer-hosted-media.json')) hostedWrite();
        return actual.atomicWrite(path, ...args);
      };
      return Reflect.get(target, property, receiver);
    },
  });
});
afterAll(cleanupTempDataRoots);

// Only POST /:id/localize uses the peer-pull module, and it is network-bound. Stubbing it also
// keeps the whole peer-sync import graph out of this suite's load time.
vi.mock('../services/sharing/peerSyncAssets.js', () => ({
  pullMissingAssetsFromPeer: vi.fn(),
}));
vi.mock('../services/instances.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPeers: vi.fn(async () => []),
}));

const createCollectionOverride = vi.hoisted(() => ({ fn: null }));
vi.mock('../services/mediaCollections.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createCollection: (...args) => (createCollectionOverride.fn ?? actual.createCollection)(...args),
  };
});

const analysis = vi.hoisted(() => ({ getCollectionPromptAnalysis: vi.fn(), startCollectionPromptAnalysis: vi.fn(), cancelCollectionPromptAnalysis: vi.fn() }));
vi.mock('../services/mediaCollections/promptAnalysis.js', () => analysis);

const { default: router } = await import('./mediaCollections.js');
const { collectionError } = await import('../services/mediaCollections/collectionStore.js');
const { ERR_DUPLICATE, ERR_VALIDATION } = await import('../services/mediaCollections.js');
const { getPeers } = await import('../services/instances.js');
const { PATHS } = await import('../lib/fileUtils.js');
const { listHostedEntries, markHosted } = await import('../services/peer/peerHostedMedia.js');
const { pullMissingAssetsFromPeer } = await import('../services/sharing/peerSyncAssets.js');
const { saveHistory } = await import('../services/videoGen/history.js');
const { createImageGalleryHandlers } = await import('./imageGalleryRead.js');

const app = express();
app.use(express.json());
app.use('/api/media/collections', router);
app.get('/api/image-gen/gallery', createImageGalleryHandlers(async () => []).list);
app.use(errorMiddleware);

const BASE = '/api/media/collections';
const api = (method, path = '', body) => request(app)[method](`${BASE}${path}`).send(body);
const create = async (name = 'Concept Art') => (await api('post', '', { name })).body;
const keysOf = (collection) => collection.items.map((i) => `${i.kind}:${i.ref}`);

it('copies the hosted filename attached to the collection video ID by history', async () => {
  const { id } = await create('Imported video');
  await api('post', `/${id}/items`, { kind: 'video', ref: 'imported-id' });
  await markHosted('video-peer', [{ kind: 'video', filename: 'imported.webm' }]);
  expect((await api('get', `/${id}`)).body.items[0]).toMatchObject({ location: 'missing' });

  await saveHistory([{ id: 'imported-id', filename: 'imported.webm' }]);
  const peers = [{ instanceId: 'video-peer', enabled: true }];
  vi.mocked(getPeers).mockResolvedValueOnce(peers).mockResolvedValueOnce(peers).mockResolvedValueOnce(peers);
  expect((await api('get', `/${id}`)).body.items[0]).toMatchObject({ location: 'remote', hostPeerId: 'video-peer' });
  const response = await api('post', `/${id}/localize`, { keys: ['video:imported-id'] });
  expect(response.body).toEqual({ requested: 1, started: 1 });
  await vi.waitFor(() => expect(pullMissingAssetsFromPeer).toHaveBeenCalledWith('video-peer',
    [{ kind: 'video', filename: 'imported.webm' }], { includeMismatched: false }));
});

it('prunes arrived files from multiple peers in one write and retains absent files', async () => {
  const { id } = await create('Batch localization');
  for (const ref of ['first.png', 'second.png', 'absent.png']) {
    expect((await api('post', `/${id}/items`, { kind: 'image', ref })).status).toBe(200);
  }
  await markHosted('peer-a', ['first.png', 'absent.png'].map(filename => ({ kind: 'image', filename })));
  await markHosted('peer-b', [{ kind: 'image', filename: 'second.png' }]);
  hostedWrite.mockClear();
  const peers = [{ instanceId: 'peer-a' }, { instanceId: 'peer-b' }];
  vi.mocked(getPeers).mockResolvedValueOnce(peers).mockResolvedValueOnce(peers).mockResolvedValueOnce(peers);
  await mkdir(PATHS.images, { recursive: true });
  const pull = vi.mocked(pullMissingAssetsFromPeer);
  pull.mockImplementation(async (peerId) => {
    const name = peerId === 'peer-a' ? 'first' : 'second';
    await writeFile(join(PATHS.images, `${name}.png`), name);
  });

  const response = await api('post', `/${id}/localize`, {});
  expect(response.status).toBe(202);
  expect(response.body).toEqual({ requested: 3, started: 3 });
  await vi.waitFor(async () => {
    const entries = await listHostedEntries();
    expect(entries).not.toHaveProperty(['image:first.png']);
    expect(entries).not.toHaveProperty(['image:second.png']);
    expect(entries).toHaveProperty(['image:absent.png']);
  });
  expect(hostedWrite).toHaveBeenCalledTimes(1);
  pull.mockReset();
});

describe('mediaCollections routes — create / read / patch / delete', () => {
  it('creates a collection that reads back by id and in the list, then patches and soft-deletes it', async () => {
    const created = await api('post', '', { name: 'Concept Art', description: 'refs' });
    expect(created.status).toBe(201);
    const { id } = created.body;

    const fetched = await api('get', `/${id}`);
    expect(fetched.body).toMatchObject({ id, name: 'Concept Art', description: 'refs', items: [] });
    expect((await api('get')).body.map((c) => c.id)).toContain(id);

    expect((await api('patch', `/${id}`, { name: 'Renamed' })).status).toBe(200);
    expect((await api('get', `/${id}`)).body).toMatchObject({ name: 'Renamed', description: 'refs' });

    expect((await api('delete', `/${id}`)).status).toBe(200);
    expect((await api('get', `/${id}`)).status).toBe(404);
    expect((await api('get')).body.map((c) => c.id)).not.toContain(id);
  });

  it('404s for an unknown collection and rejects an empty patch', async () => {
    expect((await api('get', '/mc-ghost')).status).toBe(404);
    const { id } = await create('Patchable');
    expect((await api('patch', `/${id}`, {})).status).toBe(400);
  });

  // A route in another area has no error table: the service's own status answers.
  it('404s a gallery read filtered by an unknown collection', async () => {
    const response = await request(app).get('/api/image-gen/gallery?collectionId=mc-ghost');
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('NOT_FOUND');
  });

  it('maps service ERR_VALIDATION and ERR_DUPLICATE to 400 and 409 on POST /', async () => {
    expect((await api('post', '', { name: '   ' })).status).toBe(400);

    try {
      createCollectionOverride.fn = async () => {
        throw collectionError('Invalid collection', ERR_VALIDATION);
      };
      const validationRes = await api('post', '', { name: 'Valid Name' });
      expect(validationRes.status).toBe(400);
      expect(validationRes.body.code).toBe(ERR_VALIDATION);

      createCollectionOverride.fn = async () => {
        throw collectionError('Collection already exists', ERR_DUPLICATE);
      };
      const duplicateRes = await api('post', '', { name: 'Valid Name' });
      expect(duplicateRes.status).toBe(409);
      expect(duplicateRes.body.code).toBe(ERR_DUPLICATE);
    } finally {
      createCollectionOverride.fn = null;
    }
  });
});

describe('mediaCollections routes — provenance (#3311)', () => {
  it('persists a valid source through PATCH and rejects an unknown one', async () => {
    const { id } = await create('Provenance');
    expect((await api('patch', `/${id}`, { source: 'auto' })).status).toBe(200);
    expect((await api('get', `/${id}`)).body.source).toBe('auto');

    expect((await api('patch', `/${id}`, { source: 'robot' })).status).toBe(400);
    expect((await api('get', `/${id}`)).body.source).toBe('auto');
  });

  it('strips source from a create body so a client cannot claim provenance', async () => {
    const created = await api('post', '', { name: 'Claimed', source: 'auto' });
    expect(created.status).toBe(201);
    expect((await api('get', `/${created.body.id}`)).body.source).toBe('user');
  });
});

describe('mediaCollections routes — join', () => {
  it('creates a named collection with the union of items and keeps the sources when asked', async () => {
    const first = await create('First source');
    const second = await create('Second source');
    await api('post', `/${first.id}/items`, { kind: 'image', ref: 'shared' });
    await api('post', `/${second.id}/items`, { kind: 'image', ref: 'shared' });
    await api('post', `/${second.id}/items`, { kind: 'video', ref: 'shared' });

    const joined = await api('post', '/join', {
      name: '  Selected media — 2026  ', collectionIds: [first.id, second.id, first.id], keepOriginals: true,
    });
    expect(joined.status).toBe(201);
    expect(joined.body).toMatchObject({ name: 'Selected media — 2026', source: 'user', removedCollectionIds: [] });
    expect([first.id, second.id]).not.toContain(joined.body.id);
    expect(keysOf((await api('get', `/${joined.body.id}`)).body)).toEqual(['image:shared', 'video:shared']);
    expect(keysOf((await api('get', `/${first.id}`)).body)).toEqual(['image:shared']);
    expect(keysOf((await api('get', `/${second.id}`)).body)).toEqual(['image:shared', 'video:shared']);
  });

  it('merges into the same-named collection and retires the other sources', async () => {
    const keeper = await create('Creative Director: Daily Video');
    const dated = await create('Creative Director: Daily Video — 2026-07-16');
    const twin = await create('creative director: daily video');
    await api('post', `/${keeper.id}/items`, { kind: 'video', ref: 'v1' });
    await api('post', `/${dated.id}/items`, { kind: 'video', ref: 'v2' });
    await api('post', `/${twin.id}/items`, { kind: 'video', ref: 'v3' });

    const joined = await api('post', '/join', { name: 'Creative Director: Daily Video', collectionIds: [dated.id, keeper.id, twin.id] });
    expect(joined.status).toBe(201);
    // Both case-insensitive matches qualify; the first selected one in order wins.
    expect(joined.body.id).toBe(keeper.id);
    expect(joined.body.removedCollectionIds).toEqual([dated.id, twin.id]);
    expect(keysOf((await api('get', `/${keeper.id}`)).body)).toEqual(['video:v1', 'video:v2', 'video:v3']);
    expect((await api('get', `/${dated.id}`)).status).toBe(404);
    expect((await api('get', `/${twin.id}`)).status).toBe(404);
    const names = (await api('get')).body.map((c) => c.name);
    expect(names.filter((n) => n.toLowerCase() === 'creative director: daily video')).toHaveLength(1);
  });

  it('re-points a Creative Director project at the merged collection before retiring its old one', async () => {
    const { createProject, getProject } = await import('../services/creativeDirector/local.js');
    const project = await createProject({ name: 'Daily Video — 2026-07-17', aspectRatio: '16:9', quality: 'standard', modelId: 'example-model', targetDurationSeconds: 10 });
    const target = await create('Creative Director: Daily Video');

    const joined = await api('post', '/join', { name: target.name, collectionIds: [project.collectionId, target.id] });
    expect(joined.body.removedCollectionIds).toEqual([project.collectionId]);
    expect((await getProject(project.id)).collectionId).toBe(target.id);
  });

  it('rejects invalid selections without creating a destination', async () => {
    const first = await create('Available source');
    const second = await create('Deleted source');
    await api('delete', `/${second.id}`);

    const name = 'Incomplete join';
    expect((await api('post', '/join', { name, collectionIds: [first.id, first.id] })).status).toBe(400);
    expect((await api('post', '/join', { name, collectionIds: [first.id, second.id] })).status).toBe(404);
    expect((await api('get')).body.map((c) => c.name)).not.toContain(name);
  });
});

describe('mediaCollections routes — items', () => {
  it('adds and removes single items, 409s on a duplicate and 404s on a missing one', async () => {
    const { id } = await create('Items');
    expect((await api('post', `/${id}/items`, { kind: 'image', ref: 'a.png' })).status).toBe(200);
    expect((await api('post', `/${id}/items`, { kind: 'video', ref: 'v1' })).status).toBe(200);
    expect(keysOf((await api('get', `/${id}`)).body)).toEqual(['image:a.png', 'video:v1']);

    expect((await api('post', `/${id}/items`, { kind: 'image', ref: 'a.png' })).status).toBe(409);

    expect((await api('delete', `/${id}/items/${encodeURIComponent('image:a.png')}`)).status).toBe(200);
    expect(keysOf((await api('get', `/${id}`)).body)).toEqual(['video:v1']);
    expect((await api('delete', `/${id}/items/${encodeURIComponent('image:a.png')}`)).status).toBe(404);
  });
});

describe('mediaCollections routes — POST /:id/items/bulk', () => {
  it('400s when both add and remove are empty', async () => {
    const { id } = await create('Bulk empty');
    expect((await api('post', `/${id}/items/bulk`, {})).status).toBe(400);
  });

  it('400s for unknown body fields, an invalid kind or a ref containing ":" and adds nothing', async () => {
    const { id } = await create('Bulk invalid');
    const bodies = [
      { add: [{ kind: 'image', ref: 'a.png' }], bogus: true },
      { add: [{ kind: 'movie', ref: 'x.mp4' }] },
      { add: [{ kind: 'image', ref: 'bad:ref.png' }] },
    ];
    for (const body of bodies) expect((await api('post', `/${id}/items/bulk`, body)).status).toBe(400);
    expect((await api('get', `/${id}`)).body.items).toEqual([]);
  });

  it('returns { collection, added, removed } and persists the combined change', async () => {
    const { id } = await create('Bulk');
    await api('post', `/${id}/items`, { kind: 'image', ref: 'b.png' });

    const r = await api('post', `/${id}/items/bulk`, {
      add: [{ kind: 'image', ref: 'a.png' }, { kind: 'video', ref: 'v1' }],
      remove: ['image:b.png'],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ added: 2, removed: 1 });
    expect(keysOf(r.body.collection)).toEqual(['image:a.png', 'video:v1']);
    expect(keysOf((await api('get', `/${id}`)).body)).toEqual(['image:a.png', 'video:v1']);

    // Re-adding what is already present is an idempotent no-op, not a 409.
    const again = await api('post', `/${id}/items/bulk`, { add: [{ kind: 'image', ref: 'a.png' }] });
    expect(again.body).toMatchObject({ added: 0, removed: 0 });
  });

  it('404s for an unknown collection', async () => {
    const r = await api('post', '/mc-ghost/items/bulk', { add: [{ kind: 'image', ref: 'a.png' }] });
    expect(r.status).toBe(404);
  });
});

describe('mediaCollections routes — GET / pagination', () => {
  // Client pickers call this with no paging params; an envelope would render them empty.
  it('returns the unbounded bare array by default and a bounded envelope when pagination is requested', async () => {
    for (let i = 0; i < 4; i++) await create(`Paged ${i}`);

    const bare = await api('get');
    expect(Array.isArray(bare.body)).toBe(true);
    const total = bare.body.length;
    expect(total).toBeGreaterThanOrEqual(4);

    const page = await api('get', '?limit=2&offset=1');
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ total, limit: 2, offset: 1 });
    expect(page.body.items.map((c) => c.id)).toEqual(bare.body.slice(1, 3).map((c) => c.id));
  });

  it('400s on a repeated pagination key', async () => {
    const res = await api('get', '?limit=1&limit=2');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });
});

describe('mediaCollections routes — GET /?view=summary', () => {
  it('answers under 400 KB without parameters for collections holding thousands of items', async () => {
    const col = await create('Large collection');
    for (const batch of [0, 1, 2, 3, 4, 5]) {
      await api('post', `/${col.id}/items/bulk`, { add: Array.from({ length: 500 }, (_, i) => ({ kind: 'image', ref: `${'large'.repeat(20)}-${batch}-${i}.png` })) });
    }
    const rows = await api('get');
    expect(rows.body.find((c) => c.id === col.id)).toMatchObject({ itemCount: 3000 });
    expect(Buffer.byteLength(rows.text)).toBeLessThan(400_000);
    expect(Buffer.byteLength((await api('get', '?view=full')).text)).toBeGreaterThan(400_000);
    await api('delete', `/${col.id}`);
  });

  it('returns rows without items, with counts and a server-side hasMember', async () => {
    const withMember = await create('Summary has it');
    const without = await create('Summary lacks it');
    await api('post', `/${withMember.id}/items`, { kind: 'image', ref: 'summary-a.png' });
    await api('post', `/${withMember.id}/items`, { kind: 'video', ref: 'summary-vid' });
    await api('post', `/${without.id}/items`, { kind: 'image', ref: 'summary-b.png' });

    const res = await api('get', '?member=image:summary-a.png');
    expect(res.status).toBe(200);
    expect(res.body.every((c) => !('items' in c))).toBe(true);
    const row = res.body.find((c) => c.id === withMember.id);
    expect(row).toMatchObject({ name: 'Summary has it', itemCount: 2, counts: { image: 1, video: 1 }, hasMember: true });
    expect(res.body.find((c) => c.id === without.id)).toMatchObject({ itemCount: 1, hasMember: false });

    const noMember = await api('get', '?view=summary');
    expect(noMember.body.find((c) => c.id === withMember.id)).not.toHaveProperty('hasMember');
    const full = await api('get', '?view=full');
    expect(keysOf(full.body.find((c) => c.id === withMember.id))).toEqual(['image:summary-a.png', 'video:summary-vid']);
    expect((await api('get', '?view=full&member=image:summary-a.png')).status).toBe(400);
  });

  it('stays coherent across item add/remove and delete, and pages the summary rows', async () => {
    const col = await create('Summary coherence');
    const find = async (query) => (await api('get', query)).body.find((c) => c.id === col.id);
    expect(await find('?view=summary')).toMatchObject({ itemCount: 0, counts: { image: 0, video: 0 } });
    await api('post', `/${col.id}/items`, { kind: 'image', ref: 'coh-a.png' });
    expect(await find('?view=summary')).toMatchObject({ itemCount: 1, counts: { image: 1, video: 0 } });
    await api('delete', `/${col.id}/items/image:coh-a.png`);
    expect(await find('?view=summary')).toMatchObject({ itemCount: 0 });

    const all = await api('get', '?view=summary');
    const page = await api('get', '?view=summary&limit=2&offset=1');
    expect(page.body).toMatchObject({ total: all.body.length, limit: 2, offset: 1 });
    expect(page.body.items).toEqual(all.body.slice(1, 3));

    await api('delete', `/${col.id}`);
    expect(await find('?view=summary')).toBeUndefined();
  });

  it('accepts member without a view and rejects a malformed one', async () => {
    expect((await api('get', '?member=image:a.png')).status).toBe(200);
    expect((await api('get', '?view=summary&member=nonsense')).status).toBe(400);
    expect((await api('get', '?view=bogus')).status).toBe(400);
  });
});

it('starts collection analysis only for an existing collection with a validated provider selection', async () => {
  const { body: collection } = await api('post', '', { name: 'Analyze prompts' });
  const path = `/${collection.id}/prompt-analysis`;
  const selection = { providerId: 'local-vision', model: 'vision', effort: 'low' };
  const job = { collectionId: collection.id, status: 'running' };
  analysis.startCollectionPromptAnalysis.mockReturnValue(job);
  analysis.getCollectionPromptAnalysis.mockReturnValue(job);
  analysis.cancelCollectionPromptAnalysis.mockReturnValue({ ...job, cancelRequested: true });
  expect((await api('post', path, { model: 'vision' })).status).toBe(400);
  expect((await api('post', '/missing-collection/prompt-analysis', selection)).status).toBe(404);
  expect(analysis.startCollectionPromptAnalysis).not.toHaveBeenCalled();
  expect((await api('post', path, selection)).status).toBe(202);
  expect(analysis.startCollectionPromptAnalysis).toHaveBeenCalledWith(collection.id, selection);
  expect((await api('get', path)).body).toEqual(job);
  expect((await api('post', `${path}/cancel`, {})).body.cancelRequested).toBe(true);
});
