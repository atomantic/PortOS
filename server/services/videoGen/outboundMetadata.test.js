/**
 * Real-media outbound metadata stripping tests (#22005).
 *
 * Uses real ffmpeg + sharp to verify that GPS/EXIF/XMP on images, QuickTime/MP4
 * tags on videos, and ID3/RIFF tags on audio are absent from every outbound
 * cloud upload payload (Gemini Web video, fal.ai video/audio/upscale/erase,
 * and Music Video performance audio slices) while local originals remain untouched.
 */
import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-video-outbound-meta-'),
}));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, ensureDir: vi.fn(async (dir) => mkdir(dir, { recursive: true })) };
});

const mocks = vi.hoisted(() => ({
  renderOnGeminiWeb: vi.fn(),
  getSettings: vi.fn(),
  hostFalDataUri: vi.fn(),
  submitFalRequest: vi.fn(),
  awaitFalCompletion: vi.fn(),
  readCompletedFalResult: vi.fn(),
  cancelFalRequest: vi.fn(),
  finalizeUpscaleOutput: vi.fn(),
  finalizeEraseOutput: vi.fn(),
  getProject: vi.fn(),
}));

vi.mock('./geminiWebDriver.js', async (importOriginal) => ({
  ...(await importOriginal()),
  renderOnGeminiWeb: mocks.renderOnGeminiWeb,
  closeGeminiWebSession: vi.fn(async () => {}),
}));
vi.mock('../settings.js', () => ({ getSettings: mocks.getSettings }));
vi.mock('../falQueue.js', async (importOriginal) => ({
  ...(await importOriginal()),
  hostFalDataUri: mocks.hostFalDataUri,
  submitFalRequest: mocks.submitFalRequest,
  awaitFalCompletion: mocks.awaitFalCompletion,
  readCompletedFalResult: mocks.readCompletedFalResult,
  cancelFalRequest: mocks.cancelFalRequest,
}));
vi.mock('./upscaleFfmpeg.js', () => ({ finalizeUpscaleOutput: mocks.finalizeUpscaleOutput }));
vi.mock('./eraseFfmpeg.js', async (importOriginal) => ({
  ...(await importOriginal()),
  finalizeEraseOutput: mocks.finalizeEraseOutput,
}));
vi.mock('../musicVideo/projects/projects.js', () => ({
  getProject: mocks.getProject,
  listProjects: vi.fn(async () => []),
  mutateProjectRecord: vi.fn(),
  updateProject: vi.fn(),
}));
vi.mock('../tracks/index.js', () => ({ getTrack: vi.fn(async () => null) }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { findFfmpeg } = await import('../../lib/ffmpeg.js');
const gemini = await import('./geminiWeb.js');
const fal = await import('./fal.js');
const { runVideoUpscale } = await import('./falUpscaleJob.js');
const { runVideoErase } = await import('./falEraseJob.js');
const { preparePerformanceShot } = await import('../musicVideo/performanceShot.js');
const { videoGenEvents } = await import('./events.js');
const { mutateVideoHistory } = await import('./history.js');

const ffmpeg = await findFfmpeg();

const waitForTerminal = (jobId) => new Promise((resolve) => {
  for (const type of ['completed', 'failed']) {
    videoGenEvents.on(type, (event) => {
      if (event.generationId === jobId) resolve({ type, ...event });
    });
  }
});

const decodeDataUri = (uri) => Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64');

function writeTaggedMp4(outPath, durationSec = 4.0, size = '64x64') {
  execFileSync(ffmpeg, [
    '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=navy:s=${size}:d=${durationSec}:r=24`,
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSec}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    '-c:a', 'aac',
    '-movflags', '+use_metadata_tags',
    '-metadata', 'location=+37.7749-122.4194/',
    '-metadata', 'com.apple.quicktime.make=SecretPhoneMake',
    '-metadata', 'com.apple.quicktime.model=SecretPhoneModel',
    '-metadata', 'artist=SecretVideoAuthor',
    '-metadata', 'comment=PrivateVideoNote',
    '-y', outPath,
  ]);
}

function writeTaggedWav(outPath, durationSec = 6.0) {
  execFileSync(ffmpeg, [
    '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationSec}`,
    '-c:a', 'pcm_s16le', '-ar', '48000',
    '-metadata', 'artist=SecretAudioArtist',
    '-metadata', 'title=PrivateSongTitle',
    '-metadata', 'comment=SensitiveAudioTag',
    '-y', outPath,
  ]);
}

async function writeTaggedJpeg(outPath) {
  const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>SecretImageCreator</dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>';
  await sharp({ create: { width: 128, height: 128, channels: 3, background: '#204080' } })
    .withExif({ IFD0: { Make: 'SecretCameraMake', Model: 'SecretCameraModel' }, IFD3: { GPSLatitudeRef: 'N' } })
    .withXmp(xmp)
    .jpeg()
    .toFile(outPath);
}

const assertNoVideoSecrets = (buf) => {
  expect(buf.includes(Buffer.from('SecretPhoneMake'))).toBe(false);
  expect(buf.includes(Buffer.from('SecretPhoneModel'))).toBe(false);
  expect(buf.includes(Buffer.from('SecretVideoAuthor'))).toBe(false);
  expect(buf.includes(Buffer.from('PrivateVideoNote'))).toBe(false);
  expect(buf.includes(Buffer.from('37.7749'))).toBe(false);
};

const assertNoAudioSecrets = (buf) => {
  expect(buf.includes(Buffer.from('SecretAudioArtist'))).toBe(false);
  expect(buf.includes(Buffer.from('PrivateSongTitle'))).toBe(false);
  expect(buf.includes(Buffer.from('SensitiveAudioTag'))).toBe(false);
};

beforeEach(async () => {
  vi.clearAllMocks();
  videoGenEvents.removeAllListeners();
  await rm(PATHS.data, { recursive: true, force: true });
  for (const dir of [PATHS.data, PATHS.videos, PATHS.videoThumbnails, PATHS.uploads, PATHS.images, PATHS.imageRefs, PATHS.music]) {
    await mkdir(dir, { recursive: true });
  }
  mocks.getSettings.mockResolvedValue({ videoGen: { fal: { apiKey: 'fal-test-key' } } });
});

afterAll(() => cleanupTempDataRoots());

describe.skipIf(!ffmpeg)('outbound cloud media metadata stripping (#22005)', () => {
  it('strips video container tags and image EXIF/XMP/filenames before Gemini Web upload', async () => {
    const clipPath = join(PATHS.videos, 'private-family-clip.mp4');
    const refPath = join(PATHS.images, 'private-portrait.jpg');
    writeTaggedMp4(clipPath, 0.5);
    await writeTaggedJpeg(refPath);
    const originalClip = await readFile(clipPath);
    const originalImage = await readFile(refPath);
    await mutateVideoHistory((h) => [...h, { id: 'src-clip-1', filename: 'private-family-clip.mp4' }], { stampOrigin: false });

    let capturedFiles = [];
    let capturedClipBytes = null;
    let capturedImageBytes = null;
    let capturedDirMode = null;
    let capturedClipMode = null;
    let capturedImageMode = null;
    mocks.renderOnGeminiWeb.mockImplementation(async ({ files, outputPath }) => {
      capturedFiles = files;
      capturedClipBytes = await readFile(files[0]);
      capturedImageBytes = await readFile(files[1]);
      if (process.platform !== 'win32') {
        capturedDirMode = (await stat(dirname(files[0]))).mode & 0o777;
        capturedClipMode = (await stat(files[0])).mode & 0o777;
        capturedImageMode = (await stat(files[1])).mode & 0o777;
      }
      await writeFile(outputPath, originalClip);
      return { chatUrl: 'https://gemini.google.com/app/example' };
    });

    const done = waitForTerminal('gemini-meta-1');
    await gemini.generateVideo({
      jobId: 'gemini-meta-1',
      prompt: 'Keep the camera steady',
      sourceVideoPath: clipPath,
      refinement: { sourceId: 'src-clip-1', sourceFilename: 'private-family-clip.mp4' },
      castReferences: [{ path: refPath, label: 'Hero' }],
    });
    expect((await done).type).toBe('completed');

    expect(capturedFiles.map((p) => basename(p))).toEqual(['input-clip.mp4', 'input-1.jpg']);
    assertNoVideoSecrets(capturedClipBytes);
    expect(capturedImageBytes.includes(Buffer.from('SecretCameraMake'))).toBe(false);
    expect(capturedImageBytes.includes(Buffer.from('SecretImageCreator'))).toBe(false);
    const strippedImageMeta = await sharp(capturedImageBytes).metadata();
    expect(strippedImageMeta.exif).toBeUndefined();
    expect(strippedImageMeta.xmp).toBeUndefined();
    if (process.platform !== 'win32') {
      expect(capturedDirMode).toBe(0o700);
      expect(capturedClipMode).toBe(0o600);
      expect(capturedImageMode).toBe(0o600);
    }
    await expect(access(dirname(capturedFiles[0]))).rejects.toThrow();
    expect(await readFile(clipPath)).toEqual(originalClip);
    expect(await readFile(refPath)).toEqual(originalImage);
  });

  it('strips RIFF tags from fal.ai audio uploads while leaving the local audio file intact', async () => {
    const audioPath = join(PATHS.music, 'private-voice.wav');
    const framePath = join(PATHS.images, 'start-frame.jpg');
    writeTaggedWav(audioPath, 1.0);
    await writeTaggedJpeg(framePath);
    const originalAudio = await readFile(audioPath);
    expect(originalAudio.includes(Buffer.from('SecretAudioArtist'))).toBe(true);

    let submittedBody = null;
    mocks.submitFalRequest.mockImplementation(async ({ body }) => {
      submittedBody = body;
      return { request_id: 'req-1', status_url: 'https://queue.fal.run/s', response_url: 'https://queue.fal.run/r' };
    });
    mocks.awaitFalCompletion.mockResolvedValue({ outcome: 'failed', reason: 'test-stop' });

    const done = waitForTerminal('fal-audio-meta-1');
    await fal.generateVideo({
      jobId: 'fal-audio-meta-1',
      apiKey: 'fal-test-key',
      modelId: 'fal-ai/kling-video/v1/pro/lip-sync',
      sourceImagePath: framePath,
      audioFilePath: audioPath,
    });
    await done;

    expect(submittedBody?.audio_url).toMatch(/^data:audio\/wav;base64,/);
    const outboundAudio = decodeDataUri(submittedBody.audio_url);
    assertNoAudioSecrets(outboundAudio);
    expect(await readFile(audioPath)).toEqual(originalAudio);
  });

  it('strips QuickTime/MP4 metadata from fal.ai clip refinement uploads while preserving the original', async () => {
    const clipPath = join(PATHS.videos, 'refine-source.mp4');
    writeTaggedMp4(clipPath, 4.0, '720x720');
    const originalClip = await readFile(clipPath);
    await mutateVideoHistory((h) => [...h, { id: 'fal-refine-src', filename: 'refine-source.mp4' }], { stampOrigin: false });

    const hostedPayloads = [];
    mocks.hostFalDataUri.mockImplementation(async ({ dataUri, fileName }) => {
      hostedPayloads.push({ fileName, bytes: decodeDataUri(dataUri) });
      return `https://fal.media/${fileName}.mp4`;
    });
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'req-refine',
      status_url: 'https://queue.fal.run/s',
      response_url: 'https://queue.fal.run/r',
    });
    mocks.awaitFalCompletion.mockResolvedValue({ outcome: 'failed', reason: 'test-stop' });

    const done = waitForTerminal('fal-refine-meta-1');
    await fal.generateVideo({
      jobId: 'fal-refine-meta-1',
      apiKey: 'fal-test-key',
      modelId: 'fal-ai/kling-video/o3/pro/video-to-video/edit',
      prompt: 'Add soft rain',
      sourceVideoPath: clipPath,
      refinement: { sourceId: 'fal-refine-src', sourceFilename: 'refine-source.mp4' },
    });
    await done;

    expect(hostedPayloads).toHaveLength(1);
    assertNoVideoSecrets(hostedPayloads[0].bytes);
    expect(await readFile(clipPath)).toEqual(originalClip);
  });

  it('strips QuickTime/MP4 metadata from fal.ai extend uploads while preserving the original', async () => {
    const clipPath = join(PATHS.videos, 'extend-source.mp4');
    writeTaggedMp4(clipPath, 2.0, '1280x720');
    const originalClip = await readFile(clipPath);

    const hostedPayloads = [];
    mocks.hostFalDataUri.mockImplementation(async ({ dataUri, fileName }) => {
      hostedPayloads.push({ fileName, bytes: decodeDataUri(dataUri) });
      return `https://fal.media/${fileName}.mp4`;
    });
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'req-extend',
      status_url: 'https://queue.fal.run/s',
      response_url: 'https://queue.fal.run/r',
    });
    mocks.awaitFalCompletion.mockResolvedValue({ outcome: 'failed', reason: 'test-stop' });

    const done = waitForTerminal('fal-extend-meta-1');
    await fal.generateVideo({
      jobId: 'fal-extend-meta-1',
      apiKey: 'fal-test-key',
      modelId: 'fal-ai/veo3.1/fast/extend-video',
      prompt: 'Continue the camera pan',
      sourceVideoPath: clipPath,
    });
    await done;

    expect(hostedPayloads).toHaveLength(1);
    assertNoVideoSecrets(hostedPayloads[0].bytes);
    expect(await readFile(clipPath)).toEqual(originalClip);
  });

  it('strips QuickTime/MP4 metadata before fal.ai SeedVR2 upscale upload', async () => {
    const sourceId = '11111111-2222-4333-8444-555555555555';
    const clipPath = join(PATHS.videos, `${sourceId}.mp4`);
    writeTaggedMp4(clipPath, 0.5);
    const originalClip = await readFile(clipPath);
    await mutateVideoHistory((h) => [...h, { id: sourceId, filename: `${sourceId}.mp4`, width: 64, height: 64, fps: 24 }], { stampOrigin: false });

    let uploadedBytes = null;
    mocks.hostFalDataUri.mockImplementation(async ({ dataUri }) => {
      uploadedBytes = decodeDataUri(dataUri);
      return 'https://fal.media/upscale-src.mp4';
    });
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'req-up',
      status_url: 'https://queue.fal.run/s',
      response_url: 'https://queue.fal.run/r',
    });
    mocks.awaitFalCompletion.mockResolvedValue({ outcome: 'failed', reason: 'test-stop' });

    await runVideoUpscale({ jobId: 'upscale-meta-1', historyId: sourceId, targetResolution: '1080p' });

    expect(uploadedBytes).toBeInstanceOf(Buffer);
    assertNoVideoSecrets(uploadedBytes);
    expect(await readFile(clipPath)).toEqual(originalClip);
  });

  it('strips QuickTime/MP4 metadata before fal.ai full-clip erase upload', async () => {
    const sourceId = '22222222-3333-4444-8555-666666666666';
    const clipPath = join(PATHS.videos, `${sourceId}.mp4`);
    writeTaggedMp4(clipPath, 1.0);
    const originalClip = await readFile(clipPath);
    await mutateVideoHistory((h) => [...h, { id: sourceId, filename: `${sourceId}.mp4`, width: 64, height: 64, fps: 24 }], { stampOrigin: false });

    let uploadedBytes = null;
    mocks.hostFalDataUri.mockImplementation(async ({ dataUri }) => {
      uploadedBytes = decodeDataUri(dataUri);
      return 'https://fal.media/erase-src.mp4';
    });
    mocks.submitFalRequest.mockResolvedValue({
      request_id: 'req-erase',
      status_url: 'https://queue.fal.run/s',
      response_url: 'https://queue.fal.run/r',
    });
    mocks.awaitFalCompletion.mockResolvedValue({ outcome: 'failed', reason: 'test-stop' });

    await runVideoErase({
      jobId: 'erase-meta-1',
      historyId: sourceId,
      eraseMethod: 'fal-void',
      maskPrompt: 'microphone',
    });

    expect(uploadedBytes).toBeInstanceOf(Buffer);
    assertNoVideoSecrets(uploadedBytes);
    expect(await readFile(clipPath)).toEqual(originalClip);
  });

  it('strips RIFF INFO tags when slicing a Music Video performance song window', async () => {
    const masterPath = join(PATHS.music, 'tagged-song.wav');
    writeTaggedWav(masterPath, 12.0);
    const originalMaster = await readFile(masterPath);
    expect(originalMaster.includes(Buffer.from('SecretAudioArtist'))).toBe(true);

    mocks.getProject.mockResolvedValue({
      id: 'mv-meta-1',
      uploadedAudioFilename: 'tagged-song.wav',
      lyricCues: [],
      scenes: [{
        sceneId: 'mvs-1',
        order: 0,
        shotMode: 'performance',
        startSec: 2,
        endSec: 6,
        prompt: 'singer at mic',
        referenceImageId: 'frame.png',
        takes: [],
      }],
    });

    const prepared = await preparePerformanceShot({
      musicVideo: { projectId: 'mv-meta-1', sceneId: 'mvs-1' },
      backend: 'fal',
      sourceImagePath: join(PATHS.images, 'frame.png'),
      mode: 'image',
    });
    expect(prepared?.audioFilePath).toBeTruthy();
    const slicedBytes = await readFile(prepared.audioFilePath);
    assertNoAudioSecrets(slicedBytes);
    expect(await readFile(masterPath)).toEqual(originalMaster);
  });
});
