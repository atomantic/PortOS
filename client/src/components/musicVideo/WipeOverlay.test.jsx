import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import WipeOverlay from './WipeOverlay.jsx';

// The wipe's own painting is covered with the render's recipes; here it only has to run.
vi.mock('../../../../server/lib/musicVideo/musicVideoWipes.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createMusicVideoWipePainter: () => () => true,
}));

describe('WipeOverlay', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  // Uniquely catches a wipe over a mirrored outgoing shot (reached by a seek, so painted from its still) showing the still unflipped.
  it.each([[true, 1], [false, 0]])('flips the outgoing still for a mirrored shot only (mirror %s)', (mirror, flips) => {
    const images = [];
    vi.stubGlobal('Image', class {
      constructor() {
        this.complete = true;
        this.naturalWidth = 16;
        this.naturalHeight = 9;
        images.push(this);
      }
    });
    const calls = [];
    const ctx = {
      fillStyle: '', fillRect() {}, save: () => calls.push('save'), restore: () => calls.push('restore'),
      translate: () => calls.push('translate'), scale: (x) => calls.push(`scale:${x}`), drawImage: () => calls.push('draw'),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    const audio = { paused: true, currentTime: 4, addEventListener() {}, removeEventListener() {} };
    const scenes = [
      { sceneId: 'a', startSec: 0, endSec: 4, referenceImageId: 'a.png', mirror, wipeOut: { style: 'iris', lengthSec: 0.5 } },
      { sceneId: 'b', startSec: 4, endSec: 8, referenceImageId: 'b.png' },
    ];
    const poster = '/data/video-poster-thumbnails/clip.at-15.webp';
    const props = { scenes, figureRef: { current: document.createElement('div') }, audioRef: { current: audio }, time: 4, endSec: 8, fps: 24 };
    const { rerender } = render(<WipeOverlay {...props} posters={new Map([['a', poster]])} />);
    expect(screen.getByTestId('animatic-wipe').dataset.wipes).toBe('1');
    expect(images.at(-1).src).toBe(poster);
    expect(calls.filter((c) => c === 'scale:-1')).toHaveLength(flips);
    if (mirror) expect(calls.slice(calls.indexOf('save'))).toEqual(['save', 'translate', 'scale:-1', 'draw', 'restore']);

    vi.stubGlobal('Image', class { complete = true; naturalWidth = 0; });
    rerender(<WipeOverlay {...props} posters={new Map([['a', '/data/video-poster-thumbnails/clip.at-21.webp']])} />);
    expect(screen.getByTestId('animatic-wipe').style.visibility).toBe('hidden');
  });
});
