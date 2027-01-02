import { Profiler } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import parity from '../../../../server/lib/video/fixtures/timelineEffects.json' with { type: 'json' };
import { historySourceDuration, resolvePlaybackLanes, timelineDuration } from '../../lib/videoTimelineModel.js';
import VideoTimelineWorkspace from './VideoTimelineWorkspace';

// What an effect paints is covered with the render's recipes. These tests ask when it paints, from which pictures.
vi.mock('../../../../server/lib/musicVideo/musicVideoWipes.js', async (importOriginal) => ({
  ...(await importOriginal()), createMusicVideoWipePainter: () => () => true,
}));
vi.mock('../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({ createMusicVideoGlitchPainter: () => () => {} }));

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
  vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1280);
  vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(720);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
  const contexts = new WeakMap();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext() {
    if (contexts.has(this)) return contexts.get(this);
    const canvas = this;
    const target = {
      globalAlpha: 1, save() {}, restore() { target.globalAlpha = 1; },
      drawImage: (from, ...box) => painted.push({ canvas, from, box, alpha: target.globalAlpha }),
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
  vi.unstubAllGlobals();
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
// How strong the two halves of a dissolve are: the next clip's picture before the cut, the last clip's after it.
const halves = () => ['film-cut-incoming', 'film-cut-outgoing'].map((testId) => (lit(testId) ? Math.round(screen.getByTestId(testId).style.opacity * 1000) / 1000 : 0));
// The picture a canvas shows, through the canvas that held it.
function drawnOn(testId) {
  const source = (canvas) => painted.findLast((entry) => entry.canvas === canvas && entry.from)?.from;
  return source(source(screen.getByTestId(testId)));
}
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

  seekTo(1);
  expect(looked()).toContainElement(activeVideo(container));
  // The look is over the timeline's own pictures too.
  expect(looked()).toContainElement(screen.getByTestId('overlay-preview'));
  expect([lit('animatic-wipe'), lit('film-cut-fade'), lit('animatic-glitch')]).toEqual([false, false, false]);
  expect(screen.queryByText(/render/i)).toBeNull();

  // The dissolve takes the twelve frames before the cut and the twelve after it.
  seekTo(1.48);
  expect(halves()).toEqual([0, 0]);
  seekTo(1.75);
  expect(halves()).toEqual([0.25, 0]);
  expect(screen.getByTestId('film-cut-incoming')).toHaveAttribute('src', '/data/video-poster-thumbnails/b.at-20.webp');
  seekTo(1.98);
  const outgoing = activeVideo(container);
  seekTo(2);
  expect(looked()).toBeNull();
  expect(activeVideo(container)).not.toBe(outgoing);
  expect(halves()).toEqual([0, 0.5]);
  expect(drawnOn('film-cut-outgoing')).toBe(outgoing);
  seekTo(2.25);
  expect(halves()).toEqual([0, 0.25]);
  seekTo(2.5);
  expect(halves()).toEqual([0, 0]);

  seekTo(4);
  expect(lit('film-cut-fade')).toBe(true);
  expect(Number(screen.getByTestId('film-cut-fade').style.opacity)).toBeCloseTo(1);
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

// The frames themselves. server/services/videoTimeline/local.effects.test.js holds the export to the same ones.
it('draws the effects of a cut on the frames the export puts them', () => {
  const metaFor = (id) => ({ filename: `${id}.mp4`, fps: parity.fps, numFrames: parity.takes[id] });
  const { segments } = resolvePlaybackLanes({ segments: parity.segments.map((segment, i) => ({ ...segment, _key: `clip ${i}` })) },
    { sourceDurationFor: (id) => historySourceDuration(metaFor(id)), bedDurationFor: () => null });
  render(<VideoTimelineWorkspace {...fixture(segments, { metaFor, finishing: parity.finishing, total: timelineDuration(segments) })} />);
  screen.getByRole('slider', { name: 'Playhead position' }).step = 'any';
  const drawn = { 'film-cut-incoming': [], 'film-cut-outgoing': [], 'film-cut-fade': [], 'animatic-wipe': [], 'animatic-glitch': [] };
  for (let frame = 0; frame < parity.scenes.at(-1).frames[1]; frame++) {
    seekTo((frame + 0.5) / parity.fps);
    for (const layer of Object.keys(drawn)) if (lit(layer)) drawn[layer].push(frame);
  }
  const frames = (effects, span) => effects.flatMap((effect) => {
    const [from, to] = span(effect);
    return Array.from({ length: to - from }, (_, i) => from + i);
  });
  expect(drawn).toEqual({
    'film-cut-incoming': frames(parity.dissolves, ({ cutFrame, beforeFrames }) => [cutFrame - beforeFrames, cutFrame]),
    'film-cut-outgoing': frames(parity.dissolves, ({ cutFrame, afterFrames }) => [cutFrame, cutFrame + afterFrames]),
    'film-cut-fade': frames(parity.fades, ({ cutFrame, outFrames, inFrames }) => [cutFrame - outFrames, cutFrame + inFrames]),
    'animatic-wipe': frames(parity.wipes, ({ cutFrame, frames: length }) => [cutFrame, cutFrame + length]),
    'animatic-glitch': frames(parity.glitches, (glitch) => glitch.frames),
  });
});

// Each picture can be an ffmpeg run on the server.
it('asks only for the pictures of the cuts near the playhead, and not again after an edit', () => {
  const asked = [];
  const PageImage = window.Image;
  vi.stubGlobal('Image', function CountedImage() {
    const image = new PageImage();
    asked.push(image);
    return image;
  });
  const effect = [{ cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } }, { wipeOut: { style: 'iris', lengthSec: 0.5 } }];
  const segments = Array.from({ length: 60 }, (_, i) => clip(`c${i}`, effect[i % 2]));
  const names = () => asked.splice(0).map((image) => /([^/]+)\.webp$/.exec(image.src)[1]).sort();
  const { rerender } = render(<VideoTimelineWorkspace {...fixture(segments)} />);
  // The last pictures of the clips before the next three dissolves and the next three wipes, and the first ones after those dissolves.
  expect(names()).toEqual(['c0.at-39', 'c1.at-20', 'c1.at-39', 'c2.at-39', 'c3.at-20', 'c3.at-39', 'c4.at-39', 'c5.at-20', 'c5.at-39']);

  // The cut behind the playhead too. A wipe ends clip 29, and a dissolve clip 30.
  seekTo(61);
  expect(names()).toEqual(['c28.at-39', 'c29.at-20', 'c29.at-39', 'c30.at-39', 'c31.at-20', 'c31.at-39', 'c32.at-39', 'c33.at-20', 'c33.at-39', 'c34.at-39', 'c35.at-20', 'c35.at-39']);

  rerender(<VideoTimelineWorkspace {...fixture(segments.map((segment) => ({ ...segment, volume: 0.5 })))} />);
  expect(names()).toEqual([]);
  // The next clip's cuts add one wipe or one dissolve.
  seekTo(63);
  expect(names()).toEqual(['c36.at-39', 'c37.at-20']);
});

it('dissolves from a clip into a still, with both pictures when the playhead jumps there', () => {
  const still = { _key: 'plate', type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 2 };
  // The clip ends with its file, so neither side has footage to spare.
  const segments = [clip('a', { inSec: 4, outSec: 6, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } }), still];
  render(<VideoTimelineWorkspace {...fixture(segments)} />);
  expect(screen.queryByText(/plays as a cut/)).toBeNull();
  seekTo(2.25);
  expect(halves()).toEqual([0, 0.25]);
  expect(drawnOn('film-cut-outgoing')).toHaveAttribute('src', '/data/video-poster-thumbnails/a.at-59.webp');
  seekTo(1.75);
  expect(halves()).toEqual([0.25, 0]);
  expect(screen.getByTestId('film-cut-incoming')).toHaveAttribute('src', '/data/images/plate.png');
});

