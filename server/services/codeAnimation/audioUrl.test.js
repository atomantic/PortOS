import { afterAll, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lazyTempDataRoot, makePathsProxy, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
vi.mock('../../lib/paths.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('code-animation-audio-url-') }));
import { PATHS } from '../../lib/paths.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import uploads from '../../routes/uploads.js';
import { codeAnimationAudioUrl } from './audioUrl.js';

const app = express();
app.use('/api/uploads', uploads);
app.use(errorMiddleware);
afterAll(() => cleanupTempDataRoots('code-animation-audio-url-'));

it('builds encoded soundtrack URLs that resolve through the upload route', async () => {
  await mkdir(PATHS.uploads, { recursive: true });
  await writeFile(join(PATHS.uploads, 'a-b.wav'), 'synthetic audio');
  const audioUrl = codeAnimationAudioUrl('upload', 'a-b.wav');
  expect(codeAnimationAudioUrl('upload', 'a b.wav')).toBe('/api/uploads/a%20b.wav');
  const response = await request(app).get(audioUrl);
  expect([200, 206]).toContain(response.status);
  expect(response.text).toBe('synthetic audio');
});

it('keeps music URLs and omits absent soundtrack URLs', () => {
  expect(codeAnimationAudioUrl('track', 'a b.wav')).toBe('/data/music/a%20b.wav');
  expect(codeAnimationAudioUrl('upload', null)).toBeNull();
});
