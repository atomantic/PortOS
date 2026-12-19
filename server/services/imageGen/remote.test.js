import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { federatedMediaAssetId } from '../../lib/federatedMediaWire.js';

let tempImageDir;
const transport = vi.hoisted(() => ({ fetch: vi.fn() }));
const federation = vi.hoisted(() => ({ resolve: vi.fn(), peers: [] }));

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return {
    ...actual,
    PATHS: new Proxy(actual.PATHS, {
      get(target, key) {
        if (key === 'images') return tempImageDir;
        if (key === 'imageRefs') return join(tempImageDir, 'refs');
        return target[key];
      },
    }),
    // The real resolver closes over fileUtils' OWN `PATHS` binding, not the
    // proxy above, so it would validate a conditioning path against this
    // machine's actual gallery. Anchor it at the temp gallery instead — its
    // containment behavior is fileUtils' own suite's job; what matters here is
    // that the executor resolves before uploading, and refuses when it cannot.
    resolveImageInputPath: (raw) => {
      const candidate = raw.startsWith(join(tempImageDir, 'refs')) ? raw : join(tempImageDir, basename(raw));
      return existsSync(candidate) ? candidate : null;
    },
  };
});

vi.mock('../../lib/peer/peerHttpClient.js', () => ({
  peerFetch: (...args) => transport.fetch(...args),
}));

vi.mock('../federatedMediaConsumer.js', () => ({
  resolveFederatedMediaProvider: (...args) => federation.resolve(...args),
}));

vi.mock('../instances.js', () => ({
  getPeers: vi.fn(async () => federation.peers),
}));

vi.mock('../instanceIdentity.js', () => ({
  // Used to derive the consumer's own half of a content-addressed asset id, so it
  // can ask the peer whether bytes are already staged before re-sending them.
  getInstanceId: vi.fn(async () => 'consumer-instance'),
}));

import { imageGenEvents } from '../imageGenEvents.js';
import {
  __configureRemoteImageForTests,
  __resetRemoteImageForTests,
  generateImage,
} from './remote.js';