it('rests a moving crop on the end of one clip and the start of the next in a dissolve (#28325)', () => {
  const still = (name, extra) => ({ _key: name, type: 'still', assetKind: 'images', assetFile: `${name}.png`, durationSec: 2, ...extra });
  const segments = [
    still('a', { crop: { x: 50, y: 50, to: { x: 25, y: 50, zoom: 2 } }, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } }),
    still('b', { crop: { x: 50, y: 50, zoom: 1.5, to: { x: 50, y: 50, zoom: 3 } } }),
  ];
  const { container } = render(<VideoTimelineWorkspace {...fixture(segments)} />);
  seekTo(2.25);
  expect(halves()).toEqual([0, 0.25]);
  expect(drawnOn('film-cut-outgoing')).toHaveAttribute('src', '/data/images/a.png');
  expect(painted.findLast(({ from }) => from?.src?.endsWith('/a.png')).box).toEqual([-80, -90, 640, 360]);
  seekTo(1.75);
  expect(halves()).toEqual([0.25, 0]);
  expect(screen.getByTestId('film-cut-incoming').style.transform).toBe('scale(1.5)');
  // The clip under it goes on with its own move.
  const zoom = Number(container.querySelector('img[src="/data/images/a.png"]:not([aria-hidden])').style.transform.slice(6, -1));
  expect(zoom).toBeGreaterThan(1.9);
  expect(zoom).toBeLessThan(2);
});

