import { describe, expect, it } from 'vitest';
import { filmGenerateHandoff } from './filmGenerateHandoff.js';
import { framesCoveringShot } from '../../lib/videoGenParams.js';

describe('film generate handoff', () => {
  const shot = { sceneId: 'room', startSec: 1, endSec: 5.2 };
  it('sends the frame size and the shot length to Video Gen', () => {
    const url = new URL(filmGenerateHandoff('video', { aspect: '16:9', height: 720 }, shot), 'http://x');
    expect(url.pathname).toBe('/media/video');
    expect(Object.fromEntries(url.searchParams)).toEqual({ w: '1280', h: '720', shotSec: '4.2', shot: 'room' });
  });
  it('sends the frame size to Image Gen, defaulting to 16:9 at 1080', () => {
    const url = new URL(filmGenerateHandoff('image', undefined, shot), 'http://x');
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