const LOCAL_JOB_ID = '00000000-0000-4000-8000-000000000110';
const REMOTE_JOB_ID = '00000000-0000-4000-8000-000000000120';
const PEER_ID = '00000000-0000-4000-8000-000000000130';
const peer = {
  id: PEER_ID,
  enabled: true,
  address: '192.0.2.10',
  port: 5555,
  mediaProvider: { enabled: true, imageModels: [{ engine: 'local', modelId: 'dev' }] },
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const providerJob = (status, overrides = {}) => ({
  wireVersion: 1,
  id: REMOTE_JOB_ID,
  kind: 'image',
  status,
  queuedAt: '2026-08-19T12:00:00.000Z',
  startedAt: status === 'queued' ? null : '2026-08-19T12:00:01.000Z',
  completedAt: ['completed', 'failed', 'canceled'].includes(status) ? '2026-08-19T12:00:02.000Z' : null,
  position: status === 'queued' ? 1 : null,
  progress: null,
  etaMs: null,
  ...overrides,
});

const params = (overrides = {}) => ({
  jobId: LOCAL_JOB_ID,
  prompt: '',
  remoteMedia: {
    wireVersion: 1,
    peerId: PEER_ID,
    request: {
      kind: 'image',
      engine: 'local',
      modelId: 'dev',
      prompt: 'a lighthouse at dusk',
      width: 512,
      height: 512,
      seed: 42,
    },
  },
  ...overrides,
});

function captureTerminal(jobId) {
  return new Promise((resolve) => {
    const cleanup = () => {
      imageGenEvents.off('completed', onCompleted);
      imageGenEvents.off('failed', onFailed);
    };
    const onCompleted = (event) => {
      if (event.generationId !== jobId) return;
      cleanup();
      resolve({ type: 'completed', event });
    };
    const onFailed = (event) => {
      if (event.generationId !== jobId) return;
      cleanup();
      resolve({ type: 'failed', event });
    };
    imageGenEvents.on('completed', onCompleted);
    imageGenEvents.on('failed', onFailed);
  });
}

beforeEach(() => {
  tempImageDir = mkdtempSync(join(tmpdir(), 'remote-image-test-'));
  federation.peers = [peer];
  federation.resolve.mockReset().mockResolvedValue({
    peer,
    capability: { kind: 'image', engine: 'local', modelId: 'dev' },
  });
  transport.fetch.mockReset();
  __configureRemoteImageForTests({ pollDelayMs: 0, retryDelayMs: 0, requestTimeoutMs: 1_000 });
});

afterEach(() => {
  __resetRemoteImageForTests();
  rmSync(tempImageDir, { recursive: true, force: true });
});

describe('federated image consumer adapter', () => {
  it('imports a verified PNG and writes the gallery sidecar the local renderer would have', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('example-bytes')]);
    const digest = sha256(png);
    const metadata = {
      available: true,
      mimeType: 'image/png',
      sizeBytes: png.length,
      sha256: digest,
      downloadUrl: `/api/federation/media/v1/jobs/${REMOTE_JOB_ID}/result`,
      engine: 'local',
      modelId: 'dev',
      durationSec: null,
    };
    transport.fetch.mockImplementation(async (url, options) => {
      if (url.includes('/assets/')) return jsonResponse({ code: 'MEDIA_PROVIDER_ASSET_NOT_FOUND' }, 404);
      if (url.endsWith('/assets') && options.method === 'POST') return jsonResponse({
        wireVersion: 1, assetId: federatedMediaAssetId('consumer-instance', digest), sha256: digest,
        sizeBytes: png.length, mimeType: 'image/png', expiresAt: '2099-08-22T18:00:00.000Z',
      }, 201);
      if (url.endsWith('/jobs') && options.method === 'POST') return jsonResponse(providerJob('queued'), 202);
      if (url.endsWith(`/jobs/${REMOTE_JOB_ID}`)) return jsonResponse(providerJob('completed', { result: metadata }));
      if (url.endsWith(`/jobs/${REMOTE_JOB_ID}/result`)) {
        return new Response(png, {
          headers: {
            'Content-Length': String(png.length),
            'Content-Type': 'image/png',
            'X-Content-SHA256': digest,
          },
        });
      }
      throw new Error(`Unexpected test URL: ${url}`);
    });

    const terminal = captureTerminal(LOCAL_JOB_ID);
    const base = params();
    writeFileSync(join(tempImageDir, 'reference.png'), png);
    await generateImage({ ...base, remoteMedia: { ...base.remoteMedia, inputAssets: [
      { role: 'initImage', path: join(tempImageDir, 'reference.png') },
      { role: 'referenceImages', path: join(tempImageDir, 'reference.png') },
    ] } });
    const outcome = await terminal;

    expect(outcome).toMatchObject({
      type: 'completed',
      event: {
        generationId: LOCAL_JOB_ID,
        filename: `${LOCAL_JOB_ID}.png`,
        path: `/data/images/${LOCAL_JOB_ID}.png`,
        seed: 42,
        modelId: 'dev',
        federatedMedia: { wireVersion: 1, peerId: PEER_ID, remoteJobId: REMOTE_JOB_ID },
      },
    });
    expect(readFileSync(join(tempImageDir, `${LOCAL_JOB_ID}.png`))).toEqual(png);

    // The sidecar is what makes the render appear in the gallery at all — the
    // media index re-reads it from disk on the `completed` event.
    const sidecar = JSON.parse(readFileSync(join(tempImageDir, `${LOCAL_JOB_ID}.metadata.json`), 'utf8'));
    expect(sidecar).toMatchObject({
      id: LOCAL_JOB_ID,
      prompt: 'a lighthouse at dusk',
      modelId: 'dev',
      seed: 42,
      width: 512,
      height: 512,
      filename: `${LOCAL_JOB_ID}.png`,
      federatedPeerId: PEER_ID,
      federatedJobId: REMOTE_JOB_ID,
      requestedInputImages: [
        { role: 'initImage', filename: 'reference.png' },
        { role: 'referenceImages', filename: 'reference.png' },
      ],
    });
    // Render timing (#5878) — for a federated render the span this install can
    // honestly report is its OWN: submission, the peer's queue wait and render,
    // download, verification. The peer's internal render time never crosses the
    // wire (a status payload would breach the privacy boundary), so this is the
    // measurement, not a stand-in for one.
    expect(sidecar.renderMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(sidecar.renderCompletedAt) - Date.parse(sidecar.renderStartedAt)).toBe(sidecar.renderMs);

    const submission = transport.fetch.mock.calls
      .find(([url, options]) => url.endsWith('/jobs') && options.method === 'POST');
    expect(JSON.parse(submission[1].body)).toEqual({
      kind: 'image',
      engine: 'local',
      modelId: 'dev',
      prompt: 'a lighthouse at dusk',
      width: 512,
      height: 512,
      seed: 42,
      initImage: { assetId: federatedMediaAssetId('consumer-instance', digest) },
      referenceImages: [{ assetId: federatedMediaAssetId('consumer-instance', digest) }],
    });
    expect(submission[1].body).not.toContain(tempImageDir);
    expect(submission[1].headers['Idempotency-Key']).toBe(LOCAL_JOB_ID);
  });

  // ADR docs/decisions/2026-08-22-federated-media-input-assets.md rule 1. The
  // marker persists LOCAL paths; the ids are obtained immediately before
  // submission. That ordering is the whole point — an id names a slot in the
  // peer's TTL-swept staging area, so a marker holding one would reconcile after
  // a restart into a confident reference to bytes that are gone.
  describe('conditioning images', () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('init-image-bytes'),
    ]);
    const ASSET_ID = federatedMediaAssetId('consumer-instance', sha256(png));

    const conditionedParams = () => {
      writeFileSync(join(tempImageDir, 'init.png'), png);
      const base = params();
      return {
        ...base,
        remoteMedia: {
          ...base.remoteMedia,
          inputAssets: [{ role: 'initImage', path: 'init.png' }],
        },
      };
    };

    const respondWith = (onSubmit) => {
      transport.fetch.mockImplementation(async (url, options) => {
        if (url.endsWith('/assets') && options.method === 'POST') {
          return jsonResponse({
            wireVersion: 1,
            assetId: ASSET_ID,
            sha256: sha256(png),
            sizeBytes: png.length,
            mimeType: 'image/png',
            expiresAt: '2026-08-22T18:00:00.000Z',
          }, 201);
        }
        if (url.endsWith('/jobs') && options.method === 'POST') return onSubmit(options);
        throw new Error(`Unexpected test URL: ${url}`);
      });
    };

    it('uploads the exact job-owned reviewed bytes through the v2 local marker', async () => {
      writeFileSync(join(tempImageDir, 'init.png'), png);
      const { stageReviewedReference, markSnapshotState } = await import('./reviewedReference.js');
      const snapshot = await stageReviewedReference(LOCAL_JOB_ID, join(tempImageDir, 'init.png'), sha256(png));
      await markSnapshotState(snapshot, 'invoked');
      const snapshotPath = join(tempImageDir, 'refs', snapshot.filename);
      respondWith(() => jsonResponse(providerJob('canceled'), 202));
      const base = params();
      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage({ ...base, remoteMedia: { ...base.remoteMedia, wireVersion: 2, reviewedReferenceSnapshot: snapshot,
        inputAssets: [{ role: 'referenceImages', path: snapshotPath }] } });
      await terminal;
      const upload = transport.fetch.mock.calls.find(([url]) => url.endsWith('/assets'));
      expect(Buffer.from(upload[1].body)).toEqual(png);
      const submission = transport.fetch.mock.calls.find(([url, options]) => url.endsWith('/jobs') && options.method === 'POST');
      expect(JSON.parse(submission[1].body).referenceImages).toEqual([{ assetId: ASSET_ID }]);
      expect(submission[1].body).not.toContain(snapshot.filename);
    });

    it('refuses a v2 marker without ownership before any peer request', async () => {
      const base = params();
      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage({ ...base, remoteMedia: { ...base.remoteMedia, wireVersion: 2 } });
      expect((await terminal).event.error).toContain('ownership is missing');
      expect(transport.fetch).not.toHaveBeenCalled();
    });

    it('uploads the bytes with their digest, then submits the id in their place', async () => {
      respondWith(() => jsonResponse(providerJob('canceled'), 202));
      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage(conditionedParams()).catch(() => {});
      await terminal;

      const upload = transport.fetch.mock.calls.find(([url]) => url.endsWith('/assets'));
      expect(upload[1].headers).toMatchObject({
        'Content-Type': 'image/png',
        'X-Content-SHA256': sha256(png),
      });
      expect(Buffer.from(upload[1].body)).toEqual(png);

      const submission = transport.fetch.mock.calls
        .find(([url, options]) => url.endsWith('/jobs') && options.method === 'POST');
      expect(JSON.parse(submission[1].body).initImage).toEqual({ assetId: ASSET_ID });
      // The local path is machine-local routing state and never crosses.
      expect(submission[1].body).not.toContain('init.png');
    });

    // A render can legitimately name one file twice — two identical reference
    // images, or a video source frame reused as the last frame. Every path is
    // staged concurrently, so the per-run memo has to hold the in-flight upload
    // rather than the finished id, or both copies transfer the same bytes.
    it('stages a repeated conditioning path once', async () => {
      writeFileSync(join(tempImageDir, 'init.png'), png);
      transport.fetch.mockImplementation(async (url, options) => {
        if (url.includes('/assets/')) return jsonResponse({ code: 'MEDIA_PROVIDER_ASSET_NOT_FOUND' }, 404);
        if (url.endsWith('/assets') && options.method === 'POST') {
          return jsonResponse({
            wireVersion: 1,
            assetId: ASSET_ID,
            sha256: sha256(png),
            sizeBytes: png.length,
            mimeType: 'image/png',
            expiresAt: '2026-08-22T18:00:00.000Z',
          }, 201);
        }
        if (url.endsWith('/jobs') && options.method === 'POST') return jsonResponse(providerJob('canceled'), 202);
        throw new Error(`Unexpected test URL: ${url}`);
      });

      const base = params();
      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage({
        ...base,
        remoteMedia: {
          ...base.remoteMedia,
          inputAssets: [
            { role: 'referenceImages', path: 'init.png' },
            { role: 'referenceImages', path: 'init.png' },
          ],
        },
      }).catch(() => {});
      await terminal;

      const uploads = transport.fetch.mock.calls
        .filter(([url, options]) => url.endsWith('/assets') && options.method === 'POST');
      expect(uploads).toHaveLength(1);
      // Both slots still resolve — deduping the transfer must not drop a ref.
      const submission = transport.fetch.mock.calls
        .find(([url, options]) => url.endsWith('/jobs') && options.method === 'POST');
      expect(JSON.parse(submission[1].body).referenceImages)
        .toEqual([{ assetId: ASSET_ID }, { assetId: ASSET_ID }]);
    });

    // Content addressing only pays off if BOTH sides can compute the address.
    // The consumer derives the id from its own instance id and the file digest,
    // asks, and sends nothing when the peer already has it — which is what makes
    // a reconcile after a restart, or a second render from the same init image,
    // cost one small GET instead of up to 32 MiB.
    it('asks before sending, and skips the upload when the peer already has the bytes', async () => {
      transport.fetch.mockImplementation(async (url, options) => {
        if (url.includes('/assets/')) {
          return jsonResponse({
            wireVersion: 1,
            assetId: ASSET_ID,
            sha256: sha256(png),
            sizeBytes: png.length,
            mimeType: 'image/png',
            expiresAt: '2026-08-22T18:00:00.000Z',
          });
        }
        if (url.endsWith('/jobs') && options.method === 'POST') return jsonResponse(providerJob('canceled'), 202);
        throw new Error(`Unexpected test URL: ${url}`);
      });

      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage(conditionedParams()).catch(() => {});
      await terminal;

      expect(transport.fetch.mock.calls.some(([url, options]) =>
        url.endsWith('/assets') && options?.method === 'POST')).toBe(false);
      const submission = transport.fetch.mock.calls
        .find(([url, options]) => url.endsWith('/jobs') && options.method === 'POST');
      expect(JSON.parse(submission[1].body).initImage).toEqual({ assetId: ASSET_ID });
    });

    // A provider echoing back a digest that is not ours means the bytes it
    // stored are not the bytes we sent; rendering from them would produce a
    // plausible image of the wrong thing.
    it('fails closed when the provider’s asset receipt does not match the sent bytes', async () => {
      transport.fetch.mockImplementation(async (url) => {
        if (!url.endsWith('/assets')) throw new Error(`Unexpected test URL: ${url}`);
        return jsonResponse({
          wireVersion: 1,
          assetId: `${'0'.repeat(16)}-${'b'.repeat(64)}`,
          sha256: 'b'.repeat(64),
          sizeBytes: png.length,
          mimeType: 'image/png',
          expiresAt: '2026-08-22T18:00:00.000Z',
        }, 201);
      });

      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage(conditionedParams()).catch(() => {});
      const outcome = await terminal;
      expect(outcome.type).toBe('failed');
      expect(transport.fetch.mock.calls.some(([url, options]) =>
        url.endsWith('/jobs') && options?.method === 'POST')).toBe(false);
    });

    // The marker is persisted, user-editable queue state, so a path it names
    // must still resolve inside the approved image roots at submit time.
    it('refuses to submit when the conditioning image no longer resolves', async () => {
      respondWith(() => jsonResponse(providerJob('queued'), 202));
      const base = params();
      const terminal = captureTerminal(LOCAL_JOB_ID);
      await generateImage({
        ...base,
        remoteMedia: {
          ...base.remoteMedia,
          inputAssets: [{ role: 'initImage', path: 'vanished.png' }],
        },
      }).catch(() => {});
      const outcome = await terminal;
      expect(outcome.type).toBe('failed');
      expect(transport.fetch).not.toHaveBeenCalled();
    });
  });

  it('rejects a provider response whose kind is not image', async () => {
    transport.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/jobs') && options.method === 'POST') {
        return jsonResponse({ ...providerJob('queued'), kind: 'audio' }, 202);
      }
      throw new Error(`Unexpected test URL: ${url}`);
    });

    const terminal = captureTerminal(LOCAL_JOB_ID);
    await generateImage(params());
    const outcome = await terminal;

    expect(outcome.type).toBe('failed');
    expect(outcome.event.error).toMatch(/invalid wire-v1 job projection/i);
    expect(existsSync(join(tempImageDir, `${LOCAL_JOB_ID}.png`))).toBe(false);
  });

  it('fails closed on a marker whose persisted request is not a valid wire submission', async () => {
    const terminal = captureTerminal(LOCAL_JOB_ID);
    await generateImage(params({
      remoteMedia: {
        wireVersion: 1,
        peerId: PEER_ID,
        // Hand-edited queue state: a video-shaped request under an image job.
        request: { kind: 'video', engine: 'local', modelId: 'dev', prompt: 'x' },
      },
    }));
    const outcome = await terminal;

    expect(outcome.type).toBe('failed');
    expect(outcome.event.error).toMatch(/invalid persisted routing metadata/i);
    expect(transport.fetch).not.toHaveBeenCalled();
  });
});

