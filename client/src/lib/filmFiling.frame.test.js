import { describe, expect, it } from 'vitest';
import { filmGeneratorPath } from './filmFiling.js';
import { framesCoveringShot } from './videoGenParams.js';

describe('filmGeneratorPath frame handoff', () => {
  const shot = { sceneId: 'room', startSec: 1, endSec: 5.2, takes: [] };
  it('sends the frame size and the shot length to Video Gen', () => {
    const url = new URL(filmGeneratorPath('video', 'w1', 'd1', shot, { aspect: '16:9', height: 720 }), 'http://x');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ width: '1280', height: '720', shotSec: '4.2', filmShot: 'room' });
  });
  it('asks Video Gen for the take seconds a retimed shot plays', () => {
    const url = new URL(filmGeneratorPath('video', 'w1', 'd1', shot, undefined, { clipStartSec: 1, speedFps: 24 }), 'http://x');
    expect(url.searchParams.get('shotSec')).toBe('9.4');
  });
  it('sends the frame size to Image Gen, defaulting to 16:9 at 1080, even without a saved draft', () => {
    const url = new URL(filmGeneratorPath('image', 'w1', null, shot), 'http://x');
    expect(Object.fromEntries(url.searchParams)).toEqual({ width: '1920', height: '1080' });
  });
});

describe('framesCoveringShot', () => {
  const model = { frameOptions: [49, 97, 121, 241] };
  it('picks the shortest option that covers the shot, or the longest and flags it', () => {
    expect(framesCoveringShot(model, 24, 4.2)).toEqual({ frames: 121, covers: true });
    expect(framesCoveringShot(model, 24, 2)).toEqual({ frames: 49, covers: true });
    expect(framesCoveringShot(model, 24, 30)).toEqual({ frames: 241, covers: false });
    expect(framesCoveringShot(model, 24, null)).toBeNull();
  });
});
