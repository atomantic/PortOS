import { Profiler } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import VideoTimelineWorkspace from './VideoTimelineWorkspace';

// What an effect paints is covered with the render's recipes. These tests ask when it paints, from which pictures.
vi.mock('../../../server/lib/musicVideo/musicVideoWipes.js', async (importOriginal) => ({
  ...(await importOriginal()), createMusicVideoWipePainter: () => () => true,
}));
vi.mock('../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({ createMusicVideoGlitchPainter: () => () => {} }));

const look = { version: 2, preset: 'custom', vignette: 0.5 };
// Two seconds of a six-second take, with two seconds to spare on each side.
const clip = (name, extra = {}) => ({ _key: name, type: 'clip', clipId: name, inSec: 2, outSec: 4, volume: 1, ...extra });
const caption = { _key: 'caption', type: 'image', assetKind: 'images', assetFile: 'caption.png', startSec: 0, durationSec: 60, x: 0, y: 0, width: 0.3, opacity: 1 };
const present = () => false;

function fixture(segments, extra = {}) {
  return {
    visible: true, lanes: { segments, overlays: [caption], audio: { clipVolume: 1, tracks: [] } },
    playSegments: segments, playTracks: [], total: segments.length * 2, canvasAspect: 16 / 9, playheadRef: { current: 0 }, playersRef: { current: {} },
    reportBedDuration: vi.fn(), metaFor: (id) => ({ filename: `${id}.mp4`, numFrames: 144, fps: 24 }), imageFor: (filename) => ({ filename }),
    selection: null, setSelection: vi.fn(), removeFromLane: vi.fn(), cutSegment: vi.fn(),
    isSegmentMissing: present, isOverlayMissing: present, isBedMissing: present, bedName: (track) => track.assetFile, ...extra,
  };
}

// What each canvas drew since `painted` was last emptied.
let painted;
beforeEach(() => {
  localStorage.clear();
  painted = [];
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
  for (const [side, size] of [['videoWidth', 1280], ['videoHeight', 720]]) {
    Object.defineProperty(HTMLVideoElement.prototype, side, { configurable: true, get: () => size });
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
  const contexts = new WeakMap();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext() {
    if (contexts.has(this)) return contexts.get(this);
    const canvas = this;
    const target = {
      globalAlpha: 1, save() {}, restore() { target.globalAlpha = 1; },
      drawImage: (from) => painted.push({ canvas, from, alpha: target.globalAlpha }),
      fillRect: () => painted.push({ canvas, fill: target.fillStyle, alpha: target.globalAlpha }),
      measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop() {} }),
    };
    const ctx = new Proxy(target, { get: (own, key) => own[key] ?? (() => {}) });
    contexts.set(canvas, ctx);
    return ctx;
  });
});
afterEach(() => {
  delete HTMLVideoElement.prototype.videoWidth;
  delete HTMLVideoElement.prototype.videoHeight;
  vi.restoreAllMocks();
});

// Animation frames that run only when a test asks, `ms` apart. Every loop on the page gets its frame.
function fakeFrames() {
  let now = 100;
  let last = 0;
  const waiting = new Map();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { waiting.set(++last, callback); return last; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((handle) => { waiting.delete(handle); });
  return (ms, times = 1) => act(() => {
    for (let i = 0; i < times; i++) {
      now += ms;
      for (const [handle, callback] of [...waiting]) {
        if (waiting.delete(handle)) callback(now);
      }
    }
  });
}

const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });
const activeVideo = (container) => container.querySelector('video:not([aria-hidden])');
const lit = (testId) => screen.queryByTestId(testId)?.style.visibility === 'visible';
const effectsSwitch = () => screen.getByRole('checkbox', { name: 'Effects' });

const graded = [
  clip('a', { filmLook: look, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } }),
  clip('b', { cutEffect: { style: 'fade-black', enabled: true, overlapSec: 0.5 } }),
  clip('c', { wipeOut: { style: 'iris', lengthSec: 0.5 } }),
  clip('d', { glitches: [{ atSec: 1, style: 'shutter' }] }),
  clip('e', { textEffect: { text: 'Chapter One' } }),
];

