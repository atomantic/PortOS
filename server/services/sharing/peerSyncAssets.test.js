import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

// Seed a root before the dynamic import below: peerSyncAssets transitively
// pulls in modules that read PATHS.data at module-evaluation time, so the
// proxy's dataRoot getter must already resolve to a string.
let tempRoot = mkdtempSync(join(tmpdir(), 'portos-mv-assets-boot-'));
const bootRoot = tempRoot;

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tempRoot });
});

const peers = [];
vi.mock('../instances.js', () => ({
  getPeers: vi.fn(async () => peers),
}));

vi.mock('../../lib/peer/peerHttpClient.js', async (importOriginal) => ({ ...(await importOriginal()), peerFetch: vi.fn() }));

// Tracks are db-primary; stub the dispatcher so the manifest builder never
// touches Postgres. trackAudioFilename mirrors the real basename sanitizer.
vi.mock('../tracks/index.js', async () => ({
  getTrack: vi.fn(),
  trackAudioFilename: vi.fn((name) =>
    (typeof name === 'string' && name.trim() && !/[\\/]|\.\./.test(name) ? name.trim() : null)),
}));

const imageTombstones = new Map();
vi.mock('../mediaTombstones.js', () => ({
  listMediaTombstones: vi.fn(async () => []),
  mediaTombstoneStamps: vi.fn(async (kind) => (kind === 'image' ? imageTombstones : new Map())),
}));
vi.mock('./sidecarSync.js', () => ({
  pullSidecarForImage: vi.fn(async () => ({ ok: true })),
  recordImageSupplier: vi.fn(async () => {}),
}));

const { getTrack } = await import('../tracks/index.js');
const { pullSidecarForImage, recordImageSupplier } = await import('./sidecarSync.js');
const { peerFetch } = await import('../../lib/peer/peerHttpClient.js');
const { peerSyncEvents } = await import('./peerSyncShared.js');
const {
  assetWriteQueue,
  buildMusicVideoAssetManifest,
  buildProjectAssetManifest,
  buildBoardAssetManifest,
  buildFableLoomAssetManifest,
  inflightPulls,
  pullMissingAssetsFromPeer,
} = await import('./peerSyncAssets.js');

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function writeMusic(filename, bytes) {
  const dir = join(tempRoot, 'music');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), bytes);
}

function writeImage(filename, bytes) {
  const dir = join(tempRoot, 'images');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), bytes);
}

function writeVideo(filename, bytes) {
  const dir = join(tempRoot, 'videos');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), bytes);
}

const mkAssetResponse = (body, contentLength = body.length) => ({
  ok: true,
  headers: {
    has: (name) => name === 'content-length',
    get: (name) => (name === 'content-length' ? String(contentLength) : null),
  },
  arrayBuffer: async () => body,
});

async function captureAssetArrivals(run) {
  const arrivals = [];
  const onArrival = (entry) => arrivals.push(entry);
  peerSyncEvents.on('asset-arrived', onArrival);
  try {
    await run();
  } finally {
    peerSyncEvents.off('asset-arrived', onArrival);
  }
  return arrivals;
}

