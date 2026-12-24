import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { JSON_BODY_LIMIT } from '../lib/uploadLimits.js';
import { requestHasHostControl } from '../services/authGate.js';

vi.mock('../services/authGate.js', () => ({ requestHasHostControl: vi.fn() }));

vi.mock('../services/sharing/peerSync.js', () => ({
  listPeerSubscriptions: vi.fn(),
  subscribePeer: vi.fn(),
  unsubscribePeer: vi.fn(),
  applyIncomingPush: vi.fn(),
  forcePushRecord: vi.fn(),
  getRecordPayloadForPeer: vi.fn(),
  pullRecordFromPeer: vi.fn(),
  buildMediaLibraryManifest: vi.fn(),
  buildCosHistoryManifest: vi.fn(),
  buildCosTasksPayload: vi.fn(),
  buildEidoverseFoundationOffering: vi.fn(),
  ERR_NOT_FOUND: 'PEER_SYNC_SUBSCRIPTION_NOT_FOUND',
  ERR_VALIDATION: 'PEER_SYNC_SUBSCRIPTION_VALIDATION',
  ERR_SCHEMA_VERSION_AHEAD: 'PEER_SYNC_SCHEMA_VERSION_AHEAD',
  PEER_SUBSCRIBABLE_KINDS: Object.freeze(['universe', 'series', 'mediaCollection', 'fableLoom', 'author']),
}));

vi.mock('../services/sharing/integrity.js', () => ({
  buildLocalManifest: vi.fn(),
  getPeerIntegrity: vi.fn(),
  PEER_MANIFEST_VERSION: 1,
  isLegacyManifestKind: (kind) => ['universe', 'series', 'mediaCollection', 'fableLoom'].includes(kind),
}));

vi.mock('../services/sharing/sidecarSync.js', () => ({
  backfillMissingSidecars: vi.fn(),
}));

// The pull gate (#3659) reads the peer registry + settings from disk; mock it
// so these route tests stay hermetic and can drive both the warn-only (default)
// and strict outcomes explicitly.
vi.mock('../services/sharing/peerPullAuthorization.js', () => ({
  authorizePeerPull: vi.fn(),
  resolveCallerInstanceId: vi.fn(),
}));

import * as svc from '../services/sharing/peerSync.js';
import { authorizePeerPull, resolveCallerInstanceId } from '../services/sharing/peerPullAuthorization.js';
import * as integritySvc from '../services/sharing/integrity.js';
import * as sidecarSvc from '../services/sharing/sidecarSync.js';
import peerSyncRoutes from './peerSync.js';
import { PATHS } from '../lib/fileUtils.js';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const buildApp = () => {
  const app = express();
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use('/api/peer-sync', peerSyncRoutes);
  app.use(errorMiddleware);
  return app;
};

const serviceError = (msg, code) => Object.assign(new Error(msg), { code });