it('lays the effects in the order of the export, with the text over the look', () => {
  const segments = [
    clip('a', { wipeOut: { style: 'iris' } }),
    clip('b', { filmLook: look, textEffect: { text: 'Chapter One' }, glitches: [{ atSec: 1, style: 'shutter' }], cutEffect: { style: 'fade-black', enabled: true, overlapSec: 0.5 } }),
    clip('c', { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } }),
    clip('d'),
  ];
  const { container } = render(<VideoTimelineWorkspace {...fixture(segments, { canvasAspect: 0.75 })} />);
  seekTo(3);
  // The text is drawn for the cut's own frame, which need not be one of Film's.
  expect(screen.getByRole('img', { name: 'Chapter One' })).toHaveAttribute('width', '810');
  const layers = [activeVideo(container), ...['animatic-wipe', 'animatic-glitch', 'film-cut-outgoing', 'film-cut-incoming', 'film-cut-fade', 'overlay-preview'].map((id) => screen.getByTestId(id)),
    screen.getByRole('img', { name: 'Chapter One' })];
  for (const [i, layer] of layers.slice(1).entries()) {
    expect(layers[i].compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(layers.map((layer) => container.querySelector('[data-film-look]').contains(layer))).toEqual([true, true, true, true, true, true, true, false]);
});

it('plays as before with the effects switched off, keeps the clip on the page, and remembers the choice', () => {
  const props = fixture(graded);
  const { container, unmount } = render(<VideoTimelineWorkspace {...props} />);
  seekTo(1);
  const video = activeVideo(container);
  expect(effectsSwitch()).toBeChecked();

  fireEvent.click(effectsSwitch());
  expect(activeVideo(container)).toBe(video);
  expect(container.querySelector('[data-film-look], [data-testid="animatic-wipe"], [data-testid="animatic-glitch"], [data-testid^="film-cut"]')).toBeNull();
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
  const props = fixture([graded[0], clip('b', { glitches: [0, 1].map((atSec) => ({ atSec, style: 'shutter' })) })], { finishing: { filmLook: { ...look, grain: 0.4 } } });
  const { container } = render(<Profiler id="workspace" onRender={onRender}><VideoTimelineWorkspace {...props} /></Profiler>);
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(container.querySelector('[data-film-look]')).toHaveAttribute('data-film-look', 'motion');
  onRender.mockClear();

  // The effects read the clock on the animation frame after it moved.
  const play = (ms, times) => { step(ms, times); step(0); };
  play(125, 12); // 1.5 s, where the dissolve begins.
  expect(halves()).toEqual([0, 0]);
  play(125, 3);
  expect(halves()).toEqual([0.375, 0]);
  expect(onRender).not.toHaveBeenCalled();

  const outgoing = activeVideo(container);
  step(125); // The cut. Its render paints the effects at once, so the bare incoming clip is never on the screen.
  expect(props.playheadRef.current).toBe(2);
  expect(lit('animatic-glitch')).toBe(true);
  expect(halves()).toEqual([0, 0.5]);
  expect(drawnOn('film-cut-outgoing')).toBe(outgoing);
  onRender.mockClear();
  play(125);
  const [incomingHalf, outgoingHalf] = halves();
  expect(incomingHalf).toBe(0);
  expect(outgoingHalf).toBeCloseTo(0.5 * (1 - (props.playheadRef.current - 2) / 0.5));
  play(125, 4);
  expect(halves()).toEqual([0, 0]);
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

it('names only a beat toggle, and plays it as a cut', () => {
  const segments = [
    clip('a', { cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 1 } }),
    clip('b', { inSec: 0, outSec: 2, filmLook: look, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.5 } }),
    clip('c'),
  ];
  render(<VideoTimelineWorkspace {...fixture(segments)} />);
  expect(screen.getByText('Clip 1: the beat toggle into the next clip needs a beat grid, so it plays as a cut.')).toBeInTheDocument();
  seekTo(1.9);
  expect(halves()).toEqual([0, 0]);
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