function listAssetFiles(kind) {
  const dir = join(tempRoot, kind);
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe('buildMusicVideoAssetManifest — master audio', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-mv-assets-'));
    vi.mocked(getTrack).mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  it('bundles the uploaded audio basename (no track)', async () => {
    const bytes = Buffer.from('uploaded-audio');
    writeMusic('upload.mp3', bytes);
    const manifest = await buildMusicVideoAssetManifest({
      trackId: null, uploadedAudioFilename: 'upload.mp3', scenes: [],
    });
    expect(manifest).toContainEqual({ filename: 'upload.mp3', kind: 'music', sha256: sha(bytes) });
    expect(getTrack).not.toHaveBeenCalled();
  });

  it('resolves and bundles the linked track audio when uploadedAudioFilename is null (#1858)', async () => {
    const bytes = Buffer.from('track-audio');
    writeMusic('track-1.wav', bytes);
    vi.mocked(getTrack).mockResolvedValue({ id: 'trk-1', audioFilename: 'track-1.wav' });
    const manifest = await buildMusicVideoAssetManifest({
      trackId: 'trk-1', uploadedAudioFilename: null, scenes: [],
    });
    expect(getTrack).toHaveBeenCalledWith('trk-1');
    expect(manifest).toContainEqual({ filename: 'track-1.wav', kind: 'music', sha256: sha(bytes) });
  });

  it('bundles the take a video plays beside the one its track plays', async () => {
    writeMusic('active.wav', Buffer.from('active'));
    writeMusic('edit.flac', Buffer.from('edit'));
    vi.mocked(getTrack).mockResolvedValue({ id: 'trk-1', audioFilename: 'active.wav', renders: [{ id: 'render-edit', audioFilename: 'edit.flac' }] });
    const manifest = await buildMusicVideoAssetManifest({ trackId: 'trk-1', trackRenderId: 'render-edit', scenes: [] });
    expect(manifest.map(({ filename }) => filename)).toEqual(['active.wav', 'edit.flac']);
  });

  // Uniquely catches a shot's Research and seed photo staying behind when the project syncs to a peer.
  it('bundles a photo used only by a shot\'s research references (#14822)', async () => {
    const bytes = Buffer.from('research-photo');
    writeImage('upload-research.png', bytes);
    const manifest = await buildMusicVideoAssetManifest({ scenes: [{ sceneId: 's1', researchReferences: [{ id: 'mvr-research-a1', imageId: 'upload-research.png', subject: 'Example Breed' }] }] });
    expect(manifest).toContainEqual({ filename: 'upload-research.png', kind: 'image', sha256: sha(bytes) });
  });

  // Uniquely catches the printable flyer's picked image staying behind when the project syncs to a peer.
  it('bundles a gallery image used only by the printable flyer', async () => {
    const bytes = Buffer.from('flyer-art');
    writeImage('upload-flyer.png', bytes);
    const manifest = await buildMusicVideoAssetManifest({ scenes: [], publishKit: { flyer: { image: 'gallery', imageFile: 'upload-flyer.png' } } });
    expect(manifest).toContainEqual({ filename: 'upload-flyer.png', kind: 'image', sha256: sha(bytes) });
  });

  // Uniquely catches the X story reply's gallery image staying behind when the project syncs to a peer.
  it('bundles a gallery image used only by the X story reply', async () => {
    const bytes = Buffer.from('story-art');
    writeImage('upload-story.png', bytes);
    const manifest = await buildMusicVideoAssetManifest({ scenes: [], publishKit: { postOptions: { x: { storyImageFile: 'upload-story.png' } } } });
    expect(manifest).toContainEqual({ filename: 'upload-story.png', kind: 'image', sha256: sha(bytes) });
  });

  it('retains the historical source audio after a timing revision', async () => {
    const bytes = Buffer.from('historical-audio');
    writeMusic('previous.wav', bytes);
    const manifest = await buildMusicVideoAssetManifest({ scenes: [], audioTimingRevisions: [{ before: { audioFilename: 'previous.wav' } }] });
    expect(manifest).toContainEqual({ filename: 'previous.wav', kind: 'music', sha256: sha(bytes) });
  });

  it('skips a missing/deleted track without throwing', async () => {
    vi.mocked(getTrack).mockResolvedValue(null);
    const manifest = await buildMusicVideoAssetManifest({
      trackId: 'gone', uploadedAudioFilename: null, scenes: [],
    });
    expect(manifest).toEqual([]);
  });

  it('skips a track whose audio file is absent on disk (never ships a null hash)', async () => {
    vi.mocked(getTrack).mockResolvedValue({ id: 'trk-2', audioFilename: 'nope.wav' });
    const manifest = await buildMusicVideoAssetManifest({
      trackId: 'trk-2', uploadedAudioFilename: null, scenes: [],
    });
    expect(manifest).toEqual([]);
  });

  it('bundles the MuScriptor MIDI transcription and the vocal stem alongside the master audio', async () => {
    const audioBytes = Buffer.from('uploaded-audio');
    const midiBytes = Buffer.from('MThd-midi-bytes');
    const stemBytes = Buffer.from('vocal-stem');
    writeMusic('upload.mp3', audioBytes);
    writeMusic('neon-midi.mid', midiBytes);
    writeMusic('vocals.wav', stemBytes);
    const manifest = await buildMusicVideoAssetManifest({
      trackId: null, uploadedAudioFilename: 'upload.mp3', scenes: [],
      midiTranscription: { filename: 'neon-midi.mid', model: 'medium' },
      vocalStemFilename: 'vocals.wav',
    });
    expect(manifest).toContainEqual({ filename: 'upload.mp3', kind: 'music', sha256: sha(audioBytes) });
    expect(manifest).toContainEqual({ filename: 'neon-midi.mid', kind: 'music', sha256: sha(midiBytes) });
    expect(manifest).toContainEqual({ filename: 'vocals.wav', kind: 'music', sha256: sha(stemBytes) });
  });

  it('ships both the isolated stem and its original for an audio layer (#24991)', async () => {
    const stemBytes = Buffer.from('isolated-voice-stem');
    const originalBytes = Buffer.from('original-mix');
    writeMusic('voice-stem.wav', stemBytes);
    writeMusic('original-mix.mp3', originalBytes);
    const manifest = await buildMusicVideoAssetManifest({
      trackId: null, uploadedAudioFilename: null, scenes: [],
      audioLayers: [{ id: 'l1', filename: 'voice-stem.wav', originalFilename: 'original-mix.mp3' }],
    });
    expect(manifest).toContainEqual({ filename: 'voice-stem.wav', kind: 'music', sha256: sha(stemBytes) });
    expect(manifest).toContainEqual({ filename: 'original-mix.mp3', kind: 'music', sha256: sha(originalBytes) });
  });

  it('dedups when the upload basename and the linked track point at the same file', async () => {
    const bytes = Buffer.from('shared');
    writeMusic('shared.mp3', bytes);
    vi.mocked(getTrack).mockResolvedValue({ id: 'trk-3', audioFilename: 'shared.mp3' });
    const manifest = await buildMusicVideoAssetManifest({
      trackId: 'trk-3', uploadedAudioFilename: 'shared.mp3', scenes: [],
    });
    const audio = manifest.filter((m) => m.kind === 'music');
    expect(audio).toHaveLength(1);
    expect(audio[0]).toEqual({ filename: 'shared.mp3', kind: 'music', sha256: sha(bytes) });
  });
});

