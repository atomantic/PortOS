// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { request } from './apiCore.js';
import { buildMusicVideoPublishKit, createMusicVideoFilmCopy, markMusicVideoPoolAssets, previewMusicVideoFilmCopy, selectMusicVideoSceneTake } from './apiMusicVideo.js';

vi.mock('./apiCore.js', () => ({ request: vi.fn() }));

// These guards must cross the JSON boundary, rather than becoming ignored fetch options.
it('serializes conditional Undo guards while preserving unguarded take calls', async () => {
  await markMusicVideoPoolAssets('video', [{ kind: 'image', assetId: 'frame.png' }], null, { expectedMark: 'bad', silent: true });
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ items: [{ kind: 'image', assetId: 'frame.png' }], mark: null, expectedMark: 'bad' });
  expect(request.mock.calls[0][1]).not.toHaveProperty('expectedMark');
  await selectMusicVideoSceneTake('video', 'scene', 'take', { expectedSelectedAssetId: null, silent: true });
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ expectedSelectedAssetId: null });
  expect(request.mock.calls[1][1]).not.toHaveProperty('expectedSelectedAssetId');
  await selectMusicVideoSceneTake('video', 'scene', 'take', { silent: true });
  expect(request.mock.calls[2][1]).not.toHaveProperty('body');
});

it('serializes vertical frame options in buildMusicVideoPublishKit body', async () => {
  request.mockClear();
  const vertical = { mode: 'framed', span: 'full', theme: 'cinema-matte', title: 'Example', showLyrics: true };
  await buildMusicVideoPublishKit('mv-1', { loudnessPreset: 'as-mixed', vertical, silent: true });
  expect(request).toHaveBeenCalledWith('/music-video/mv-1/publish-kit/build', expect.objectContaining({ method: 'POST', silent: true }));
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ loudnessPreset: 'as-mixed', vertical });
  expect(request.mock.calls[0][1]).not.toHaveProperty('vertical');
});

it('previews a Film copy without writing and sends only the reviewed revision to create it', async () => {
  request.mockClear();
  const signal = new AbortController().signal;
  await previewMusicVideoFilmCopy('mv/1', { silent: true, signal });
  await createMusicVideoFilmCopy('mv/1', 'revision-a', { silent: true });
  expect(request.mock.calls).toEqual([
    ['/music-video/mv%2F1/film-copy', { silent: true, signal }],
    ['/music-video/mv%2F1/film-copy', { method: 'POST', body: JSON.stringify({ revision: 'revision-a' }), silent: true }],
  ]);
});