describe('peer-sync routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requestHasHostControl).mockReturnValue(true);
    integritySvc.buildLocalManifest.mockResolvedValue([]);
    integritySvc.getPeerIntegrity.mockResolvedValue({ available: false, reason: 'peer-not-found', records: [] });
    // Default: warn-only mode resolves for every caller (nothing is blocked).
    vi.mocked(authorizePeerPull).mockResolvedValue({ allowed: true, reason: null, peer: null, callerId: null });
    vi.mocked(resolveCallerInstanceId).mockResolvedValue('peer-caller');
  });

  describe('POST /api/peer-sync/push', () => {
    it('200s with the service result for a valid universe push', async () => {
      svc.applyIncomingPush.mockResolvedValue({
        missingAssets: [],
        reverseSubscriptionCreated: true,
        ackedDeletesUpTo: 0,
      });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .set('X-PortOS-Peer-Sync-Token', 'synthetic-pair-secret-32-characters-long')
        .send({
          kind: 'universe',
          record: { id: 'u1', name: 'Foo' },
          assetManifest: [],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
      expect(res.body.reverseSubscriptionCreated).toBe(true);
      expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'universe',
        sourceInstanceId: 'peer-a',
      }), { peerToken: 'synthetic-pair-secret-32-characters-long' });
    });

    it('accepts a FableLoom push with scene-media assets', async () => {
      svc.applyIncomingPush.mockResolvedValue({
        missingAssets: [],
        reverseSubscriptionCreated: true,
        ackedDeletesUpTo: 0,
      });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'fableLoom',
          record: { id: 'loom-1', name: 'Example Story', episodes: [] },
          assetManifest: [
            { filename: 'scene.png', kind: 'image', sha256: 'a'.repeat(64) },
            { filename: 'scene.mp4', kind: 'video', sha256: 'b'.repeat(64) },
          ],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
      expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'fableLoom',
        record: expect.objectContaining({ id: 'loom-1' }),
      }), { peerToken: undefined });
    });

    it('accepts a universe push that bundles a linkedCollection (Stage 5 media-collections sync)', async () => {
      // Regression: peerSyncPushSchema's strict() branches must include
      // `linkedCollection` — without it, every production push from a
      // universe/series with images 400s because peerSync.js's
      // buildPushPayload spreads `linkedCollection` into the payload.
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1', name: 'Foo' },
          assetManifest: [],
          sourceInstanceId: 'peer-a',
          linkedCollection: { id: 'col-1', name: 'Universe: Foo', items: [] },
        });
      expect(res.status).toBe(200);
      expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({
        linkedCollection: expect.objectContaining({ id: 'col-1' }),
      }), { peerToken: undefined });
    });

    it('accepts a series push with bundled issues', async () => {
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'series',
          record: { id: 's1' },
          issues: [{ id: 'i1' }, { id: 'i2' }],
          assetManifest: [{ filename: 'a.png', kind: 'image', sha256: 'a'.repeat(64) }],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
      expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({
        issues: expect.any(Array),
      }), { peerToken: undefined });
    });

    it('accepts a series push that bundles a manuscriptReview (Finish-the-draft comment set)', async () => {
      // Regression: seriesPushSchema is `.strict()`, so without the
      // manuscriptReview field the production review-bearing series push 400s
      // at the Zod boundary before applyIncomingPush ever runs.
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'series',
          record: { id: 's1' },
          issues: [],
          manuscriptReview: {
            schemaVersion: 1,
            comments: [{ id: 'mrc-1', problem: 'pacing', status: 'open', updatedAt: '2026-06-02T00:00:00Z' }],
          },
          assetManifest: [],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
      expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({
        manuscriptReview: expect.objectContaining({ comments: expect.any(Array) }),
      }), { peerToken: undefined });
    });

    it('accepts a writersRoomWork push that bundles draft and bible manifests', async () => {
      // Regression: writersRoomWorkPushSchema is `.strict()`, so without the
      // draftBodyManifest field (and without the kind in the discriminated
      // union) the production body-bearing work push 400s at the Zod boundary
      // before applyIncomingPush ever runs — the feature can't work over the API.
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'writersRoomWork',
          record: { id: 'wr-work-1' },
          assetManifest: [],
          draftBodyManifest: [
            { kind: 'writers-room-draft', workId: 'wr-work-1', draftId: 'wr-draft-1', sha256: 'a'.repeat(64) },
          ],
          bibleManifest: [{ workId: 'wr-work-1', kind: 'character', sha256: 'b'.repeat(64), updatedAt: '2026-09-01T00:00:00Z' }],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
      expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'writersRoomWork',
        draftBodyManifest: expect.any(Array),
        bibleManifest: expect.any(Array),
      }), { peerToken: undefined });
    });

    it('400s when a universe push carries manuscriptReview (series-only field, no side-channel)', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: [],
          manuscriptReview: { schemaVersion: 1, comments: [] },
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
      expect(svc.applyIncomingPush).not.toHaveBeenCalled();
    });

    it('400s on an invalid kind (Zod boundary catches before service)', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'mystery',
          record: { id: 'x' },
          assetManifest: [],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
      expect(svc.applyIncomingPush).not.toHaveBeenCalled();
    });

    it('accepts an image manifest entry carrying sidecarSha256', async () => {
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: [{ filename: 'a.png', kind: 'image', sha256: 'a'.repeat(64), sidecarSha256: 'b'.repeat(64) }],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
    });

    it('accepts a video/image-ref manifest entry without a sidecar hash', async () => {
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'mediaCollection',
          record: { id: 'c1' },
          assetManifest: [
            { filename: 'v.mp4', kind: 'video', sha256: 'c'.repeat(64) },
            { filename: 'r.png', kind: 'image-ref', sha256: 'd'.repeat(64) },
          ],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
    });

    it('accepts linkedCollection on a universe push (parent-bundled collection)', async () => {
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: [],
          linkedCollection: { id: 'col-bundled' },
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
    });

    it('accepts a linkedTrack bundle on a music-video push (#1858)', async () => {
      // Regression: musicVideoProjectPushSchema's strict() branch must include
      // `linkedTrack` — without it every track-linked project push would 400 at
      // the receiver before its merge, stranding the master audio.
      svc.applyIncomingPush.mockResolvedValue({ missingAssets: [], reverseSubscriptionCreated: false, ackedDeletesUpTo: 0 });
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'musicVideoProject',
          record: { id: 'mv-1', trackId: 'track-1' },
          assetManifest: [],
          linkedTrack: { id: 'track-1', audioFilename: 'song.mp3' },
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(200);
    });

    it('400s when a track push carries linkedTrack (no smuggled extra track)', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'track',
          record: { id: 'track-1' },
          assetManifest: [],
          linkedTrack: { id: 'track-smuggled' },
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
      expect(svc.applyIncomingPush).not.toHaveBeenCalled();
    });

    it('400s when a mediaCollection push carries linkedCollection (no smuggled extra collection)', async () => {
      // A mediaCollection push IS the collection — accepting linkedCollection
      // would be a side-channel to overwrite an unrelated collection.
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'mediaCollection',
          record: { id: 'c1' },
          assetManifest: [],
          linkedCollection: { id: 'col-smuggled' },
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
      expect(svc.applyIncomingPush).not.toHaveBeenCalled();
    });

    it('400s when a non-image manifest entry carries sidecarSha256 (discriminated union)', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'mediaCollection',
          record: { id: 'c1' },
          assetManifest: [{ filename: 'v.mp4', kind: 'video', sha256: 'c'.repeat(64), sidecarSha256: 'e'.repeat(64) }],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
      expect(svc.applyIncomingPush).not.toHaveBeenCalled();
    });

    it('400s when the record is missing an id', async () => {
      // Stage 1's schema-parity rule: validation must catch the malformed
      // record at the route boundary, not let the service throw.
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { name: 'No ID' },
          assetManifest: [],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
    });

    it('400s when sourceInstanceId is empty (the service-layer guard ALSO catches this, but the schema should reject first)', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: [],
          sourceInstanceId: '',
        });
      expect(res.status).toBe(400);
    });

    it('maps the service-layer ERR_SCHEMA_VERSION_AHEAD to a 409 with the diff in body.context.details', async () => {
      // Sender is on a newer storage layout. The route must return 409 (NOT
      // 400 or 500) and the JSON body must surface the diff so the sender's
      // pushRecordToPeer can persist the gap on the subscription.
      const details = {
        ahead: [{ category: 'universes', senderV: 6, receiverV: 5 }],
        behind: [],
        senderPortosVersion: '99.0.0',
        receiverSchemaVersions: { universes: 5 },
      };
      const err = Object.assign(new Error('schema ahead'), {
        code: 'PEER_SYNC_SCHEMA_VERSION_AHEAD',
        details,
      });
      svc.applyIncomingPush.mockRejectedValue(err);
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: [],
          sourceInstanceId: 'peer-a',
          portosMeta: { portosVersion: '99.0.0', schemaVersions: { universes: 6 } },
        });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('PEER_SYNC_SCHEMA_VERSION_AHEAD');
      expect(res.body.context.details).toEqual(details);
    });

    it('maps the service-layer ERR_VALIDATION to a 400 (service-side guards beyond Zod)', async () => {
      // sourceInstanceId="unknown" is shape-valid but gets rejected by the
      // service for the cursor-poisoning reason — the route must surface that
      // as a 400, not a 500.
      svc.applyIncomingPush.mockRejectedValue(
        serviceError('sourceInstanceId required (and not "unknown")', 'PEER_SYNC_SUBSCRIPTION_VALIDATION'),
      );
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: [],
          sourceInstanceId: 'unknown',
        });
      expect(res.status).toBe(400);
    });

    it('rejects a universe push that smuggles an issues[] field (discriminated union)', async () => {
      // Regression: peerSyncPushSchema is a discriminated union on `kind`.
      // Only the series branch accepts `issues`; the universe branch is
      // .strict() so any `issues` field — even a single entry — fails Zod
      // parsing. Without this guard, a malicious peer could send
      // kind='universe' with a large issues array and force the receiver to
      // iterate it via computeAckedDeletesFromPayload before realizing the
      // kind mismatch. Body-parser limits catch the genuinely huge case;
      // the schema catches the moderately-sized-but-still-malicious case.
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          issues: [{ id: 'i1' }],
          assetManifest: [],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
      expect(svc.applyIncomingPush).not.toHaveBeenCalled();
    });

    it('caps the series-push issues[] at 1000 entries (defense in depth alongside body limit)', async () => {
      // Series can carry issues, but 1001+ is rejected by the schema. Body
      // parser limits would also catch genuinely huge payloads; this cap
      // catches the moderately-sized-but-still-too-big case (e.g. ~50k that
      // fits under the 55mb body cap but is still 50× larger than any
      // realistic series).
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'series',
          record: { id: 's1' },
          issues: Array.from({ length: 1001 }, (_, i) => ({ id: `i${i}` })),
          assetManifest: [],
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
    });

    it('caps assetManifest at 2000 entries (memory-amplification guard)', async () => {
      // An adversarial peer could ship a manifest of 1M filenames and force
      // the receiver to stat each one. The schema caps at 2k entries (well
      // above any realistic universe size).
      const huge = Array.from({ length: 2001 }, (_, i) => ({
        filename: `f${i}.png`, kind: 'image',
      }));
      const res = await request(buildApp())
        .post('/api/peer-sync/push')
        .send({
          kind: 'universe',
          record: { id: 'u1' },
          assetManifest: huge,
          sourceInstanceId: 'peer-a',
        });
      expect(res.status).toBe(400);
    });

    it.each([[2001, 200], [5000, 200], [5001, 400]])(
      'validates a media collection push with %i assets (HTTP %i)',
      async (count, status) => {
        const assetManifest = Array.from({ length: count }, (_, i) => ({
          filename: `collection-${i}.png`, kind: 'image', sha256: 'a'.repeat(64),
        }));
        const record = { id: 'collection-1', items: assetManifest.map(({ filename }) => ({ kind: 'image', ref: filename })) };
        svc.applyIncomingPush.mockResolvedValue({ missingAssets: [] });

        const res = await request(buildApp())
          .post('/api/peer-sync/push')
          .send({ kind: 'mediaCollection', record, assetManifest, sourceInstanceId: 'peer-a' });

        expect(res.status).toBe(status);
        if (status === 200) {
          expect(svc.applyIncomingPush).toHaveBeenCalledWith(expect.objectContaining({ record, assetManifest }), expect.anything());
        } else {
          expect(svc.applyIncomingPush).not.toHaveBeenCalled();
          expect(res.body.context.details).toEqual([expect.objectContaining({ path: 'assetManifest' })]);
        }
      },
    );
  });

  describe('GET /api/peer-sync/subscriptions', () => {
    it('returns subscriptions and honors query filters', async () => {
      svc.listPeerSubscriptions.mockResolvedValue([
        { id: 'peer-universe-u1-peer-a', peerId: 'peer-a', recordKind: 'universe', recordId: 'u1' },
      ]);
      const res = await request(buildApp())
        .get('/api/peer-sync/subscriptions?peerId=peer-a');
      expect(res.status).toBe(200);
      expect(res.body.subscriptions).toHaveLength(1);
      expect(svc.listPeerSubscriptions).toHaveBeenCalledWith({ peerId: 'peer-a' });
    });

    it('ignores non-string query values (no filter applied)', async () => {
      svc.listPeerSubscriptions.mockResolvedValue([]);
      // Repeated `peerId=` keys produce an array under default Express qs
      // parsing — the route guards on `typeof === 'string'` so neither value
      // leaks into the filter.
      const res = await request(buildApp())
        .get('/api/peer-sync/subscriptions?peerId=array&peerId=value');
      expect(res.status).toBe(200);
      expect(svc.listPeerSubscriptions).toHaveBeenCalledWith({});
    });

    it('refuses unauthenticated remote callers while allowing a local operator', async () => {
      vi.mocked(requestHasHostControl).mockReturnValue(false);
      const denied = await request(buildApp()).get('/api/peer-sync/subscriptions');
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('HOST_CONTROL_FORBIDDEN');
      expect(svc.listPeerSubscriptions).not.toHaveBeenCalled();

      vi.mocked(requestHasHostControl).mockReturnValue(true);
      svc.listPeerSubscriptions.mockResolvedValue([]);
      const operator = await request(buildApp()).get('/api/peer-sync/subscriptions');
      expect(operator.status).toBe(200);
      expect(svc.listPeerSubscriptions).toHaveBeenCalledWith({});
    });

    it('scopes verified peer callers to their own subscriptions', async () => {
      const peerApp = express();
      peerApp.use((req, _res, next) => {
        req.portosAuthContext = { method: 'peer' };
        next();
      });
      peerApp.use(express.json({ limit: JSON_BODY_LIMIT }));
      peerApp.use('/api/peer-sync', peerSyncRoutes);
      peerApp.use(errorMiddleware);
      svc.listPeerSubscriptions.mockResolvedValue([]);
      const res = await request(peerApp).get('/api/peer-sync/subscriptions?peerId=other-peer');
      expect(res.status).toBe(200);
      expect(svc.listPeerSubscriptions).toHaveBeenCalledWith({ peerId: 'peer-caller' });
      expect(requestHasHostControl).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/peer-sync/subscriptions', () => {
    it('201s with the new subscription (matches share-bucket subscribe convention)', async () => {
      svc.subscribePeer.mockResolvedValue({
        id: 'peer-universe-u1-peer-a',
        peerId: 'peer-a',
        recordKind: 'universe',
        recordId: 'u1',
      });
      const res = await request(buildApp())
        .post('/api/peer-sync/subscriptions')
        .send({ peerId: 'peer-a', recordKind: 'universe', recordId: 'u1' });
      expect(res.status).toBe(201);
      expect(res.body.subscription.peerId).toBe('peer-a');
    });

    it('accepts a per-record FableLoom subscription', async () => {
      svc.subscribePeer.mockResolvedValue({
        id: 'peer-fableLoom-loom-1-peer-a',
        peerId: 'peer-a',
        recordKind: 'fableLoom',
        recordId: 'loom-1',
      });
      const res = await request(buildApp())
        .post('/api/peer-sync/subscriptions')
        .send({ peerId: 'peer-a', recordKind: 'fableLoom', recordId: 'loom-1' });
      expect(res.status).toBe(201);
      expect(svc.subscribePeer).toHaveBeenCalledWith(expect.objectContaining({
        recordKind: 'fableLoom', recordId: 'loom-1',
      }));
    });

    it('400s when recordKind is "issue" (only universe + series subscribable)', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/subscriptions')
        .send({ peerId: 'peer-a', recordKind: 'issue', recordId: 'i1' });
      expect(res.status).toBe(400);
      expect(svc.subscribePeer).not.toHaveBeenCalled();
    });

    it('maps service ERR_VALIDATION to 400', async () => {
      svc.subscribePeer.mockRejectedValue(
        serviceError('boom', 'PEER_SYNC_SUBSCRIPTION_VALIDATION'),
      );
      const res = await request(buildApp())
        .post('/api/peer-sync/subscriptions')
        .send({ peerId: 'peer-a', recordKind: 'universe', recordId: 'u1' });
      expect(res.status).toBe(400);
    });
  });

  describe('DELETE /api/peer-sync/subscriptions/:id', () => {
    it('200s when removed', async () => {
      svc.unsubscribePeer.mockResolvedValue({ id: 'peer-universe-u1-peer-a', removed: true });
      const res = await request(buildApp())
        .delete('/api/peer-sync/subscriptions/peer-universe-u1-peer-a');
      expect(res.status).toBe(200);
      expect(svc.unsubscribePeer.mock.calls[0][0]).toBe('peer-universe-u1-peer-a');
    });

    it('404 when the id is unknown', async () => {
      svc.unsubscribePeer.mockRejectedValue(
        serviceError('Peer subscription not found: x', 'PEER_SYNC_SUBSCRIPTION_NOT_FOUND'),
      );
      const res = await request(buildApp())
        .delete('/api/peer-sync/subscriptions/x');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/peer-sync/manifest', () => {
  it('rejects a repeated query key with 400 (manifest, #16428)', async () => {
    const res = await request(buildApp()).get('/api/peer-sync/manifest?kind=universe&kind=series');
    expect(res.status).toBe(400);
  });

    it('200 with records for a valid kind', async () => {
      const records = [
        { id: 'col-1', name: 'My Collection', updatedAt: '2026-05-23T00:00:00.000Z', deleted: false, assetHashes: [] },
      ];
      integritySvc.buildLocalManifest.mockResolvedValue(records);

      const res = await request(buildApp())
        .get('/api/peer-sync/manifest?kind=mediaCollection');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ manifestVersion: 1, records });
      expect(integritySvc.buildLocalManifest).toHaveBeenCalledWith('mediaCollection');
    });

    it('400 when kind is missing', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/manifest');
      expect(res.status).toBe(400);
      expect(integritySvc.buildLocalManifest).not.toHaveBeenCalled();
    });

    it('400 when kind is invalid', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/manifest?kind=unknown');
      expect(res.status).toBe(400);
      expect(integritySvc.buildLocalManifest).not.toHaveBeenCalled();
    });

    it('accepts all valid subscribable kinds', async () => {
      for (const kind of ['universe', 'series', 'mediaCollection']) {
        integritySvc.buildLocalManifest.mockResolvedValue([]);
        const res = await request(buildApp())
          .get(`/api/peer-sync/manifest?kind=${kind}`);
        expect(res.status).toBe(200);
      }
    });

    it('trims surrounding whitespace from kind before validation + the service call', async () => {
      integritySvc.buildLocalManifest.mockResolvedValue([]);
      const res = await request(buildApp())
        .get('/api/peer-sync/manifest?kind=%20universe%20');
      expect(res.status).toBe(200);
      expect(integritySvc.buildLocalManifest).toHaveBeenCalledWith('universe');
    });
  });

  describe('GET /api/peer-sync/library-manifest', () => {
    it('200 with the standalone media-library manifest (#1566)', async () => {
      const manifest = {
        schemaVersion: 1,
        manifestHash: 'a'.repeat(64),
        assets: [{ filename: 'x.png', kind: 'image', sha256: 'b'.repeat(64) }],
      };
      svc.buildMediaLibraryManifest.mockResolvedValue(manifest);

      const res = await request(buildApp()).get('/api/peer-sync/library-manifest');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(manifest);
      expect(svc.buildMediaLibraryManifest).toHaveBeenCalledWith({ models: false, tombstones: false });
      const capable = await request(buildApp()).get('/api/peer-sync/library-manifest?models=1')
        .set('X-PortOS-Library-Tombstones', '1');
      expect(capable.status).toBe(200);
      // Image tombstones only for a receiver that says it applies them.
      expect(svc.buildMediaLibraryManifest).toHaveBeenLastCalledWith({ models: true, tombstones: true });
    });
  });

  describe('GET /api/peer-sync/cos-history-manifest (#1650)', () => {
    it('200 with the completed-agent history manifest', async () => {
      const manifest = {
        schemaVersion: 1,
        manifestHash: 'c'.repeat(64),
        entries: [{ date: '2026-06-20', agentId: 'agent-abc', file: 'metadata.json', sha256: 'd'.repeat(64) }],
      };
      svc.buildCosHistoryManifest.mockResolvedValue(manifest);
      const res = await request(buildApp()).get('/api/peer-sync/cos-history-manifest');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(manifest);
      expect(svc.buildCosHistoryManifest).toHaveBeenCalled();
      expect(authorizePeerPull).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ route: 'cos-history-manifest', alwaysEnforce: true }),
      );
      expect(vi.mocked(authorizePeerPull).mock.calls[0][1].recordKind).toBeUndefined();
    });
  });

  describe('GET /api/peer-sync/cos-tasks (#1712)', () => {
    it('200 with the live task-list + claim-metadata payload', async () => {
      const payload = {
        schemaVersion: 1,
        listHash: 'e'.repeat(64),
        tasks: [{ id: 'task-a', taskType: 'user', status: 'pending', priority: 'MEDIUM', description: 'd', metadata: {} }],
      };
      svc.buildCosTasksPayload.mockResolvedValue(payload);
      const res = await request(buildApp()).get('/api/peer-sync/cos-tasks');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(payload);
      expect(svc.buildCosTasksPayload).toHaveBeenCalled();
      expect(authorizePeerPull).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ route: 'cos-tasks', alwaysEnforce: true }),
      );
      expect(vi.mocked(authorizePeerPull).mock.calls[0][1].recordKind).toBeUndefined();
    });
  });

  describe('GET /api/peer-sync/eidoverse-foundations (#7455)', () => {
    const offering = {
      schemaVersion: 1,
      listHash: 'a'.repeat(64),
      candidates: [{ candidateVersion: 1, foundationId: 'tide-beacon', fingerprint: 'b'.repeat(64) }],
    };

    it('200 with the promoted-foundation offering', async () => {
      svc.buildEidoverseFoundationOffering.mockResolvedValue(offering);
      const res = await request(buildApp()).get('/api/peer-sync/eidoverse-foundations');
      expect(res.status).toBe(200);
      expect(res.body).toEqual(offering);
    });

    it('does NOT ride the warn-first authorization ramp — a new endpoint has no upgrade history to protect', async () => {
      svc.buildEidoverseFoundationOffering.mockResolvedValue(offering);
      await request(buildApp()).get('/api/peer-sync/eidoverse-foundations');
      // Without `alwaysEnforce`, an unregistered caller on the tailnet would be
      // SERVED this install's promoted bodies until the user found and flipped
      // `federation.strictPullAuthorization` — which defaults off.
      expect(authorizePeerPull).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ route: 'eidoverse-foundations', alwaysEnforce: true }),
      );
      expect(vi.mocked(authorizePeerPull).mock.calls[0][1].recordKind).toBeUndefined();
    });
  });

  describe('GET /api/peer-sync/cos-agent-archive (#1650)', () => {
  it('rejects a repeated query key with 400 (cos-agent-archive, #16428)', async () => {
    const res = await request(buildApp()).get('/api/peer-sync/cos-agent-archive?date=a&date=b');
    expect(res.status).toBe(400);
  });

    let tmp;
    let originalCos;
    beforeEach(async () => {
      originalCos = PATHS.cos;
      tmp = join(tmpdir(), `portos-cos-route-${process.pid}-${Math.random().toString(36).slice(2)}`);
      PATHS.cos = tmp;
      await mkdir(join(tmp, 'agents', '2026-06-20', 'agent-abc'), { recursive: true });
      await writeFile(join(tmp, 'agents', '2026-06-20', 'agent-abc', 'metadata.json'), '{"id":"agent-abc"}');
    });
    afterEach(async () => {
      PATHS.cos = originalCos;
      await rm(tmp, { recursive: true, force: true });
    });

    it.each([{ taskAnalysisType: 'private-security-assessment' }, { machineLocal: true }, { machineLocal: 'true' }])('refuses a machine-local archive even when the peer knows its path (%j)', async (metadata) => {
      await writeFile(join(tmp, 'agents', '2026-06-20', 'agent-abc', 'metadata.json'),
        JSON.stringify({ metadata }));
      await writeFile(join(tmp, 'agents', '2026-06-20', 'agent-abc', 'output.txt'), 'private finding');
      const res = await request(buildApp())
        .get('/api/peer-sync/cos-agent-archive?date=2026-06-20&agentId=agent-abc&file=output.txt');
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('private finding');
    });

    it.each([undefined, '{', 'null', '[]', '"legacy"', '42'])(
      'refuses archive bytes when metadata cannot classify privacy (%s)', async (metadata) => {
        const agentDir = join(tmp, 'agents', '2026-06-20', 'agent-abc');
        if (metadata === undefined) await rm(join(agentDir, 'metadata.json'));
        else await writeFile(join(agentDir, 'metadata.json'), metadata);
        await writeFile(join(agentDir, 'output.txt'), 'unclassified finding');
        const res = await request(buildApp())
          .get('/api/peer-sync/cos-agent-archive?date=2026-06-20&agentId=agent-abc&file=output.txt');
        expect(res.status).toBe(404);
        expect(res.text).not.toContain('unclassified finding');
      }
    );

    it('streams a valid archive file', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/cos-agent-archive?date=2026-06-20&agentId=agent-abc&file=metadata.json');
      expect(res.status).toBe(200);
      expect(res.text).toBe('{"id":"agent-abc"}');
      expect(authorizePeerPull).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ route: 'cos-agent-archive', alwaysEnforce: true }),
      );
      expect(vi.mocked(authorizePeerPull).mock.calls[0][1].recordKind).toBeUndefined();
    });

    it('400s on a non-allowlisted file', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/cos-agent-archive?date=2026-06-20&agentId=agent-abc&file=state.json');
      expect(res.status).toBe(400);
    });

    it('400s on path-traversal segments (never reaches the FS)', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/cos-agent-archive?date=..%2F..%2Fetc&agentId=agent-abc&file=metadata.json');
      expect(res.status).toBe(400);
    });

    it('404s when the archive file does not exist', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/cos-agent-archive?date=2026-06-20&agentId=agent-zzz&file=output.txt');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/peer-sync/integrity', () => {
  it('rejects a repeated query key with 400 (integrity, #16428)', async () => {
    const res = await request(buildApp()).get('/api/peer-sync/integrity?peerId=a&peerId=b&kind=universe');
    expect(res.status).toBe(400);
  });

    it('200 with available:false when peer is not found', async () => {
      integritySvc.getPeerIntegrity.mockResolvedValue({
        available: false,
        reason: 'peer-not-found',
        records: [],
      });

      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?peerId=no-such-peer&kind=mediaCollection');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ available: false, reason: 'peer-not-found', records: [] });
      expect(integritySvc.getPeerIntegrity).toHaveBeenCalledWith({
        peerId: 'no-such-peer',
        kind: 'mediaCollection',
      });
    });

    it('200 with available:true and records when peer responds', async () => {
      integritySvc.getPeerIntegrity.mockResolvedValue({
        available: true,
        records: [{ id: 'col-1', name: 'My Collection', status: 'in-parity' }],
      });

      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?peerId=peer-x&kind=mediaCollection');
      expect(res.status).toBe(200);
      expect(res.body.available).toBe(true);
      expect(res.body.records).toHaveLength(1);
    });

    it('trims surrounding whitespace from peerId and kind before the service call', async () => {
      integritySvc.getPeerIntegrity.mockResolvedValue({ available: true, records: [] });
      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?peerId=%20peer-x%20&kind=%20mediaCollection%20');
      expect(res.status).toBe(200);
      // Service receives the trimmed values — otherwise ' peer-x ' silently
      // fails to match the peer registry and returns peer-not-found.
      expect(integritySvc.getPeerIntegrity).toHaveBeenCalledWith({
        peerId: 'peer-x',
        kind: 'mediaCollection',
      });
    });

    it('passes a collection ID through for filename-level integrity', async () => {
      integritySvc.getPeerIntegrity.mockResolvedValue({ available: true, records: [] });
      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?peerId=peer-x&kind=mediaCollection&recordId=col-1');
      expect(res.status).toBe(200);
      expect(integritySvc.getPeerIntegrity).toHaveBeenCalledWith({
        peerId: 'peer-x', kind: 'mediaCollection', recordId: 'col-1',
      });
    });

    it('400 when peerId is missing', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?kind=mediaCollection');
      expect(res.status).toBe(400);
      expect(integritySvc.getPeerIntegrity).not.toHaveBeenCalled();
    });

    it('400 when peerId is an empty / whitespace string', async () => {
      for (const peerId of ['', '%20%20']) {
        const res = await request(buildApp())
          .get(`/api/peer-sync/integrity?peerId=${peerId}&kind=mediaCollection`);
        expect(res.status).toBe(400);
      }
      expect(integritySvc.getPeerIntegrity).not.toHaveBeenCalled();
    });

    it('400 when kind is missing', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?peerId=peer-x');
      expect(res.status).toBe(400);
      expect(integritySvc.getPeerIntegrity).not.toHaveBeenCalled();
    });

    it('400 when kind is invalid', async () => {
      const res = await request(buildApp())
        .get('/api/peer-sync/integrity?peerId=peer-x&kind=issue');
      expect(res.status).toBe(400);
      expect(integritySvc.getPeerIntegrity).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/peer-sync/sync-record', () => {
    it('200 with the result when body is valid', async () => {
      svc.forcePushRecord.mockResolvedValue({ pushed: true, hash: 'abc' });
      const res = await request(buildApp())
        .post('/api/peer-sync/sync-record')
        .send({ peerId: 'peer-a', recordKind: 'universe', recordId: 'u1' });
      expect(res.status).toBe(200);
      expect(res.body.pushed).toBe(true);
      expect(svc.forcePushRecord).toHaveBeenCalledWith('peer-a', 'universe', 'u1');
    });

    it('400 when recordId is missing', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/sync-record')
        .send({ peerId: 'peer-a', recordKind: 'universe' });
      expect(res.status).toBe(400);
      expect(svc.forcePushRecord).not.toHaveBeenCalled();
    });

    it('400 when recordKind is invalid', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/sync-record')
        .send({ peerId: 'peer-a', recordKind: 'issue', recordId: 'i1' });
      expect(res.status).toBe(400);
      expect(svc.forcePushRecord).not.toHaveBeenCalled();
    });

    it('400 when peerId is missing', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/sync-record')
        .send({ recordKind: 'universe', recordId: 'u1' });
      expect(res.status).toBe(400);
      expect(svc.forcePushRecord).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/peer-sync/record', () => {
  it('rejects a repeated query key with 400 (record, #16428)', async () => {
    const res = await request(buildApp()).get('/api/peer-sync/record?kind=universe&id=a&id=b');
    expect(res.status).toBe(400);
  });

    it('200 with the record payload for a valid kind + id', async () => {
      svc.getRecordPayloadForPeer.mockResolvedValue({ kind: 'universe', record: { id: 'u1' }, assetManifest: [], sourceInstanceId: 'me' });
      const res = await request(buildApp()).get('/api/peer-sync/record?kind=universe&id=u1');
      expect(res.status).toBe(200);
      expect(res.body.record.id).toBe('u1');
      expect(svc.getRecordPayloadForPeer).toHaveBeenCalledWith('universe', 'u1');
    });

    it('trims kind + id before the lookup', async () => {
      svc.getRecordPayloadForPeer.mockResolvedValue({ kind: 'universe', record: { id: 'u1' }, assetManifest: [], sourceInstanceId: 'me' });
      await request(buildApp()).get('/api/peer-sync/record?kind=%20universe%20&id=%20u1%20');
      expect(svc.getRecordPayloadForPeer).toHaveBeenCalledWith('universe', 'u1');
    });

    it('404 when the record does not exist locally', async () => {
      svc.getRecordPayloadForPeer.mockResolvedValue(null);
      const res = await request(buildApp()).get('/api/peer-sync/record?kind=universe&id=ghost');
      expect(res.status).toBe(404);
    });

    it('400 on invalid kind or missing id', async () => {
      expect((await request(buildApp()).get('/api/peer-sync/record?kind=issue&id=x')).status).toBe(400);
      expect((await request(buildApp()).get('/api/peer-sync/record?kind=universe&id=%20%20')).status).toBe(400);
      expect(svc.getRecordPayloadForPeer).not.toHaveBeenCalled();
    });

    it('runs the pull gate for the requested record kind (#3659)', async () => {
      svc.getRecordPayloadForPeer.mockResolvedValue({ kind: 'universe', record: { id: 'u1' }, assetManifest: [], sourceInstanceId: 'me' });
      await request(buildApp()).get('/api/peer-sync/record?kind=universe&id=u1');
      expect(authorizePeerPull).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recordKind: 'universe' }));
    });

    it('403s without reading the record when the gate rejects (strict mode)', async () => {
      vi.mocked(authorizePeerPull).mockRejectedValue(
        Object.assign(new Error('peer not authorized for this record'), { status: 403, code: 'PEER_PULL_FORBIDDEN' })
      );
      const res = await request(buildApp()).get('/api/peer-sync/record?kind=series&id=s1');
      expect(res.status).toBe(403);
      expect(svc.getRecordPayloadForPeer).not.toHaveBeenCalled();
    });
  });

  describe('manifest pull gate (#3659)', () => {
    it.each([
      ['/api/peer-sync/library-manifest', 'buildMediaLibraryManifest'],
      ['/api/peer-sync/cos-history-manifest', 'buildCosHistoryManifest'],
      ['/api/peer-sync/cos-tasks', 'buildCosTasksPayload'],
      ['/api/peer-sync/eidoverse-foundations', 'buildEidoverseFoundationOffering'],
    ])('403s %s without building the payload when the gate rejects', async (path, fn) => {
      vi.mocked(authorizePeerPull).mockRejectedValue(
        Object.assign(new Error('peer not authorized for this record'), { status: 403, code: 'PEER_PULL_FORBIDDEN' })
      );
      const res = await request(buildApp()).get(path);
      expect(res.status).toBe(403);
      expect(svc[fn]).not.toHaveBeenCalled();
    });

    it('gates GET /manifest on the requested record kind', async () => {
      vi.mocked(authorizePeerPull).mockRejectedValue(
        Object.assign(new Error('peer not authorized for this record'), { status: 403, code: 'PEER_PULL_FORBIDDEN' })
      );
      const res = await request(buildApp()).get('/api/peer-sync/manifest?kind=series');
      expect(res.status).toBe(403);
      expect(integritySvc.buildLocalManifest).not.toHaveBeenCalled();
      expect(authorizePeerPull).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recordKind: 'series' }));
    });

    it('enforces category authorization for newly populated inventories', async () => {
      vi.mocked(authorizePeerPull).mockRejectedValueOnce(
        Object.assign(new Error('peer not authorized for this record'), { status: 403, code: 'PEER_PULL_FORBIDDEN' })
      );
      expect((await request(buildApp()).get('/api/peer-sync/manifest?kind=author')).status).toBe(403);
      expect(integritySvc.buildLocalManifest).not.toHaveBeenCalled();
      expect(authorizePeerPull).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        recordKind: 'author', alwaysEnforce: true, allowOperator: true,
      }));
      expect((await request(buildApp()).get('/api/peer-sync/manifest?kind=author')).status).toBe(200);
      await request(buildApp()).get('/api/peer-sync/manifest?kind=series');
      expect(authorizePeerPull).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        recordKind: 'series', alwaysEnforce: false, allowOperator: false,
      }));
    });

    it('gates the CoS agent archive bytes, not just the manifest listing', async () => {
      vi.mocked(authorizePeerPull).mockRejectedValue(
        Object.assign(new Error('peer not authorized for this record'), { status: 403, code: 'PEER_PULL_FORBIDDEN' })
      );
      const res = await request(buildApp())
        .get('/api/peer-sync/cos-agent-archive?date=2026-01-01&agentId=agent-1&file=metadata.json');
      expect(res.status).toBe(403);
      expect(authorizePeerPull).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ route: 'cos-agent-archive', alwaysEnforce: true }),
      );
    });

    it('gates the manifests on outbound only — no record kind', async () => {
      svc.buildMediaLibraryManifest.mockResolvedValue({ schemaVersion: 1, assets: [] });
      await request(buildApp()).get('/api/peer-sync/library-manifest');
      expect(authorizePeerPull).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ route: 'library-manifest' }));
      expect(vi.mocked(authorizePeerPull).mock.calls[0][1].recordKind).toBeUndefined();
    });
  });

  describe('POST /api/peer-sync/pull-record', () => {
    it('200 with the pull result for a valid body', async () => {
      svc.pullRecordFromPeer.mockResolvedValue({ pulled: true, missingAssets: 3 });
      const res = await request(buildApp())
        .post('/api/peer-sync/pull-record')
        .send({ peerId: 'peer-a', recordKind: 'mediaCollection', recordId: 'uc-7' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ pulled: true, missingAssets: 3 });
      expect(svc.pullRecordFromPeer).toHaveBeenCalledWith('peer-a', 'mediaCollection', 'uc-7');
    });

    it('400 on invalid body (missing recordId / bad kind / missing peerId)', async () => {
      expect((await request(buildApp()).post('/api/peer-sync/pull-record').send({ peerId: 'p', recordKind: 'universe' })).status).toBe(400);
      expect((await request(buildApp()).post('/api/peer-sync/pull-record').send({ peerId: 'p', recordKind: 'issue', recordId: 'i' })).status).toBe(400);
      expect((await request(buildApp()).post('/api/peer-sync/pull-record').send({ recordKind: 'universe', recordId: 'u1' })).status).toBe(400);
      expect(svc.pullRecordFromPeer).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/peer-sync/pull-metadata', () => {
    it('200 with backfill result for valid body', async () => {
      sidecarSvc.backfillMissingSidecars.mockResolvedValue({ attempted: 3, recovered: 2 });
      const res = await request(buildApp())
        .post('/api/peer-sync/pull-metadata')
        .send({ filenames: ['a.png', 'b.png', 'c.png'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ attempted: 3, recovered: 2 });
      expect(sidecarSvc.backfillMissingSidecars).toHaveBeenCalledWith({ filenames: ['a.png', 'b.png', 'c.png'] });
    });

    it('trims surrounding whitespace from filenames before the service call', async () => {
      sidecarSvc.backfillMissingSidecars.mockResolvedValue({ attempted: 1, recovered: 1 });
      const res = await request(buildApp())
        .post('/api/peer-sync/pull-metadata')
        .send({ filenames: ['  a.png  ', 'b.png'] });
      expect(res.status).toBe(200);
      // Whitespace would otherwise yield a real-but-different name that fails
      // disk lookup (confusing attempted>0, recovered=0).
      expect(sidecarSvc.backfillMissingSidecars).toHaveBeenCalledWith({ filenames: ['a.png', 'b.png'] });
    });

    it('400 when filenames is not an array', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/pull-metadata')
        .send({ filenames: 'not-an-array' });
      expect(res.status).toBe(400);
      expect(sidecarSvc.backfillMissingSidecars).not.toHaveBeenCalled();
    });

    it('400 when filenames is missing', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/pull-metadata')
        .send({});
      expect(res.status).toBe(400);
      expect(sidecarSvc.backfillMissingSidecars).not.toHaveBeenCalled();
    });

    it('400 when filenames exceeds 5000 entries', async () => {
      const res = await request(buildApp())
        .post('/api/peer-sync/pull-metadata')
        .send({ filenames: Array.from({ length: 5001 }, (_, i) => `f${i}.png`) });
      expect(res.status).toBe(400);
      expect(sidecarSvc.backfillMissingSidecars).not.toHaveBeenCalled();
    });
  });
});