describe('buildMusicVideoAssetManifest — scene takes + visual spec (#8965)', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-mv-takes-assets-'));
    vi.mocked(getTrack).mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  it('ships every take and moodboard reference a peer may select, not only the selected slot', async () => {
    for (const name of ['selected.png', 'candidate.png', 'mood.png', 'style.png', 'sequence.png']) writeImage(name, Buffer.from(name));
    writeVideo('clip-a.mp4', Buffer.from('a'));
    writeVideo('clip-b.mp4', Buffer.from('b'));
    const manifest = await buildMusicVideoAssetManifest({
      trackId: null,
      uploadedAudioFilename: null,
      styleReferences: [{ imageId: 'style.png', caption: 'silver grain' }, { imageId: '../escape.png' }],
      visualSpec: { references: [{ id: 'r1', imageId: 'mood.png' }, { id: 'r2', imageId: '../escape.png' }] },
      scenes: [{
        sceneId: 's1',
        referenceImageId: 'selected.png',
        photoSequence: { imageIds: ['selected.png', 'sequence.png'], intervalFrames: 6 },
        videoHistoryId: 'clip-a',
        takes: [
          { kind: 'image', assetId: 'selected.png' },
          { kind: 'image', assetId: 'candidate.png', status: 'rejected' },
          { kind: 'video', assetId: 'clip-b' },
          { kind: 'bogus', assetId: 'clip-a.mp4' },
        ],
      }],
    });
    const keys = manifest.map((m) => `${m.kind}:${m.filename}`).sort();
    expect(keys).toEqual([
      'image:candidate.png', 'image:mood.png', 'image:selected.png', 'image:sequence.png', 'image:style.png',
      'video:clip-a.mp4', 'video:clip-b.mp4',
    ]);
  });
});

