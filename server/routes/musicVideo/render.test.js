/**
 * The final render's refusals reach the director with the shots they name in
 * the error envelope, so the render status can link each one to its card.
 */
import { describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';

const { renderMusicVideo } = vi.hoisted(() => ({ renderMusicVideo: vi.fn() }));
vi.mock('../../services/musicVideo/render/render.js', () => ({ renderMusicVideo }));

const { default: router } = await import('./render.js');
const app = express();
app.use('/api/music-video', router);
app.use(errorMiddleware);

describe('POST /api/music-video/:id/render', () => {
  it('answers a refusal with the shot ids it names in the envelope context', async () => {
    renderMusicVideo.mockRejectedValueOnce(new ServerError('1 shot: the selected clip file is missing.', {
      status: 404, code: 'MISSING_CLIPS', context: { missingClipIds: ['take-1'], sceneIds: ['shot-1'] },
    }));
    const response = await request(app).post('/api/music-video/mv-example/render');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'MISSING_CLIPS', context: { sceneIds: ['shot-1'] } });
  });
});
