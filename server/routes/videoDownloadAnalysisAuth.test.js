import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-video-download-analysis-auth-'),
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-video-download-analysis-auth-'),
}));

import express from '../lib/http/index.js';
import { PATHS } from '../lib/paths.js';
import { errorEvents, errorMiddleware } from '../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import { authGate, hostControlRouteGate } from '../services/authGate.js';
import { setPassword } from '../services/auth.js';
import { resolveAgentApiEnv } from '../services/agent/agentApiAuth.js';
import { mountAssetRoutes } from '../services/assetMounts.js';
import { saveHistory } from '../services/videoGen/history.js';
import videoDownloadRoutes from './videoDownload.js';

const onRouteError = () => {};
beforeAll(() => { errorEvents.on('error', onRouteError); });
afterAll(() => {
  errorEvents.off('error', onRouteError);
  return cleanupTempDataRoots();
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('authenticated downloaded-video analysis and artifact serving', () => {
  it('serves stills and source-aligned listening samples only through the authenticated media mount', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    mkdirSync(PATHS.videoThumbnails, { recursive: true });
    const id = 'dl-auth-test';
    const filename = `downloaded-${id}.mp4`;
    const clipPath = join(PATHS.videos, filename);
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=red:s=320x180:d=9:r=24',
      '-f', 'lavfi', '-i', 'color=blue:s=320x180:d=9:r=24',
      '-itsoffset', '1',
      '-f', 'lavfi', '-i', "aevalsrc='0.5*if(lt(t,8),sin(2*PI*440*t),if(between(t,12,14),sin(2*PI*880*t),0))':s=24000:d=17",
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]',
      '-map', '[v]', '-map', '2:a', '-c:a', 'aac',
      '-pix_fmt', 'yuv420p',
      clipPath,
    ]);
    await saveHistory([{ id, filename, source: 'download', title: 'Auth clip' }]);

    await setPassword({ newPassword: 'example-password' });
    const { PORTOS_API_TOKEN } = await resolveAgentApiEnv();
    expect(PORTOS_API_TOKEN).toBeTruthy();

    const app = express();
    app.use(express.json());
    app.use(authGate);
    app.use(hostControlRouteGate);
    app.use('/api/devtools/video-download', videoDownloadRoutes);
    mountAssetRoutes(app);
    app.use(errorMiddleware);

    // Unauthenticated analysis request is refused.
    const unauthAnalysis = await request(app).post(`/api/devtools/video-download/downloads/${id}/analysis`);
    expect(unauthAnalysis.status).toBe(401);

    // Authenticated request with delegated PORTOS_API_TOKEN succeeds.
    const authAnalysis = await request(app)
      .post(`/api/devtools/video-download/downloads/${id}/analysis`)
      .set('Authorization', `Bearer ${PORTOS_API_TOKEN}`);
    expect(authAnalysis.status).toBe(200);
    expect(authAnalysis.body.downloadId).toBe(id);
    expect(authAnalysis.body.cuts.status).toBe('detected');
    expect(JSON.stringify(authAnalysis.body)).not.toContain(PATHS.videos);

    const sheetUrl = authAnalysis.body.contactSheet.url;
    expect(sheetUrl).toMatch(/^\/data\/video-thumbnails\//);

    // Unauthenticated fetch of the returned artifact URL is refused.
    const unauthStill = await request(app).get(sheetUrl);
    expect(unauthStill.status).toBe(401);

    // Authenticated fetch serves the PNG still bytes.
    const authStill = await request(app)
      .get(sheetUrl)
      .set('Authorization', `Bearer ${PORTOS_API_TOKEN}`);
    expect(authStill.status).toBe(200);
    expect(authStill.headers['content-type']).toMatch(/image\/png/);

    const { status, clips } = authAnalysis.body.audioPreviews;
    expect(status).toBe('ready');
    expect(clips).toHaveLength(2);
    const server = await startLoopbackServer(app);
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      // Source times include the audio stream's one-second offset from the video.
      for (const [index, [startSec, endSec, hz]] of [[2, 8, 440], [13, 15, 880]].entries()) {
        const clip = clips[index];
        expect(clip.url).toMatch(/^\/data\/video-thumbnails\/download-analysis-[a-f0-9]+-listen-v\d+-.+\.wav$/);
        expect(clip.contentType).toBe('audio/wav');
        expect(Math.abs(clip.startSec - startSec)).toBeLessThan(0.08);
        expect(Math.abs(clip.endSec - endSec)).toBeLessThan(0.08);
        const previewUrl = origin + clip.url;
        const unauthPreview = await fetch(previewUrl);
        expect(unauthPreview.status).toBe(401);
        await unauthPreview.arrayBuffer();
        const response = await fetch(previewUrl, { headers: { Authorization: `Bearer ${PORTOS_API_TOKEN}` } });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toMatch(/audio\/wav/);
        const pcm = execFileSync('ffmpeg', [
          '-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '24000', '-ac', '1', 'pipe:1',
        ], { input: Buffer.from(await response.arrayBuffer()) });
        expect(pcm.length / 48000).toBeCloseTo(clip.endSec - clip.startSec, 2);
        let crossings = 0;
        for (let offset = 24002; offset < 72000; offset += 2) {
          if (pcm.readInt16LE(offset - 2) < 0 && pcm.readInt16LE(offset) >= 0) crossings++;
        }
        expect(Math.abs(crossings - hz)).toBeLessThan(2);
      }
    } finally {
      await closeLoopbackServer(server);
    }
  });
});