describe('buildProjectAssetManifest — first-pass music bed (#1928)', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-cd-assets-'));
  });
  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  it('returns an empty manifest for a bare project (no image, no music bed)', async () => {
    const manifest = await buildProjectAssetManifest({ startingImageFile: null, musicBed: null });
    expect(manifest).toEqual([]);
  });

  it('bundles the music bed so a subscribed peer does not get a dangling reference', async () => {
    const bytes = Buffer.from('music-bed-bytes');
    writeMusic('music-gen-abc.wav', bytes);
    const manifest = await buildProjectAssetManifest({
      startingImageFile: null,
      musicBed: { filename: 'music-gen-abc.wav', durationSec: 12, engine: 'musicgen' },
    });
    expect(manifest).toEqual([{ filename: 'music-gen-abc.wav', kind: 'music', sha256: sha(bytes) }]);
  });

  it('skips a music bed whose file is absent on disk (never ships a null hash)', async () => {
    const manifest = await buildProjectAssetManifest({
      startingImageFile: null,
      musicBed: { filename: 'never-written.wav' },
    });
    expect(manifest).toEqual([]);
  });

  it('bundles both the starting image and the music bed together', async () => {
    const imageBytes = Buffer.from('starting-image-bytes');
    const musicBytes = Buffer.from('music-bed-bytes-2');
    writeImage('start.png', imageBytes);
    writeMusic('music-gen-def.wav', musicBytes);
    const manifest = await buildProjectAssetManifest({
      startingImageFile: 'start.png',
      musicBed: { filename: 'music-gen-def.wav' },
    });
    expect(manifest).toContainEqual({ filename: 'start.png', kind: 'image', sha256: sha(imageBytes) });
    expect(manifest).toContainEqual(expect.objectContaining({ filename: 'music-gen-def.wav', kind: 'music', sha256: sha(musicBytes) }));
    expect(manifest).toHaveLength(2);
  });

  it('bundles completed directive-plan image and video renders that have no collection channel (#4159)', async () => {
    const imageBytes = Buffer.from('directive-image');
    const videoBytes = Buffer.from('directive-video');
    writeImage('plan-image.png', imageBytes);
    writeVideo('plan-video.mp4', videoBytes);
    const manifest = await buildProjectAssetManifest({
      plan: {
        steps: [
          { toolName: 'media_enqueueImageJob', status: 'done', result: { jobId: 'plan-image' } },
          { toolName: 'media_enqueueVideoJob', status: 'done', result: { jobId: 'plan-video' } },
        ],
      },
    });
    expect(manifest).toContainEqual(expect.objectContaining({
      filename: 'plan-image.png', kind: 'image', sha256: sha(imageBytes),
    }));
    expect(manifest).toContainEqual({ filename: 'plan-video.mp4', kind: 'video', sha256: sha(videoBytes) });
  });

  it('ignores unfinished, non-render, missing, and duplicate directive-plan results', async () => {
    const imageBytes = Buffer.from('one-render');
    writeImage('done-image.png', imageBytes);
    const manifest = await buildProjectAssetManifest({
      plan: {
        steps: [
          { toolName: 'media_enqueueImageJob', status: 'done', result: { jobId: 'done-image' } },
          { toolName: 'media_enqueueImageJob', status: 'done', result: { jobId: 'done-image' } },
          { toolName: 'media_enqueueImageJob', status: 'done', result: { jobId: '   ' } },
          { toolName: 'media_enqueueImageJob', status: 'running', result: { jobId: 'still-running' } },
          { toolName: 'pipeline_createSeries', status: 'done', result: { jobId: 'not-media' } },
          { toolName: 'media_enqueueVideoJob', status: 'done', result: { jobId: 'missing-video' } },
        ],
      },
    });
    expect(manifest).toEqual([expect.objectContaining({
      filename: 'done-image.png', kind: 'image', sha256: sha(imageBytes),
    })]);
  });
});

