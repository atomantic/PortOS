import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

vi.mock('../services/sharing/buckets.js', () => ({
  listBuckets: vi.fn(),
  getBucket: vi.fn(),
  createBucket: vi.fn(),
  updateBucket: vi.fn(),
  readBucketJson: vi.fn(),
}));

vi.mock('../services/sharing/watcher.js', () => ({
  attachWatcher: vi.fn(),
  getBucketWatch: vi.fn(),
  retryWatcher: vi.fn(),
  unregisterWatchedBucket: vi.fn(),
}));

vi.mock('../services/sharing/exporter.js', () => ({
  exportByKind: vi.fn(),
}));

vi.mock('../services/sharing/bucketLocations.js', () => ({
  checkBucketLocations: vi.fn(),
  replaceBucketLocations: vi.fn(),
}));

vi.mock('../services/sharing/importer.js', () => ({
  listInbox: vi.fn(),
  promoteInboxItem: vi.fn(),
  dismissInboxItem: vi.fn(),
  processBacklog: vi.fn(),
}));

// The drain reads the real inbox through these; stub the disk-backed pair and
// keep a real emitter so `inbox-updated` can be observed.
vi.mock('../services/sharing/importerInbox.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { listInbox: vi.fn(), promoteInboxItem: vi.fn(), sharingEvents: new EventEmitter() };
});