it('shows a look, a dissolve, a fade through black, a wipe, a glitch and a text where the user scrubs', () => {
  const { container } = render(<VideoTimelineWorkspace {...fixture(graded)} />);
  const looked = () => container.querySelector('[data-film-look]');
  const blend = () => painted.filter(({ canvas, from }) => from && canvas === screen.getByTestId('animatic-wipe')).at(-1);

  seekTo(1);
  expect(looked()).toContainElement(activeVideo(container));
  // The look is over the timeline's own pictures too.
  expect(looked()).toContainElement(screen.getByTestId('overlay-preview'));
  expect([lit('animatic-wipe'), lit('film-cut-fade'), lit('animatic-glitch')]).toEqual([false, false, false]);
  expect(screen.queryByText(/render/i)).toBeNull();

  // The dissolve takes the twelve frames before the cut and the twelve after it.
  seekTo(1.48);
  expect(lit('animatic-wipe')).toBe(false);
  seekTo(1.75);
  expect(lit('animatic-wipe')).toBe(true);
  expect(blend().alpha).toBeCloseTo(0.25);
  expect(painted).toContainEqual(expect.objectContaining({ from: container.querySelector('video[data-next]') }));
  seekTo(1.98);
  const outgoing = activeVideo(container);
  painted = [];
  seekTo(2);
  expect(looked()).toBeNull();
  expect(activeVideo(container)).not.toBe(outgoing);
  expect(blend().alpha).toBeCloseTo(0.5);
  seekTo(2.25);
  expect(blend().alpha).toBeCloseTo(0.25);
  seekTo(2.5);
  expect(lit('animatic-wipe')).toBe(false);

  seekTo(4);
  expect(lit('film-cut-fade')).toBe(true);
  expect(Number(screen.getByTestId('film-cut-fade').style.opacity)).toBe(1);
  seekTo(5);
  expect(lit('film-cut-fade')).toBe(false);

  seekTo(5.98);
  expect(lit('animatic-wipe')).toBe(false);
  seekTo(6.1);
  expect(lit('animatic-wipe')).toBe(true);

  seekTo(6.9);
  expect([lit('animatic-wipe'), lit('animatic-glitch')]).toEqual([false, false]);
  seekTo(7);
  expect(lit('animatic-glitch')).toBe(true);

  expect(screen.queryByRole('img', { name: 'Chapter One' })).toBeNull();
  seekTo(8.5);
  expect(screen.getByRole('img', { name: 'Chapter One' })).toBeInTheDocument();
});