describe('buildBoardAssetManifest — video items (#4188)', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-board-assets-'));
  });
  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  it('bundles a video item by its filename-as-ref mediaKey', async () => {
    const bytes = Buffer.from('video-bytes');
    writeVideo('upload-ab12cd34.mp4', bytes);
    const manifest = await buildBoardAssetManifest({
      items: [{ id: 'i1', type: 'video', mediaKey: 'video:upload-ab12cd34.mp4', imageUrl: null }],
    });
    expect(manifest).toContainEqual(expect.objectContaining({
      filename: 'upload-ab12cd34.mp4', kind: 'video', sha256: sha(bytes),
    }));
  });

  it('passes a non-mp4 extension through untouched (no `.mp4` guess)', async () => {
    const bytes = Buffer.from('webm-bytes');
    writeVideo('upload-ff00aa11.webm', bytes);
    const manifest = await buildBoardAssetManifest({
      items: [{ id: 'i1', type: 'video', mediaKey: 'video:upload-ff00aa11.webm', imageUrl: null }],
    });
    expect(manifest).toContainEqual(expect.objectContaining({
      filename: 'upload-ff00aa11.webm', kind: 'video', sha256: sha(bytes),
    }));
  });

  it('skips a video item whose bytes are missing, and never bundles the poster thumbnail', async () => {
    const manifest = await buildBoardAssetManifest({
      items: [
        { id: 'i1', type: 'video', mediaKey: 'video:never-written.mp4', imageUrl: '/data/video-thumbnails/never-written.jpg' },
        { id: 'i2', type: 'text', text: 'note' },
      ],
    });
    expect(manifest).toEqual([]);
  });

  it('still bundles image items alongside video items', async () => {
    const imageBytes = Buffer.from('img-bytes');
    const videoBytes = Buffer.from('vid-bytes');
    writeImage('render.png', imageBytes);
    writeVideo('clip.mp4', videoBytes);
    const manifest = await buildBoardAssetManifest({
      items: [
        { id: 'i1', type: 'image', mediaKey: 'image:render.png', imageUrl: null },
        { id: 'i2', type: 'video', mediaKey: 'video:clip.mp4', imageUrl: null },
      ],
    });
    expect(manifest).toContainEqual(expect.objectContaining({ filename: 'render.png', kind: 'image', sha256: sha(imageBytes) }));
    expect(manifest).toContainEqual(expect.objectContaining({ filename: 'clip.mp4', kind: 'video', sha256: sha(videoBytes) }));
    expect(manifest).toHaveLength(2);
  });

  it('bundles the canonical poster and dedups it against the same pinned file', async () => {
    const posterBytes = Buffer.from('poster-bytes');
    const otherBytes = Buffer.from('other-bytes');
    writeImage('poster.png', posterBytes);
    writeImage('other.png', otherBytes);
    const withPoster = await buildBoardAssetManifest({
      posterImageRef: 'poster.png',
      items: [{ id: 'i1', type: 'image', mediaKey: 'image:other.png', imageUrl: null }],
    });
    expect(withPoster).toContainEqual(expect.objectContaining({ filename: 'poster.png', kind: 'image', sha256: sha(posterBytes) }));
    expect(withPoster).toContainEqual(expect.objectContaining({ filename: 'other.png', kind: 'image', sha256: sha(otherBytes) }));
    const deduped = await buildBoardAssetManifest({
      posterImageRef: 'poster.png',
      items: [{ id: 'i1', type: 'image', mediaKey: 'image:poster.png', imageUrl: null }],
    });
    expect(deduped.filter((entry) => entry.filename === 'poster.png')).toHaveLength(1);
    const missing = await buildBoardAssetManifest({ posterImageRef: 'never-written.png', items: [] });
    expect(missing).toEqual([]);
  });
});