// #4348 / ADR 2026-08-20-federated-visual-prompts rule 5. The enqueue-time
// tailnet gate checked the peer record as it looked THEN; a queued or
// reconciling job re-resolves its peer on every request, and that record can
// change underneath it. The fixture peer is a plain LAN address — and every
// OTHER test in this file drives that same peer with an interactive (no
// standing bit) marker and still passes, which is what pins the other half of
// this contract: interactive routing is explicitly out of scope for rule 5.
describe('standing-route tailnet boundary survives the enqueue', () => {
  it('refuses to submit when a standing route peer is no longer a tailnet host', async () => {
    const base = params();
    const settled = captureTerminal(LOCAL_JOB_ID);
    await generateImage({ ...base, remoteMedia: { ...base.remoteMedia, standingRoute: true } });
    const outcome = await settled;
    expect(outcome.type).toBe('failed');
    expect(outcome.event.error).toMatch(/no longer a Tailscale host/i);
  });
});

// #5878. A reconcile re-enters the executor after a restart for a job the peer
// was ALREADY rendering, so the in-memory instant this install would stamp now
// covers only the download-and-verify tail. Reporting that as the render time
// would tell the user a 20-minute federated render took a few seconds — worse
// than saying nothing, which is what the absent-`renderMs` sentinel means.
describe('a reconciled federated render reports no duration rather than a wrong one', () => {
  it('omits every timing field when the marker is a post-restart reconcile', async () => {
    const png = Buffer.from('\x89PNG-reconciled');
    const digest = sha256(png);
    transport.fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/jobs') && options.method === 'POST') return jsonResponse(providerJob('queued'), 202);
      if (url.endsWith(`/jobs/${REMOTE_JOB_ID}`)) {
        return jsonResponse(providerJob('completed', {
          result: {
            available: true,
            mimeType: 'image/png',
            sizeBytes: png.length,
            sha256: digest,
            downloadUrl: `/api/federation/media/v1/jobs/${REMOTE_JOB_ID}/result`,
            engine: 'local',
            modelId: 'dev',
            durationSec: null,
          },
        }));
      }
      if (url.endsWith(`/jobs/${REMOTE_JOB_ID}/result`)) {
        return new Response(png, {
          headers: {
            'Content-Length': String(png.length),
            'Content-Type': 'image/png',
            'X-Content-SHA256': digest,
          },
        });
      }
      throw new Error(`Unexpected test URL: ${url}`);
    });

    const base = params();
    const terminal = captureTerminal(LOCAL_JOB_ID);
    await generateImage({ ...base, remoteMedia: { ...base.remoteMedia, reconcile: true } });
    expect((await terminal).type).toBe('completed');

    const sidecar = JSON.parse(readFileSync(join(tempImageDir, `${LOCAL_JOB_ID}.metadata.json`), 'utf8'));
    // Absent, not zero — `videoGen/eta.js` and the gallery card both read
    // absence as "unknown", while a 0 would read as an instant render.
    expect('renderMs' in sidecar).toBe(false);
    expect('renderStartedAt' in sidecar).toBe(false);
    expect('renderCompletedAt' in sidecar).toBe(false);
    // The record still lands — only the duration is withheld.
    expect(sidecar.federatedJobId).toBe(REMOTE_JOB_ID);
  });
});