vi.mock('../services/sharing/subscriptions.js', () => ({
  listSubscriptions: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock('../services/sharing/manifest.js', () => ({
  listManifestFilenames: vi.fn(),
  readManifest: vi.fn(),
  sortManifestFilenamesByMtime: vi.fn(),
}));

import * as buckets from '../services/sharing/buckets.js';
import * as watcher from '../services/sharing/watcher.js';
import * as exporter from '../services/sharing/exporter.js';
import * as importer from '../services/sharing/importer.js';
import * as inboxService from '../services/sharing/importerInbox.js';
import * as subs from '../services/sharing/subscriptions.js';
import * as manifest from '../services/sharing/manifest.js';
import { SHARING_SCHEMA_VERSION } from '../services/sharing/version.js';
import sharingRoutes from './sharing.js';

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sharing', sharingRoutes);
  app.use(errorMiddleware);
  return app;
};

const makeBucket = (over = {}) => ({
  id: 'b1',
  name: 'Bucket One',
  path: '/tmp/bucket-one',
  mode: 'inbox',
  displayNameOverride: null,
  bioOverride: null,
  createdAt: '2026-05-01T00:00:00Z',
  updatedAt: '2026-05-01T00:00:00Z',
  ...over,
});

const failedWatch = {
  status: 'failed', code: 'UNREADABLE_JSON_FILE',
  failedAt: '2026-12-01T00:00:00.000Z', nextRetryAt: '2026-12-01T00:01:00.000Z',
};
const detachedWatch = { status: 'detached', code: null, failedAt: null, nextRetryAt: null };

const makeServiceError = (message, code) => Object.assign(new Error(message), { code });

describe('sharing routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buckets.getBucket.mockReset().mockResolvedValue(makeBucket());
    buckets.readBucketJson.mockResolvedValue(null);
    watcher.getBucketWatch.mockReturnValue(detachedWatch);
  });

  describe('GET /api/sharing/buckets', () => {
    it('returns hydrated buckets plus the local schema version', async () => {
      buckets.listBuckets.mockResolvedValue([makeBucket(), makeBucket({ id: 'b2', name: 'Two' })]);
      watcher.getBucketWatch.mockReturnValueOnce(failedWatch);
      buckets.readBucketJson
        .mockResolvedValueOnce({ id: 'b1', sharingSchemaVersion: SHARING_SCHEMA_VERSION })
        .mockResolvedValueOnce(null);

      const res = await request(buildApp()).get('/api/sharing/buckets');
      expect(res.status).toBe(200);
      expect(res.body.localSchemaVersion).toBe(SHARING_SCHEMA_VERSION);
      expect(res.body.buckets).toHaveLength(2);
      expect(res.body.buckets[0]).toMatchObject({
        id: 'b1',
        watch: failedWatch,
        bucketSchemaVersion: SHARING_SCHEMA_VERSION,
        schemaCompatible: true,
      });
      expect(res.body.buckets[1]).toMatchObject({
        id: 'b2',
        watch: detachedWatch,
        bucketSchemaVersion: null,
        schemaCompatible: true,
      });
    });

    it('marks a bucket with a future remote schema as incompatible', async () => {
      buckets.listBuckets.mockResolvedValue([makeBucket()]);
      buckets.readBucketJson.mockResolvedValue({ id: 'b1', sharingSchemaVersion: SHARING_SCHEMA_VERSION + 99 });

      const res = await request(buildApp()).get('/api/sharing/buckets');
      expect(res.status).toBe(200);
      expect(res.body.buckets[0].schemaCompatible).toBe(false);
    });
  });

  describe('GET /api/sharing/buckets/:id', () => {
    it('returns a single hydrated bucket', async () => {
      buckets.getBucket.mockResolvedValue(makeBucket());
      const res = await request(buildApp()).get('/api/sharing/buckets/b1');
      expect(res.status).toBe(200);
      expect(res.body.bucket).toMatchObject({ id: 'b1', watch: detachedWatch });
      expect(res.body.localSchemaVersion).toBe(SHARING_SCHEMA_VERSION);
      expect(buckets.getBucket).toHaveBeenCalledWith('b1');
    });

    it('maps SHARING_BUCKET_NOT_FOUND to HTTP 404', async () => {
      buckets.getBucket.mockRejectedValue(makeServiceError('Bucket not found: nope', 'SHARING_BUCKET_NOT_FOUND'));
      const res = await request(buildApp()).get('/api/sharing/buckets/nope');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('SHARING_BUCKET_NOT_FOUND');
      expect(res.body.error).toContain('not found');
    });
  });

  describe('POST /api/sharing/buckets', () => {
    it('rejects an empty body with VALIDATION_ERROR', async () => {
      const res = await request(buildApp()).post('/api/sharing/buckets').send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(buckets.createBucket).not.toHaveBeenCalled();
      expect(watcher.attachWatcher).not.toHaveBeenCalled();
    });

    it('rejects unknown fields (strict)', async () => {
      const res = await request(buildApp())
        .post('/api/sharing/buckets')
        .send({ name: 'x', path: '/tmp', bogus: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('creates a bucket, attaches the watcher, processes backlog, and 201s', async () => {
      const created = makeBucket({ id: 'new1', name: 'Fresh' });
      buckets.createBucket.mockResolvedValue(created);
      watcher.attachWatcher.mockResolvedValue();
      importer.processBacklog.mockResolvedValue({ processed: 0 });

      const res = await request(buildApp())
        .post('/api/sharing/buckets')
        .send({ name: 'Fresh', path: '/tmp/fresh', mode: 'auto-merge' });

      expect(res.status).toBe(201);
      expect(res.body.bucket).toMatchObject({ id: 'new1', name: 'Fresh' });
      expect(buckets.createBucket).toHaveBeenCalledWith({
        name: 'Fresh',
        path: '/tmp/fresh',
        mode: 'auto-merge',
      });
      expect(watcher.attachWatcher).toHaveBeenCalledWith('new1');
      expect(importer.processBacklog).toHaveBeenCalledWith('new1');
    });

    it('maps SHARING_BUCKET_PATH_UNUSABLE to HTTP 400', async () => {
      buckets.createBucket.mockRejectedValue(
        makeServiceError('Bucket path is not a directory: /tmp/missing', 'SHARING_BUCKET_PATH_UNUSABLE'),
      );
      const res = await request(buildApp())
        .post('/api/sharing/buckets')
        .send({ name: 'X', path: '/tmp/missing' });
      // Client-correctable: the path is invalid/unwritable.
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('SHARING_BUCKET_PATH_UNUSABLE');
      expect(watcher.attachWatcher).not.toHaveBeenCalled();
    });

    it('maps SHARING_BUCKET_VALIDATION to HTTP 400', async () => {
      buckets.createBucket.mockRejectedValue(
        makeServiceError('A bucket is already registered at: /tmp/dup', 'SHARING_BUCKET_VALIDATION'),
      );
      const res = await request(buildApp())
        .post('/api/sharing/buckets')
        .send({ name: 'X', path: '/tmp/dup' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('SHARING_BUCKET_VALIDATION');
    });
  });

  describe('PUT /api/sharing/buckets/:id', () => {
    it('forwards a partial patch', async () => {
      buckets.updateBucket.mockResolvedValue(makeBucket({ name: 'Renamed' }));
      const res = await request(buildApp())
        .put('/api/sharing/buckets/b1')
        .send({ name: 'Renamed' });
      expect(res.status).toBe(200);
      expect(res.body.bucket.name).toBe('Renamed');
      expect(buckets.updateBucket).toHaveBeenCalledWith('b1', { name: 'Renamed' });
    });

    describe('mode switch drains the inbox', () => {
      const rows = [{ manifestId: 'm-ok' }, { manifestId: 'm-pending' }];
      let queue;
      let updates;

      beforeEach(() => {
        queue = [...rows];
        updates = [];
        inboxService.sharingEvents.removeAllListeners();
        inboxService.sharingEvents.on('inbox-updated', (e) => updates.push(e));
        inboxService.listInbox.mockImplementation(async () => [...queue]);
        inboxService.promoteInboxItem.mockImplementation(async (bucketId, id) => {
          if (id === 'm-pending') throw makeServiceError('still syncing', 'SHARING_RECORDS_PENDING');
          queue = queue.filter((r) => r.manifestId !== id);
          inboxService.sharingEvents.emit('inbox-updated', { bucketId });
          return { promoted: true };
        });
      });

      it('applies importable rows, keeps refused ones, and emits inbox-updated on inbox -> auto-merge', async () => {
        buckets.getBucket.mockResolvedValue(makeBucket({ mode: 'inbox' }));
        buckets.updateBucket.mockResolvedValue(makeBucket({ mode: 'auto-merge' }));
        const res = await request(buildApp()).put('/api/sharing/buckets/b1').send({ mode: 'auto-merge' });
        expect(res.status).toBe(200);
        expect(res.body.bucket.mode).toBe('auto-merge');
        expect(inboxService.promoteInboxItem.mock.calls.map((c) => c[1])).toEqual(['m-ok', 'm-pending']);
        expect(queue.map((r) => r.manifestId)).toEqual(['m-pending']);
        expect(updates).toEqual([{ bucketId: 'b1' }]);
      });

      it('leaves the inbox alone for auto-merge -> inbox', async () => {
        buckets.getBucket.mockResolvedValue(makeBucket({ mode: 'auto-merge' }));
        buckets.updateBucket.mockResolvedValue(makeBucket({ mode: 'inbox' }));
        const res = await request(buildApp()).put('/api/sharing/buckets/b1').send({ mode: 'inbox' });
        expect(res.status).toBe(200);
        expect(inboxService.listInbox).not.toHaveBeenCalled();
        expect(inboxService.promoteInboxItem).not.toHaveBeenCalled();
      });

      it('leaves the inbox alone for a rename-only update', async () => {
        buckets.updateBucket.mockResolvedValue(makeBucket({ name: 'Renamed' }));
        const res = await request(buildApp()).put('/api/sharing/buckets/b1').send({ name: 'Renamed' });
        expect(res.status).toBe(200);
        expect(inboxService.listInbox).not.toHaveBeenCalled();
        expect(inboxService.promoteInboxItem).not.toHaveBeenCalled();
      });
    });

    it('rejects an unknown mode', async () => {
      const res = await request(buildApp())
        .put('/api/sharing/buckets/b1')
        .send({ mode: 'broadcast' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(buckets.updateBucket).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/sharing/buckets/:id', () => {
    it('delegates the unregister operation and returns the removed ID', async () => {
      watcher.unregisterWatchedBucket.mockResolvedValue({ id: 'b1' });
      const res = await request(buildApp()).delete('/api/sharing/buckets/b1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: 'b1' });
      expect(watcher.unregisterWatchedBucket).toHaveBeenCalledExactlyOnceWith('b1');
    });

    it('maps SHARING_BUCKET_NOT_FOUND to HTTP 404', async () => {
      watcher.unregisterWatchedBucket.mockRejectedValue(
        makeServiceError('Bucket not found: gone', 'SHARING_BUCKET_NOT_FOUND'),
      );
      const res = await request(buildApp()).delete('/api/sharing/buckets/gone');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('SHARING_BUCKET_NOT_FOUND');
    });
  });

  describe('POST /api/sharing/buckets/:id/watch/retry', () => {
    it('returns the status of the immediate attempt', async () => {
      watcher.retryWatcher.mockResolvedValue(failedWatch);
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/watch/retry');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ watch: failedWatch });
      expect(watcher.retryWatcher).toHaveBeenCalledExactlyOnceWith('b1');
    });

    it('refuses a missing bucket without echoing request or filesystem paths', async () => {
      watcher.retryWatcher.mockRejectedValue(
        makeServiceError('Bucket not found: /example/bucket', 'SHARING_BUCKET_NOT_FOUND'),
      );
      const res = await request(buildApp()).post('/api/sharing/buckets/gone/watch/retry');
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Share bucket not found');
    });

    it('refuses path overrides in the request', async () => {
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/watch/retry').send({ path: '/example/bucket' });
      expect(res.status).toBe(400);
      expect(watcher.retryWatcher).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/sharing/buckets/:id/export', () => {
    it('rejects when neither ids nor items are present', async () => {
      const res = await request(buildApp())
        .post('/api/sharing/buckets/b1/export')
        .send({ kind: 'series' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(exporter.exportByKind).not.toHaveBeenCalled();
    });

    it('rejects an unknown kind', async () => {
      const res = await request(buildApp())
        .post('/api/sharing/buckets/b1/export')
        .send({ kind: 'comic', ids: ['s1'] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('forwards a valid series export with bucketId merged in', async () => {
      exporter.exportByKind.mockResolvedValue({ manifestId: 'm-1', recordIds: { series: ['s1'] } });
      const res = await request(buildApp())
        .post('/api/sharing/buckets/b1/export')
        .send({ kind: 'series', ids: ['s1', 's2'] });
      expect(res.status).toBe(200);
      expect(res.body.manifestId).toBe('m-1');
      expect(exporter.exportByKind).toHaveBeenCalledWith({
        kind: 'series',
        ids: ['s1', 's2'],
        bucketId: 'b1',
      });
    });

    it('accepts a media export shape (items, no ids)', async () => {
      exporter.exportByKind.mockResolvedValue({ manifestId: 'm-media' });
      const res = await request(buildApp())
        .post('/api/sharing/buckets/b1/export')
        .send({ kind: 'media', items: [{ kind: 'image', ref: 'foo.png' }] });
      expect(res.status).toBe(200);
      expect(res.body.manifestId).toBe('m-media');
      expect(exporter.exportByKind).toHaveBeenCalledWith({
        kind: 'media',
        items: [{ kind: 'image', ref: 'foo.png' }],
        bucketId: 'b1',
      });
    });
  });

  it.each([
    ['get', '', 'listInbox'],
    ['post', '/m-1/promote', 'promoteInboxItem'],
    ['post', '/m-1/dismiss', 'dismissInboxItem'],
  ])('%s inbox%s rejects an unknown bucket before calling %s', async (method, suffix, action) => {
    buckets.getBucket.mockRejectedValueOnce(makeServiceError('Bucket not found', 'SHARING_BUCKET_NOT_FOUND'));
    const res = await request(buildApp())[method](`/api/sharing/buckets/${'a'.repeat(300)}/inbox${suffix}`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('SHARING_BUCKET_NOT_FOUND');
    expect(importer[action]).not.toHaveBeenCalled();
  });

  describe('GET /api/sharing/buckets/:id/inbox', () => {
    it('returns the inbox items', async () => {
      importer.listInbox.mockResolvedValue([{ manifestId: 'm-1' }, { manifestId: 'm-2' }]);
      const res = await request(buildApp()).get('/api/sharing/buckets/b1/inbox');
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
      expect(importer.listInbox).toHaveBeenCalledWith('b1');
    });
  });

  describe('POST /api/sharing/buckets/:id/inbox/:manifestId/promote', () => {
    it.each([
      ['SHARING_REVIEWS_PENDING', 409],
      ['SHARING_OUTLINES_PENDING', 409],
      ['SHARING_LEGACY_CANON_UNIVERSE_PENDING', 409],
      ['SHARING_UNIVERSE_TOMBSTONED', 409],
      ['SHARING_RECORD_IMPORT_FAILED', 409],
      ['SHARING_COLLECTION_MERGE_FAILED', 409],
      ['SHARING_LEGACY_CANON_FAILED', 409],
      ['SHARING_REVIEW_MERGE_FAILED', 409],
      ['SHARING_OUTLINE_MERGE_FAILED', 409],
      ['SHARING_MANIFEST_NOT_FOUND', 404],
    ])('maps %s to HTTP %i and preserves its message', async (code, status) => {
      const message = `Import refusal: ${code}`;
      importer.promoteInboxItem.mockRejectedValue(makeServiceError(message, code));
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/inbox/m-1/promote');
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
      expect(res.body.error).toBe(message);
    });

    it('leaves unknown uncoded errors as HTTP 500', async () => {
      importer.promoteInboxItem.mockRejectedValue(new Error('Unexpected import failure'));
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/inbox/m-1/promote');
      expect(res.status).toBe(500);
    });

    it('maps SHARING_INBOX_NOT_FOUND to HTTP 404', async () => {
      importer.promoteInboxItem.mockRejectedValue(
        makeServiceError('Inbox item not found: m-x', 'SHARING_INBOX_NOT_FOUND'),
      );
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/inbox/m-x/promote');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('SHARING_INBOX_NOT_FOUND');
      expect(importer.promoteInboxItem.mock.calls[0].slice(0, 2)).toEqual(['b1', 'm-x']);
    });

    it('maps SHARING_RECORDS_PENDING to HTTP 409 (transient sync conflict)', async () => {
      importer.promoteInboxItem.mockRejectedValue(
        makeServiceError('Manifest records are still syncing (3 missing)', 'SHARING_RECORDS_PENDING'),
      );
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/inbox/m-1/promote');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SHARING_RECORDS_PENDING');
    });

    it('maps SHARING_ASSETS_PENDING to HTTP 409', async () => {
      importer.promoteInboxItem.mockRejectedValue(
        makeServiceError('Manifest assets are still syncing (2 missing)', 'SHARING_ASSETS_PENDING'),
      );
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/inbox/m-1/promote');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SHARING_ASSETS_PENDING');
    });
  });

  describe('POST /api/sharing/buckets/:id/inbox/:manifestId/dismiss', () => {
    it('dismisses the manifest named in the path', async () => {
      importer.dismissInboxItem.mockResolvedValue({ dismissed: true });
      const res = await request(buildApp()).post('/api/sharing/buckets/b1/inbox/m-1/dismiss');
      expect(res.status).toBe(200);
      expect(importer.dismissInboxItem.mock.calls[0].slice(0, 2)).toEqual(['b1', 'm-1']);
    });
  });

  describe('GET /api/sharing/subscriptions', () => {
  it('rejects a repeated query key with 400 (subscriptions, #16428)', async () => {
    const res = await request(buildApp()).get('/api/sharing/subscriptions?bucketId=a&bucketId=b');
    expect(res.status).toBe(400);
  });

    it('returns all subscriptions when no filter is given', async () => {
      subs.listSubscriptions.mockResolvedValue([{ id: 'sub-1' }]);
      const res = await request(buildApp()).get('/api/sharing/subscriptions');
      expect(res.status).toBe(200);
      expect(res.body.subscriptions).toEqual([{ id: 'sub-1' }]);
      expect(subs.listSubscriptions).toHaveBeenCalledWith({});
    });

  });

  describe('POST /api/sharing/subscriptions', () => {
    it('rejects when recordKind is missing', async () => {
      const res = await request(buildApp())
        .post('/api/sharing/subscriptions')
        .send({ bucketId: 'b1', recordId: 's1' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(subs.subscribe).not.toHaveBeenCalled();
    });

    it('rejects when recordKind is not subscribable (media)', async () => {
      const res = await request(buildApp())
        .post('/api/sharing/subscriptions')
        .send({ bucketId: 'b1', recordKind: 'media', recordId: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('creates a subscription and returns 201', async () => {
      const created = {
        id: 'sub:b1:series:s1',
        bucketId: 'b1',
        recordKind: 'series',
        recordId: 's1',
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
        lastManifestId: 'm-init',
        lastExportedAt: '2026-05-01T00:00:00Z',
      };
      subs.subscribe.mockResolvedValue(created);
      const res = await request(buildApp())
        .post('/api/sharing/subscriptions')
        .send({ bucketId: 'b1', recordKind: 'series', recordId: 's1' });
      expect(res.status).toBe(201);
      expect(res.body.subscription).toEqual(created);
    });

    it('maps SHARING_BUCKET_NOT_FOUND from subscribe → HTTP 404', async () => {
      // subscribe() calls getBucket() which can throw SHARING_BUCKET_NOT_FOUND.
      subs.subscribe.mockRejectedValue(
        makeServiceError('Bucket not found: b-x', 'SHARING_BUCKET_NOT_FOUND'),
      );
      const res = await request(buildApp())
        .post('/api/sharing/subscriptions')
        .send({ bucketId: 'b-x', recordKind: 'series', recordId: 's1' });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('SHARING_BUCKET_NOT_FOUND');
    });

    it('maps SHARING_SUBSCRIPTION_VALIDATION from subscribe → HTTP 400', async () => {
      subs.subscribe.mockRejectedValue(
        makeServiceError('bucketId and recordId are required', 'SHARING_SUBSCRIPTION_VALIDATION'),
      );
      const res = await request(buildApp())
        .post('/api/sharing/subscriptions')
        .send({ bucketId: 'b1', recordKind: 'series', recordId: 's1' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('SHARING_SUBSCRIPTION_VALIDATION');
    });
  });

  describe('DELETE /api/sharing/subscriptions/:id', () => {
    it('forwards the unsubscribe call', async () => {
      // Real service contract: `subs.unsubscribe` resolves with `{ id, removed: true }`.
      subs.unsubscribe.mockResolvedValue({ id: 'sub-1', removed: true });
      const res = await request(buildApp()).delete('/api/sharing/subscriptions/sub-1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: 'sub-1', removed: true });
      expect(subs.unsubscribe).toHaveBeenCalledWith('sub-1');
    });

    it('maps SHARING_SUBSCRIPTION_NOT_FOUND to HTTP 404', async () => {
      subs.unsubscribe.mockRejectedValue(
        makeServiceError('Subscription not found: sub-x', 'SHARING_SUBSCRIPTION_NOT_FOUND'),
      );
      const res = await request(buildApp()).delete('/api/sharing/subscriptions/sub-x');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('SHARING_SUBSCRIPTION_NOT_FOUND');
    });
  });

  describe('GET /api/sharing/buckets/:id/activity', () => {
    it('returns manifests filtered through readManifest with the filename attached', async () => {
      buckets.getBucket.mockResolvedValue(makeBucket());
      manifest.listManifestFilenames.mockResolvedValue(['a.json', 'b.json', 'c.json']);
      manifest.sortManifestFilenamesByMtime.mockImplementation(async (_path, files) => files);
      manifest.readManifest
        .mockResolvedValueOnce({ manifestId: 'a', kind: 'series' })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ manifestId: 'c', kind: 'universe' });

      const res = await request(buildApp()).get('/api/sharing/buckets/b1/activity');
      expect(res.status).toBe(200);
      expect(res.body.manifests).toEqual([
        { filename: 'a.json', manifestId: 'a', kind: 'series' },
        { filename: 'c.json', manifestId: 'c', kind: 'universe' },
      ]);
      expect(manifest.listManifestFilenames).toHaveBeenCalledWith('/tmp/bucket-one', { strict: true });
    });

    it('caps at the first 50 filenames before reading', async () => {
      buckets.getBucket.mockResolvedValue(makeBucket());
      const filenames = Array.from({ length: 75 }, (_, i) => `m-${i}.json`);
      manifest.listManifestFilenames.mockResolvedValue(filenames);
      manifest.sortManifestFilenamesByMtime.mockImplementation(async (_path, files) => files);
      manifest.readManifest.mockImplementation(async (_path, f) => ({ manifestId: f.replace('.json', '') }));

      const res = await request(buildApp()).get('/api/sharing/buckets/b1/activity');
      expect(res.status).toBe(200);
      expect(res.body.manifests).toHaveLength(50);
      expect(manifest.readManifest).toHaveBeenCalledTimes(50);
    });

    it('returns 503 SHARING_BUCKET_UNREADABLE when the manifests folder read fails', async () => {
      buckets.getBucket.mockResolvedValue(makeBucket());
      manifest.listManifestFilenames.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));

      const res = await request(buildApp()).get('/api/sharing/buckets/b1/activity');
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('SHARING_BUCKET_UNREADABLE');
      expect(manifest.readManifest).not.toHaveBeenCalled();
    });

    it('returns an empty list when the manifests folder does not exist', async () => {
      buckets.getBucket.mockResolvedValue(makeBucket());
      manifest.listManifestFilenames.mockResolvedValue([]);
      manifest.sortManifestFilenamesByMtime.mockResolvedValue([]);

      const res = await request(buildApp()).get('/api/sharing/buckets/b1/activity');
      expect(res.status).toBe(200);
      expect(res.body.manifests).toEqual([]);
    });

    it('sorts by recency before capping at 50', async () => {
      buckets.getBucket.mockResolvedValue(makeBucket());
      const filenames = Array.from({ length: 60 }, (_, i) => `sub-series-ser-${i}-inst.json`);
      filenames.push('2026-12-03T00-00-00-000Z-inst-new.json');
      manifest.listManifestFilenames.mockResolvedValue(filenames);
      const received = [];
      manifest.sortManifestFilenamesByMtime.mockImplementation(async (_path, files) => {
        received.push(files.slice());
        return ['2026-12-03T00-00-00-000Z-inst-new.json', ...files.slice(0, 49).filter((f) => f !== '2026-12-03T00-00-00-000Z-inst-new.json')];
      });
      manifest.readManifest.mockImplementation(async (_path, f) => ({ manifestId: f }));

      const res = await request(buildApp()).get('/api/sharing/buckets/b1/activity');
      expect(res.status).toBe(200);
      expect(received[0]).toHaveLength(61);
      expect(received[0]).toContain('2026-12-03T00-00-00-000Z-inst-new.json');
      expect(res.body.manifests[0].filename).toBe('2026-12-03T00-00-00-000Z-inst-new.json');
      expect(res.body.manifests).toHaveLength(50);
    });
  });
});
