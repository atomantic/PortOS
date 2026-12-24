import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

// Gallery pictures live under a temp data root; the music-video project store is replaced by fixed reference lists.
// The gallery resolver reads PATHS from paths.js directly, so the re-rooting goes at the source.
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-hosted-lane-') }));
afterAll(cleanupTempDataRoots);
vi.mock('../musicVideo/clipCastReferences.js', () => ({
  musicVideoClipCastReferences: vi.fn(async () => []),
  musicVideoClipReferences: vi.fn(async () => []),
}));
vi.mock('../musicVideo/projects/projects.js', () => ({ getProject: vi.fn(async () => null) }));

const { hostedLaneParams } = await import('./hostedLaneParams.js');
const { PATHS } = await import('../../lib/fileUtils.js');
const { resolveGalleryImage } = await import('../../lib/pathSafety.js');
const { musicVideoClipCastReferences, musicVideoClipReferences } = await import('../musicVideo/clipCastReferences.js');
const { HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel } = await import('../../lib/higgsfieldVideoModels.js');
const { GROK_CLIP_REFERENCE_LIMIT } = await import('../../lib/grokVideoClip.js');
const { VIDEO_GEN_MODE } = await import('./modes.js');

const musicVideo = { projectId: 'project-1', sceneId: 'scene-1' };
const noContinuity = { chips: [] };
const hero = (...referenceImages) => ({ chips: [{ referenceImages }] });
const refs = (count, prefix) => Array.from({ length: count }, (_, i) => ({ path: `/example/${prefix}-${i}.png`, label: `${prefix}-${i}.png` }));
const hosted = { buildParams: () => ({ modelId: 'example-model' }) };

// A Music Video shot with a source frame: the lane sends its cast sheets or clip references beside the frame.
const lane = ({ backend, body = {}, prepared = {}, continuity = noContinuity }) => hostedLaneParams({
  body: { prompt: 'a dancer turns', musicVideo, ...body },
  prepared: { sourceImagePath: join(PATHS.images, 'frame.png'), uploadedTempPath: join(PATHS.images, 'frame.png'), castReferences: [], referenceImagePaths: [], ...prepared },
  backend, hosted, performanceParams: undefined, continuity,
});

beforeEach(() => {
  mkdirSync(PATHS.images, { recursive: true });
  writeFileSync(join(PATHS.images, 'frame.png'), 'png');
  writeFileSync(join(PATHS.images, 'hero.png'), 'png');
  musicVideoClipCastReferences.mockResolvedValue([]);
  musicVideoClipReferences.mockResolvedValue([]);
});

describe('continuity characters on cast-sheet clips', () => {
  // Uniquely catches a Grok or Gemini clip that leaves the continuity character out of its references.
  it.each([VIDEO_GEN_MODE.GROK, VIDEO_GEN_MODE.GEMINI])('adds the continuity character picture to a %s clip', async (backend) => {
    const { references } = await lane({ backend, continuity: hero('hero.png') });
    expect(references).toEqual([{ path: resolveGalleryImage('hero.png'), label: 'hero.png' }]);
  });

  // Uniquely catches a clip that is paid for while a continuity character picture is missing from the gallery.
  it('refuses a Grok clip whose continuity character picture is missing', async () => {
    await expect(lane({ backend: VIDEO_GEN_MODE.GROK, continuity: hero('gone.png') }))
      .rejects.toMatchObject({ code: 'REFERENCE_IMAGE_NOT_FOUND' });
  });

  // Uniquely catches a paid Music Video clip that drops the continuity character from its references.
  it('adds the continuity character picture to a paid Music Video clip', async () => {
    const { params } = await lane({ backend: VIDEO_GEN_MODE.HIGGSFIELD, continuity: hero('hero.png') });
    expect(params.referenceImagePaths).toEqual([resolveGalleryImage('hero.png')]);
    expect(params.clipReferenceLabels).toEqual([{ label: 'hero.png' }]);
  });

  // Uniquely catches a paid Music Video clip that is queued with a continuity character picture missing from the gallery.
  it('refuses a paid Music Video clip whose continuity character picture is missing', async () => {
    await expect(lane({ backend: VIDEO_GEN_MODE.HIGGSFIELD, continuity: hero('gone.png') }))
      .rejects.toMatchObject({ code: 'REFERENCE_IMAGE_NOT_FOUND' });
  });
});

describe('picture limits before a job is queued', () => {
  // Uniquely catches a Grok clip sent with more cast sheets than the model takes.
  it('refuses more Grok cast references than the clip can carry', async () => {
    musicVideoClipCastReferences.mockResolvedValue(refs(GROK_CLIP_REFERENCE_LIMIT + 1, 'cast'));
    await expect(lane({ backend: VIDEO_GEN_MODE.GROK })).rejects.toMatchObject({ status: 400, code: 'VIDEO_REFERENCE_IMAGES_TOO_MANY' });
  });

  // Uniquely catches a Gemini clip sent with more cast sheets than the clip can carry.
  it('refuses more Gemini cast references than the clip can carry', async () => {
    musicVideoClipReferences.mockResolvedValue(refs(50, 'cast'));
    await expect(lane({ backend: VIDEO_GEN_MODE.GEMINI })).rejects.toMatchObject({ status: 400, code: 'VIDEO_REFERENCE_IMAGES_TOO_MANY' });
  });

  // Uniquely catches a Higgsfield request whose reference pictures exceed the model's limit and would be queued anyway.
  it('refuses a Higgsfield request with more reference pictures than its model takes', async () => {
    const limit = getHiggsfieldVideoModel(HIGGSFIELD_DEFAULT_VIDEO_MODEL).maxReferenceImages;
    musicVideoClipReferences.mockResolvedValue(refs(limit + 1, 'ref'));
    await expect(lane({ backend: VIDEO_GEN_MODE.HIGGSFIELD })).rejects.toMatchObject({ code: 'HIGGSFIELD_VIDEO_INPUT_INVALID' });
  });
});
