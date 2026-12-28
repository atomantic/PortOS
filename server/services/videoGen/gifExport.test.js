import { describe, it, expect, vi } from 'vitest';

vi.mock('../../lib/ffmpeg/discovery.js', () => ({ findFfmpeg: vi.fn(async () => null) }));

import { encodeVideoGif } from './gifExport.js';

describe('encodeVideoGif', () => {
  it('names Settings → Software when FFmpeg is missing', async () => {
    const err = await encodeVideoGif('/tmp/in.mp4', '/tmp/out.gif', { startSec: 0, durationSec: 1, width: 320, fps: 10 }).catch((e) => e);
    expect(err).toMatchObject({ status: 503, code: 'FFMPEG_MISSING' });
    expect(err.message).toContain('Settings → Software');
  });
});