describe('buildFableLoomAssetManifest — scene renders', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-fableloom-assets-'));
  });
  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  it('bundles and deduplicates scene stills plus managed video-history clips', async () => {
    const imageBytes = Buffer.from('scene-image');
    const videoBytes = Buffer.from('scene-video');
    writeImage('scene.png', imageBytes);
    writeImage('anchor.png', imageBytes);
    writeVideo('video-1.mp4', videoBytes);

    const manifest = await buildFableLoomAssetManifest({
      episodes: [
        { nodes: [{ id: 'node-1', image: 'scene.png', videoHistoryId: 'video-1' }] },
        { nodes: [{ id: 'node-2', image: 'scene.png', videoHistoryId: 'video-1', visualCanon: { characterAppearances: [{ referenceImage: 'anchor.png' }] } }] },
      ],
    });

    expect(manifest).toContainEqual(expect.objectContaining({
      filename: 'scene.png', kind: 'image', sha256: sha(imageBytes),
    }));
    expect(manifest).toContainEqual({
      filename: 'video-1.mp4', kind: 'video', sha256: sha(videoBytes),
    });
    expect(manifest).toContainEqual(expect.objectContaining({ filename: 'anchor.png', kind: 'image' }));
    expect(manifest).toHaveLength(3);
  });

  it('includes typed playback assets — entry, hold loops, and transition exits (#6006)', async () => {
    const entryBytes = Buffer.from('entry-clip');
    const holdBytes = Buffer.from('hold-clip');
    const exitBytes = Buffer.from('exit-clip');
    writeVideo('entry-1.mp4', entryBytes);
    writeVideo('hold-1.mp4', holdBytes);
    writeVideo('exit-1.mp4', exitBytes);

    const manifest = await buildFableLoomAssetManifest({
      episodes: [{
        nodes: [{
          id: 'node-1',
          // No legacy node.videoHistoryId — only typed playbackAssets.
          playbackAssets: {
            entryVideoHistoryId: 'entry-1',
            holdLoopVideoHistoryIds: ['hold-1'],
            exitByTransition: { 'trans-1': 'exit-1' },
          },
        }],
      }],
    });

    expect(manifest).toContainEqual({ filename: 'entry-1.mp4', kind: 'video', sha256: sha(entryBytes) });
    expect(manifest).toContainEqual({ filename: 'hold-1.mp4', kind: 'video', sha256: sha(holdBytes) });
    expect(manifest).toContainEqual({ filename: 'exit-1.mp4', kind: 'video', sha256: sha(exitBytes) });
    expect(manifest).toHaveLength(3);
  });

  it('deduplicates a video id referenced by both node.videoHistoryId and playbackAssets', async () => {
    const videoBytes = Buffer.from('shared-clip');
    writeVideo('shared-1.mp4', videoBytes);

    const manifest = await buildFableLoomAssetManifest({
      episodes: [{
        nodes: [{
          id: 'node-1',
          videoHistoryId: 'shared-1',
          playbackAssets: { entryVideoHistoryId: 'shared-1', holdLoopVideoHistoryIds: ['shared-1'] },
        }],
      }],
    });

    expect(manifest).toEqual([{ filename: 'shared-1.mp4', kind: 'video', sha256: sha(videoBytes) }]);
  });
});

