import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync } from 'fs';
import { join } from 'path';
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
import { request } from '../lib/testHelper.js';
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
  it('gates analysis and returned still URLs behind authGate and serves them to PORTOS_API_TOKEN', async () => {
    mkdirSync(PATHS.videos, { recursive: true });
    mkdirSync(PATHS.videoThumbnails, { recursive: true });
    const id = 'dl-auth-test';
    const filename = `downloaded-${id}.mp4`;
    const clipPath = join(PATHS.videos, filename);
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=red:s=320x180:d=1:r=24',
      '-f', 'lavfi', '-i', 'color=blue:s=320x180:d=1:r=24',
      '-filter_complex', '[0][1]concat=n=2:v=1',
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
  });
});
