import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import FilmStagePicture from './FilmStagePicture.jsx';

const first = { sceneId: 'porch', startSec: 0, endSec: 2 };
const second = { sceneId: 'yard', startSec: 2, endSec: 4 };
const wide = { name: 'Wide', src: '/wide.mp4', video: true };
const close = { name: 'Close', src: '/close.mp4', video: true };

function stage(nextTake = close, clipVolume = 0.35, nextShot = second, nextStartSec = 1) {
  const props = {
    videoRef: createRef(), playing: true, nextShot, nextTake, nextStartSec,
    shot: first, take: wide, src: wide.src, clipStartSec: 0, clipVolume,
    sync: vi.fn(), onClipLength: vi.fn(), setError: vi.fn(),
  };
  const view = render(<FilmStagePicture {...props} />);
  const cut = () => view.rerender(<FilmStagePicture {...props} shot={second} take={nextTake}
    src={nextTake.src} clipStartSec={1} nextShot={null} nextTake={null} />);
  const active = props.videoRef.current;
  Object.defineProperty(active, 'readyState', { value: 4 });
  fireEvent.loadedData(active);
  return { ...view, ...props, active, cut };
}

describe('a moving crop on the Stage (#28325)', () => {
  it('follows the film clock in playback and while parked, and holds its end under the next take', () => {
    const frames = [];
    vi.stubGlobal('requestAnimationFrame', (run) => frames.push(run));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    let t = 0;
    const clockOf = (playing) => ({ read: () => ({ t }), playing });
    const moving = { ...first, crop: { x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } } };
    const still = { name: 'Plate', src: '/plate.png', video: false };
    const props = {
      scenes: [moving, second], videoRef: createRef(), playing: false, nextShot: second, nextTake: close, nextStartSec: 0,
      shot: moving, take: still, src: still.src, clipStartSec: 0, clipVolume: 0, sync: vi.fn(), setError: vi.fn(),
    };
    const { container, rerender } = render(<FilmStagePicture {...props} clock={clockOf(false)} />);
    const picture = container.querySelector('img');
    expect(picture.style.transform).toBe('');
    t = 1;
    rerender(<FilmStagePicture {...props} clock={clockOf(false)} />);
    expect(picture.style.transform).toBe('scale(1.5)');
    rerender(<FilmStagePicture {...props} playing clock={clockOf(true)} />);
    t = 1.5;
    frames.splice(0).forEach((run) => run(0));
    expect(picture.style.transform).toBe('scale(1.84375)');
    Object.defineProperties(picture, { complete: { value: true }, naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
    fireEvent.load(picture);
    t = 2;
    rerender(<FilmStagePicture {...props} playing clock={clockOf(true)} shot={second} take={close} src={close.src} nextShot={null} nextTake={null} />);
    const held = container.querySelector('img');
    expect(held).toBeVisible();
    expect(held.style.transform).toBe('scale(2)');
    expect(props.videoRef.current.style.transform).toBe('');
    vi.unstubAllGlobals();
  });
});

describe('Film stage cuts', () => {
  it('warms exactly one adjacent take while the transport is parked', () => {
    const props = {
      videoRef: createRef(), playing: false, nextShot: second, nextTake: close, nextStartSec: 1,
      shot: first, take: wide, src: wide.src, clipStartSec: 0, clipVolume: 0,
      sync: vi.fn(), setError: vi.fn(),
    };
    const { container, rerender } = render(<FilmStagePicture {...props} />);
    const incoming = container.querySelector('video[aria-hidden="true"]');
    expect(incoming).toHaveAttribute('preload', 'auto');
    expect(incoming.muted).toBe(true);
    expect(container.querySelectorAll('video')).toHaveLength(2);
    rerender(<FilmStagePicture {...props} playing />);
    expect(container.querySelector('video[aria-hidden="true"]')).toBe(incoming);
  });

  it('promotes the same decoded element, already cued to its trim, without playing its audio early', () => {
    const { container, videoRef, active, cut, onClipLength, sync } = stage();
    const incoming = container.querySelector('video[aria-hidden="true"]');
    expect(incoming).not.toBeVisible();
    expect(incoming.muted).toBe(true);
    Object.defineProperties(incoming, { duration: { value: 8 }, readyState: { value: 4 } });
    fireEvent.loadedMetadata(incoming);
    fireEvent.loadedData(incoming);
    expect(Math.floor(incoming.currentTime * 24)).toBe(24);
    expect(onClipLength).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(active).toBeVisible();
    cut();
    expect(videoRef.current).toBe(incoming);
    expect(incoming).toBeVisible();
    expect(incoming).toHaveAttribute('data-ready', 'true');
    expect(incoming.muted).toBe(false);
    expect(incoming.volume).toBe(0.35);
    expect(onClipLength).toHaveBeenCalledWith(close.src, 8);
    expect(sync).toHaveBeenCalledWith(incoming, 1, undefined, null, { clipStartSec: 1, speedFps: 0, reverse: false, shotStartSec: 2, shotEndSec: 4 });
    expect(active).not.toBeInTheDocument();
  });

  it('preloads the frame that the finished film opens the next shot on, and leaves a clip that starts at 0 alone', () => {
    const cue = (nextStartSec, speedFps) => {
      const { container, unmount } = stage(close, 0.35, { ...second, speedFps }, nextStartSec);
      const incoming = container.querySelector('video[aria-hidden="true"]');
      Object.defineProperty(incoming, 'duration', { value: 8 });
      fireEvent.loadedMetadata(incoming);
      const sec = incoming.currentTime;
      unmount();
      return sec;
    };
    expect([cue(0.458, 0), cue(0.458, 24)].map((sec) => Math.floor(sec * 24))).toEqual([11, 12]);
    expect(cue(0, 0)).toBe(0);
  });

  it.each([[8, 3.999], [2.5, 2.499]])('preloads a reversed take just inside the retimed out point (source length %s)', (duration, cue) => {
    const { container, active } = stage(close, 0.35, { ...second, reverse: true, speedFps: 12 });
    const incoming = container.querySelector('video[aria-hidden="true"]');
    Object.defineProperty(incoming, 'duration', { value: duration });
    fireEvent.loadedMetadata(incoming);
    expect(incoming.currentTime).toBeCloseTo(cue, 5);
    expect(active).toBeVisible();
  });

  it('plays a clip above 100% through a gain node on each side of a cut', () => {
    const gains = [];
    vi.stubGlobal('AudioContext', class {
      createGain() { const node = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; gains.push(node); return node; }
      createMediaElementSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    });
    const { active, cut, videoRef } = stage(close, 3);
    fireEvent.play(active);
    cut();
    fireEvent.play(videoRef.current);
    vi.unstubAllGlobals();
    expect(gains.map(node => node.gain.value)).toEqual([3, 3]);
    expect([active.volume, videoRef.current.volume]).toEqual([1, 1]);
    // The outgoing clip leaves the page, so it lets go of its node.
    expect(gains.map(node => node.disconnect.mock.calls.length)).toEqual([1, 0]);
  });

  it('holds the silent outgoing picture until the incoming seek finishes', () => {
    const { active, cut, videoRef } = stage();
    const pause = vi.fn();
    Object.defineProperties(active, { paused: { value: false }, pause: { value: pause } });
    cut();
    expect(pause).toHaveBeenCalled();
    expect(active.muted).toBe(true);
    expect(active).toBeVisible();
    expect(active).toHaveAttribute('aria-hidden', 'true');
    const incoming = videoRef.current;
    expect(incoming).not.toBeVisible();
    Object.defineProperties(incoming, { readyState: { value: 2 }, seeking: { value: true, configurable: true } });
    fireEvent.loadedData(incoming);
    expect(active).toBeVisible();
    Object.defineProperty(incoming, 'seeking', { value: false });
    fireEvent.seeked(incoming);
    expect(active).not.toBeInTheDocument();
    expect(incoming).toBeVisible();
  });

  it('keeps an incoming still hidden until it loads', () => {
    const { container, active, cut, videoRef } = stage({ name: 'Still', src: '/yard.png', video: false });
    const image = container.querySelector('img');
    cut();
    expect(videoRef.current).toBeNull();
    expect(active).toBeVisible();
    expect(image).not.toBeVisible();
    Object.defineProperty(image, 'naturalWidth', { value: 1280 });
    fireEvent.load(image);
    expect(image).toBeVisible();
    expect(active).not.toBeInTheDocument();
  });

  it('reports a failed preload only when selected and releases the held picture', () => {
    const { container, active, cut, setError } = stage();
    const incoming = container.querySelector('video[aria-hidden="true"]');
    Object.defineProperty(incoming, 'error', { value: { code: 4 } });
    fireEvent.error(incoming);
    expect(setError).not.toHaveBeenCalled();
    cut();
    expect(setError).toHaveBeenCalledWith('This clip could not be opened.');
    expect(active).not.toBeInTheDocument();
  });
});