describe('pullMissingAssetsFromPeer — unsafe and incomplete downloads (#5230)', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-peer-pull-safety-'));
    peers.length = 0;
    peers.push({
      instanceId: 'peer-a',
      name: 'peer-a',
      address: '192.0.2.10',
      port: 5555,
    });
    assetWriteQueue.clear();
    inflightPulls.clear();
    vi.mocked(peerFetch).mockReset();
  });

  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  // Character avatars ride this path (#14077): a deleted image must stay
  // deleted, and a pulled one keeps its sidecar and records its supplier.
  it('releases a stalled asset pull and lets the next cycle fetch the same destination', async () => {
    const body = Buffer.from('complete audio');
    const entry = { filename: 'retry.mp3', kind: 'audio', sha256: sha(body) };
    let stream;
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { stream = controller; }, cancel }), {
      headers: { 'Content-Length': String(body.length) },
    });
    vi.mocked(peerFetch).mockResolvedValueOnce(response);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const pending = pullMissingAssetsFromPeer('peer-a', [entry]).then(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(response.body.locked).toBe(true));
      await vi.advanceTimersByTimeAsync(60000);
      expect(settled).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
      expect(inflightPulls.size).toBe(0);
      expect(listAssetFiles('audio')).toEqual([]);
      vi.mocked(peerFetch).mockResolvedValue(mkAssetResponse(body));
      await pullMissingAssetsFromPeer('peer-a', [entry]);
      expect(readFileSync(join(tempRoot, 'audio', entry.filename))).toEqual(body);
    } finally {
      stream.error(new Error('Synthetic stream cleanup'));
      await pending;
      vi.useRealTimers();
    }
  });

  it('does not fetch an image whose filename is tombstoned here', async () => {
    imageTombstones.set('avatar.png', Date.now());
    try {
      await pullMissingAssetsFromPeer('peer-a', [{ kind: 'image', filename: 'avatar.png' }]);
    } finally {
      imageTombstones.clear();
    }
    expect(peerFetch).not.toHaveBeenCalled();
    expect(listAssetFiles('images')).toEqual([]);
    expect(recordImageSupplier).not.toHaveBeenCalled();
  });

  it('pulls a missing image with its sidecar and records the peer as supplier', async () => {
    const png = Buffer.from('avatar-bytes');
    vi.mocked(peerFetch).mockResolvedValue(mkAssetResponse(png));
    vi.mocked(pullSidecarForImage).mockClear();
    vi.mocked(recordImageSupplier).mockClear();
    await pullMissingAssetsFromPeer('peer-a', [{ kind: 'image', filename: 'avatar.png' }]);
    expect(readFileSync(join(tempRoot, 'images', 'avatar.png'))).toEqual(png);
    expect(pullSidecarForImage).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'peer-a' }), expect.any(String), 'avatar.png');
    expect(recordImageSupplier).toHaveBeenCalledWith('avatar.png', 'peer-a');
  });

  it('discards bytes whose advertised sha256 does not match before replacing local assets', async () => {
    const original = Buffer.from('local audio');
    const wrong = Buffer.from('wrong downloaded audio');
    writeMusic('protected.mp3', original);
    vi.mocked(peerFetch).mockResolvedValue(mkAssetResponse(wrong));
    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer('peer-a', [
      { filename: 'protected.mp3', kind: 'music', sha256: sha(Buffer.from('advertised audio')) },
      { filename: 'absent.mp3', kind: 'music', sha256: sha(Buffer.from('advertised audio')) },
    ]));
    expect(readFileSync(join(tempRoot, 'music', 'protected.mp3'))).toEqual(original);
    expect(existsSync(join(tempRoot, 'music', 'absent.mp3'))).toBe(false);
    expect(arrivals).toEqual([]);
  });

  it('preserves an asset that arrives during a stale push download', async () => {
    const newer = Buffer.from('new local audio');
    const stale = Buffer.from('old remote audio');
    vi.mocked(peerFetch).mockImplementation(async () => {
      writeMusic('racing.mp3', newer);
      return mkAssetResponse(stale);
    });
    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer('peer-a', [
      { filename: 'racing.mp3', kind: 'music', sha256: sha(stale) },
    ], { includeMismatched: false }));
    expect(readFileSync(join(tempRoot, 'music', 'racing.mp3'))).toEqual(newer);
    expect(arrivals).toEqual([]);
  });

  it('rejects traversal-shaped filenames before fetching or touching disk', async () => {
    const unsafeNames = ['..', '../../secret.json', '/etc/passwd', 'folder\\secret.json'];

    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer(
      'peer-a',
      unsafeNames.map((filename) => ({ filename, kind: 'audio', sha256: 'unused' })),
    ));

    expect(peerFetch).not.toHaveBeenCalled();
    expect(arrivals).toEqual([]);
    expect(listAssetFiles('audio')).toEqual([]);
  });

  it('rejects unsupported extensions even when the pull worker is called directly', async () => {
    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer('peer-a', [
      { filename: 'peer.svg', kind: 'image', sha256: 'unused' },
      { filename: 'peer.html', kind: 'image', sha256: 'unused' },
    ]));
    expect(peerFetch).not.toHaveBeenCalled();
    expect(arrivals).toEqual([]);
    expect(listAssetFiles('images')).toEqual([]);
  });

  it('discards a truncated response without leaving destination or temporary files', async () => {
    const body = Buffer.from('partial');
    vi.mocked(peerFetch).mockResolvedValue(mkAssetResponse(body, body.length + 10));

    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer('peer-a', [
      { filename: 'truncated.mp3', kind: 'audio', sha256: sha(body) },
    ]));

    expect(peerFetch).toHaveBeenCalledTimes(1);
    expect(arrivals).toEqual([]);
    expect(listAssetFiles('audio')).toEqual([]);
  });

  it('cleans up when the response stream terminates before producing a body', async () => {
    vi.mocked(peerFetch).mockResolvedValue({
      ...mkAssetResponse(Buffer.alloc(0), 20),
      arrayBuffer: vi.fn(async () => { throw new Error('stream terminated early'); }),
    });

    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer('peer-a', [
      { filename: 'dropped.mp3', kind: 'audio', sha256: 'unused' },
    ]));

    expect(arrivals).toEqual([]);
    expect(listAssetFiles('audio')).toEqual([]);

    const retryBody = Buffer.from('complete retry');
    vi.mocked(peerFetch).mockResolvedValue(mkAssetResponse(retryBody));
    await pullMissingAssetsFromPeer('peer-a', [
      { filename: 'dropped.mp3', kind: 'audio', sha256: sha(retryBody) },
    ]);

    expect(peerFetch).toHaveBeenCalledTimes(2);
    expect(listAssetFiles('audio')).toEqual(['dropped.mp3']);
  });

  it('rejects a zero-byte asset without registering or writing it', async () => {
    vi.mocked(peerFetch).mockResolvedValue(mkAssetResponse(Buffer.alloc(0)));

    const arrivals = await captureAssetArrivals(() => pullMissingAssetsFromPeer('peer-a', [
      { filename: 'empty.mp3', kind: 'audio', sha256: sha(Buffer.alloc(0)) },
    ]));

    expect(peerFetch).toHaveBeenCalledTimes(1);
    expect(arrivals).toEqual([]);
    expect(listAssetFiles('audio')).toEqual([]);
  });

  it('coalesces concurrent same-peer pulls for one asset into one HTTP request', async () => {
    const body = Buffer.from('single-flight');
    let markFetchStarted;
    let releaseFetch;
    const fetchStarted = new Promise((resolve) => { markFetchStarted = resolve; });
    const fetchRelease = new Promise((resolve) => { releaseFetch = resolve; });
    vi.mocked(peerFetch).mockImplementation(async () => {
      markFetchStarted();
      await fetchRelease;
      return mkAssetResponse(body);
    });
    const entry = { filename: 'shared.mp3', kind: 'audio', sha256: sha(body) };

    const first = pullMissingAssetsFromPeer('peer-a', [entry]);
    await fetchStarted;
    const second = pullMissingAssetsFromPeer('peer-a', [entry]);
    releaseFetch();
    await Promise.all([first, second]);

    expect(peerFetch).toHaveBeenCalledTimes(1);
    expect(listAssetFiles('audio')).toEqual(['shared.mp3']);
  });
});

// bootRoot is the module-scope placeholder mkdtemp'd before any hook runs
// (needed so the mocked PATHS.data resolves before the dynamic import below
// evaluates) — once the first describe block's beforeEach reassigns
// `tempRoot`, nothing else references it. Remove it once here (#9032).
afterAll(() => {
  rmSync(bootRoot, { recursive: true, force: true });
});
