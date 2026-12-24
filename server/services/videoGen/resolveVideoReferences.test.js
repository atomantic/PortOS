import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-video-references-' });
const images = join(tempRoot, 'images');
const videos = join(tempRoot, 'videos');

vi.mock('../../lib/paths.js', async (importOriginal) => makeProxy(await importOriginal()));
vi.mock('./history.js', () => ({ loadHistory: vi.fn() }));
vi.mock('../musicVideo/clipCastReferences.js', () => ({
  musicVideoClipReferences: vi.fn(),
  musicVideoLocalReferencePaths: vi.fn(),
}));

const { resolveReferenceInputs } = await import('./resolveVideoReferences.js');
const { loadHistory } = await import('./history.js');
const { musicVideoClipReferences, musicVideoLocalReferencePaths } = await import('../musicVideo/clipCastReferences.js');
const opening = join(images, 'opening.png');
const ending = join(images, 'ending.png');
const stagedVoice = join(tempRoot, 'staged-voice.wav');
const model = { maxReferenceImages: 3, maxReferenceVideos: 2, maxReferenceAudios: 2, maxReferenceTotal: 5 };

beforeAll(async () => {
  await Promise.all([mkdir(images, { recursive: true }), mkdir(videos, { recursive: true })]);
  await Promise.all([
    opening, ending, join(videos, 'first.mp4'), join(videos, 'second.mp4'),
  ].map((file) => writeFile(file, 'fixture')));
});

beforeEach(() => {
  vi.resetAllMocks();
  loadHistory.mockResolvedValue([
    { id: 'first', filename: 'first.mp4' }, { id: 'second', filename: 'second.mp4' }, { id: 'missing', filename: 'missing.mp4' },
  ]);
});

afterAll(cleanup);

function resolve(body, options = {}) {
  return resolveReferenceInputs({ body, uploads: {}, effectiveModel: model, extraUploadedTempPaths: [], ...options });
}

it('keeps reference ordering, stages voice inputs, and reuses history across extend, IC and standard inputs', async () => {
  const voice = { path: join(tempRoot, 'voice.wav') };
  const extraUploadedTempPaths = [];
  const stageUploadDurable = vi.fn().mockResolvedValue(stagedVoice);
  const resolved = await resolve({
    extendFromVideoId: 'first', icReferenceVideoIds: ['second'], referenceVideoIds: ['second', 'first'],
    referenceImageFiles: ['ending.png'],
  }, {
    icSpec: { referenceKind: 'video' }, uploads: { referenceAudio1: voice }, sourceImagePath: opening,
    extraUploadedTempPaths, stageUploadDurable,
  });
  expect(resolved).toEqual({
    resolvedKeyframes: null, extendFromVideoPath: join(videos, 'first.mp4'), icReferencePaths: [join(videos, 'second.mp4')],
    referenceImagePaths: [ending], referenceVideoPaths: [join(videos, 'second.mp4'), join(videos, 'first.mp4')],
    referenceAudioPaths: [stagedVoice],
  });
  expect(loadHistory).toHaveBeenCalledOnce();
  expect(stageUploadDurable).toHaveBeenCalledExactlyOnceWith(voice, 'ref-audio');
  expect(extraUploadedTempPaths).toEqual([stagedVoice]);
});

it('auto-selects FFLF and resolves image anchors without reading history', async () => {
  const body = { keyframes: [{ file: 'opening.png', index: 0 }, { file: 'ending.png', index: 120 }] };
  const result = await resolve(body);
  expect(body.mode).toBe('fflf');
  expect(result.resolvedKeyframes).toEqual([{ path: opening, index: 0 }, { path: ending, index: 120 }]);
  expect(loadHistory).not.toHaveBeenCalled();
});

it.each([
  [{ keyframes: [{ file: 'opening.png', index: 0 }, { file: 'absent.png', index: 120 }] }, 'KEYFRAME_GALLERY_MISS', 400],
  [{ referenceImageFiles: ['absent.png'] }, 'VIDEO_REFERENCE_IMAGE_GALLERY_MISS', 400],
  [{ extendFromVideoId: 'unknown' }, 'EXTEND_SOURCE_NOT_FOUND', 404],
  [{ referenceVideoIds: ['missing'] }, 'VIDEO_REFERENCE_CLIP_FILE_MISSING', 404],
  [{ referenceVideoIds: ['first'], chunks: 2 }, 'VIDEO_REFERENCE_CHUNKS_CONFLICT', 400],
])('refuses %j with %s', async (body, code, status) => {
  await expect(resolve(body)).rejects.toMatchObject({ code, status });
});

it('refuses unsupported voice inputs before staging files', async () => {
  const stageUploadDurable = vi.fn();
  await expect(resolve({}, {
    effectiveModel: {}, uploads: { referenceAudio0: { path: join(tempRoot, 'voice.wav') } }, stageUploadDurable,
  })).rejects.toMatchObject({ code: 'VIDEO_REFERENCE_AUDIO_UNSUPPORTED', status: 400 });
  expect(stageUploadDurable).not.toHaveBeenCalled();
});

it('fills spare first-image capacity with cast sheets only when the caller supplied no extra references', async () => {
  const musicVideo = { sceneId: 'scene-1' };
  musicVideoLocalReferencePaths.mockResolvedValue([ending]);

  const withCast = await resolve({ musicVideo }, {
    sourceImagePath: opening, effectiveModel: { ...model, maxReferenceTotal: 2 },
  });
  expect(withCast.referenceImagePaths).toEqual([ending]);
  expect(musicVideoLocalReferencePaths).toHaveBeenCalledExactlyOnceWith(musicVideo, 1, { excludePath: opening });

  const explicit = await resolve({ musicVideo, referenceVideoIds: ['first'] }, { sourceImagePath: opening });
  expect(explicit.referenceImagePaths).toBeNull();
  expect(explicit.referenceVideoPaths).toEqual([join(videos, 'first.mp4')]);
  expect(musicVideoLocalReferencePaths).toHaveBeenCalledOnce();
});

it('requires revised IC cast selections to be reviewed before enqueueing', async () => {
  const musicVideo = { sceneId: 'scene-1' };
  const icSpec = { referenceKind: 'image', mode: 'ic-ingredients-25', maxReferences: 2 };
  musicVideoClipReferences.mockResolvedValue([{ path: ending }]);

  const body = { musicVideo, sourceImageFile: 'opening.png', icReferenceImageFiles: ['opening.png'] };
  await expect(resolve(body, { icSpec })).rejects.toMatchObject({
    code: 'MUSIC_VIDEO_CLIP_REFERENCES_CHANGED', status: 409,
  });
  expect(musicVideoClipReferences).toHaveBeenCalledWith(musicVideo, 2, { excludePath: opening });

  const approved = await resolve({ ...body, icReferenceImageFiles: ['ending.png'] }, { icSpec });
  expect(approved.icReferencePaths).toEqual([ending]);
});