it('lays the effects in the order of the export, with the text over the look', () => {
  const segments = [
    clip('a', { wipeOut: { style: 'iris' } }),
    clip('b', { filmLook: look, textEffect: { text: 'Chapter One' }, glitches: [{ atSec: 1, style: 'shutter' }], cutEffect: { style: 'fade-black', enabled: true, overlapSec: 0.5 } }),
    clip('c'),
  ];
  const { container } = render(<VideoTimelineWorkspace {...fixture(segments, { canvasAspect: 0.75 })} />);
  seekTo(3);
  // The text is drawn for the cut's own frame, which need not be one of Film's.
  expect(screen.getByRole('img', { name: 'Chapter One' })).toHaveAttribute('width', '810');
  const layers = [activeVideo(container), ...['animatic-wipe', 'animatic-glitch', 'film-cut-fade', 'overlay-preview'].map((id) => screen.getByTestId(id)), screen.getByRole('img', { name: 'Chapter One' })];
  for (const [i, layer] of layers.slice(1).entries()) {
    expect(layers[i].compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(layers.map((layer) => container.querySelector('[data-film-look]').contains(layer))).toEqual([true, true, true, true, true, false]);
});

it('plays as before with the effects switched off, keeps the clip on the page, and remembers the choice', () => {
  const props = fixture(graded);
  const { container, unmount } = render(<VideoTimelineWorkspace {...props} />);
  seekTo(1);
  const video = activeVideo(container);
  expect(effectsSwitch()).toBeChecked();

  fireEvent.click(effectsSwitch());
  expect(activeVideo(container)).toBe(video);
  expect(container.querySelector('[data-film-look], [data-testid="animatic-wipe"], [data-testid="animatic-glitch"], [data-testid="film-cut-fade"]')).toBeNull();
  seekTo(8.5);
  expect(screen.queryByRole('img', { name: 'Chapter One' })).toBeNull();
  expect(screen.getByText('Only the render shows the transitions, wipes, glitches, film look, and shot text.')).toBeInTheDocument();

  const step = fakeFrames();
  seekTo(0);
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(500);
  expect(props.playheadRef.current).toBe(0.5);
  // The clock alone runs on the page.
  expect(vi.mocked(window.requestAnimationFrame).mock.calls).toHaveLength(2);
  unmount();

  render(<VideoTimelineWorkspace {...props} />);
  expect(effectsSwitch()).not.toBeChecked();
});

it('follows the playhead through the effects without a React render inside a clip', () => {
  const onRender = vi.fn();
  const props = fixture([graded[0], clip('b', { glitches: [{ atSec: 1, style: 'shutter' }] })], { finishing: { filmLook: { ...look, grain: 0.4 } } });
  const { container } = render(<Profiler id="workspace" onRender={onRender}><VideoTimelineWorkspace {...props} /></Profiler>);
  const step = fakeFrames();
  const alpha = () => painted.filter(({ canvas, from }) => from && canvas === screen.getByTestId('animatic-wipe')).at(-1)?.alpha;
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(container.querySelector('[data-film-look]')).toHaveAttribute('data-film-look', 'motion');
  onRender.mockClear();

  // The effects read the clock on the animation frame after it moved.
  const play = (ms, times) => { step(ms, times); step(0); };
  play(125, 12); // 1.5 s, where the dissolve begins.
  expect(lit('animatic-wipe')).toBe(true);
  expect(alpha()).toBeCloseTo(0);
  play(125, 3);
  expect(alpha()).toBeCloseTo(0.375);
  expect(onRender).not.toHaveBeenCalled();

  painted = [];
  step(125); // The cut. Its render paints the blend at once, so the bare incoming clip is never on the screen.
  expect(props.playheadRef.current).toBe(2);
  expect(alpha()).toBeCloseTo(0.5);
  expect(lit('animatic-wipe')).toBe(true);
  onRender.mockClear();
  play(125);
  const index = Math.floor(props.playheadRef.current * 24 + 1e-6) - 48;
  expect(alpha()).toBeCloseTo(0.5 * (1 - index / 12));
  play(125, 4);
  expect(lit('animatic-wipe')).toBe(false);
  play(3000 - props.playheadRef.current * 1000);
  expect(lit('animatic-glitch')).toBe(true);
  expect(onRender).not.toHaveBeenCalled();
});

it('changes the look inside a clip for a cut prepared with looks of their own', () => {
  const finishing = { filmLook: null, scenes: [{ startSec: 1, endSec: 1.5, filmLook: look }] };
  const onRender = vi.fn();
  const { container } = render(<Profiler id="workspace" onRender={onRender}><VideoTimelineWorkspace {...fixture([clip('a')], { finishing })} /></Profiler>);
  const looked = () => Boolean(container.querySelector('[data-film-look]'));
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  onRender.mockClear();
  step(125, 8); // The look reads the clock on the animation frame after it moved.
  expect([looked(), onRender.mock.calls.length]).toEqual([false, 0]);
  step(0);
  expect([looked(), onRender.mock.calls.length]).toEqual([true, 1]);
  step(125, 4);
  step(0);
  expect([looked(), onRender.mock.calls.length]).toEqual([false, 2]);
});

it('names only a dissolve without spare footage, and plays it as a cut', () => {
  const segments = [
    clip('a', { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } }),
    clip('b', { inSec: 0, outSec: 2, filmLook: look, cutEffect: { style: 'fade-black', enabled: true, overlapSec: 0.5 } }),
    clip('c'),
  ];
  render(<VideoTimelineWorkspace {...fixture(segments)} />);
  expect(screen.getByText('Clip 1: the dissolve into the next clip needs spare footage past both clips’ trims, so it plays as a cut.')).toBeInTheDocument();
  seekTo(1.9);
  expect(lit('animatic-wipe')).toBe(false);
});

it('paints an effect once a slow clip has its picture, with the clip’s own fade in it', () => {
  const step = fakeFrames();
  const { container } = render(<VideoTimelineWorkspace {...fixture([clip('a', { fadeInSec: 2, glitches: [{ atSec: 1, style: 'shutter' }] })])} />);
  const video = activeVideo(container);
  const media = { readyState: 1, seeking: true };
  for (const key of ['readyState', 'seeking']) Object.defineProperty(video, key, { configurable: true, get: () => media[key] });
  seekTo(1);
  step(16, 60);
  expect(lit('animatic-glitch')).toBe(false);

  Object.assign(media, { readyState: 4, seeking: false });
  fireEvent.seeked(video);
  step(16);
  expect(lit('animatic-glitch')).toBe(true);
  expect(painted.at(-1)).toMatchObject({ fill: '#000', alpha: 0.5 });
});
