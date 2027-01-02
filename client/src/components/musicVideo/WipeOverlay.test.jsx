import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import WipeOverlay from './WipeOverlay.jsx';

// The copy with the clip's colors on screen stands out from `drawImage`'s, which draws the clip itself.
const onScreen = vi.hoisted(() => ({ copy: null }));
vi.mock('../../lib/videoFrameCopy.js', () => ({ prepareVideoFrameCopies: () => {}, copyVideoFrame: () => onScreen.copy }));

// The wipe's own painting is covered with the render's recipes; here it only has to run.
const wiped = vi.hoisted(() => ({ incoming: null, outgoing: null }));
vi.mock('../../../../server/lib/musicVideo/musicVideoWipes.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createMusicVideoWipePainter: () => (_ctx, { incoming, outgoing }) => { Object.assign(wiped, { incoming, outgoing }); return true; },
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

  // Music Video's paused picture is Save frame's own copy (#11630), and the clip the held picture is from has left by then.
  it('shows the held picture of a played clip as Save frame copies it when playback pauses inside the wipe', () => {
    onScreen.copy = document.createElement('canvas');
    const drawn = new Map();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return { fillRect() {}, drawImage: (source) => drawn.set(this, source) };
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    const figure = document.createElement('div');
    figure.innerHTML = '<video data-ready="true" data-preview-video="true"></video>';
    const clip = figure.firstChild;
    Object.defineProperties(clip, { readyState: { value: 4 }, videoWidth: { value: 16 }, videoHeight: { value: 9 } });
    const audio = { paused: false, addEventListener() {}, removeEventListener() {} };
    const scenes = [{ sceneId: 'a', startSec: 0, endSec: 4, wipeOut: { style: 'iris', lengthSec: 0.5 } }, { sceneId: 'b', startSec: 4, endSec: 8 }];
    const at = (time) => <WipeOverlay scenes={scenes} figureRef={{ current: figure }} audioRef={{ current: audio }} time={time} endSec={8} fps={24} />;
    const { rerender } = render(at(4 - 1 / 24));
    rerender(at(4));
    expect(drawn.get(wiped.outgoing)).toBe(onScreen.copy);
    audio.paused = true;
    rerender(at(4 + 1 / 24));
    expect(drawn.get(wiped.outgoing)).toBe(clip);
    onScreen.copy = null;
  });

  // A reversed clip seeks on every frame, and has no picture to copy until each seek ends.
  it('keeps the incoming clip’s last picture while it seeks, within one wipe', () => {
    vi.stubGlobal('Image', class { complete = true; naturalWidth = 16; naturalHeight = 9; });
    const drawn = new Map();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return { save() {}, restore() {}, translate() {}, scale() {}, fillRect: () => drawn.set(this, 'black'), drawImage: (source) => drawn.set(this, source) };
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    const figure = document.createElement('div');
    figure.innerHTML = '<video data-ready="true"></video>';
    const clip = figure.firstChild;
    let seeking = false;
    Object.defineProperties(clip, {
      seeking: { get: () => seeking }, readyState: { get: () => (seeking ? 1 : 4) }, videoWidth: { value: 16 }, videoHeight: { value: 9 },
    });
    const wipeOut = { style: 'iris', lengthSec: 0.5 };
    const props = {
      scenes: [
        { sceneId: 'a', startSec: 0, endSec: 4, referenceImageId: 'a.png', wipeOut },
        { sceneId: 'b', startSec: 4, endSec: 8, referenceImageId: 'b.png', wipeOut },
        { sceneId: 'c', startSec: 8, endSec: 12 },
      ],
      figureRef: { current: figure }, endSec: 12, fps: 24,
      audioRef: { current: { paused: true, addEventListener() {}, removeEventListener() {} } },
    };
    const { rerender } = render(<WipeOverlay {...props} time={4} />);
    const incomingAt = (time, isSeeking) => {
      seeking = isSeeking;
      rerender(<WipeOverlay {...props} time={time} />);
      expect(screen.getByTestId('animatic-wipe').style.visibility).toBe('visible');
      return drawn.get(wiped.incoming);
    };
    expect(incomingAt(4.1, false)).toBe(clip);
    expect(incomingAt(4.2, true)).toBe(clip);
    // The picture of another shot does not stand in for this one.
    expect(incomingAt(8.1, true)).toBe('black');
    expect(incomingAt(8.2, false)).toBe(clip);
  });
});
