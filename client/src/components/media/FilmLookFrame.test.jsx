import { Profiler } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import FilmLookFrame from './FilmLookFrame.jsx';
import { filmLookExactFrameAttributes, filmLookMotionLayers, normalizeFilmLook } from '../../lib/filmLook.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('moves a playing look with the song on every animation frame, not only when its frame prop changes', () => {
  const ticks = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((tick) => { ticks.push(tick); return ticks.length; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  const look = { weave: 0.5, grain: 0.3 };
  const at = (frame) => filmLookMotionLayers(look, { frame, width: 1280, height: 720 });
  let songFrame = 10;
  let commits = 0;
  // The coarse `frame` (the song's timeupdate) stays at 0 throughout.
  const { container } = render(
    <Profiler id="motion" onRender={() => { commits++; }}>
      <FilmLookFrame look={look} frame={0} frameAt={() => songFrame} playing><span>picture</span></FilmLookFrame>
    </Profiler>,
  );
  const picture = container.querySelector('[data-film-look-layer="picture"]');
  const grain = container.querySelector('[data-film-look-layer="grain"]');
  expect(picture.style.transform).toBe(at(10).transform);
  const commitsAfterMount = commits;
  songFrame = 11;
  act(() => ticks.at(-1)());
  expect(picture.style.transform).toBe(at(11).transform);
  const shift = at(11).overlays.find((layer) => layer.key === 'grain').shift;
  expect(grain.style.transform).toBe(`translate(${-shift[0] * 50}%, ${-shift[1] * 50}%)`);
  // rAF playback mutates DOM refs directly without replacing nodes or re-rendering React.
  expect(container.querySelector('[data-film-look-layer="grain"]')).toBe(grain);
  expect(commits).toBe(commitsAfterMount);
});

it('updates exact-mode SVG filter attributes on rAF ticks without replacing the SVG node or re-rendering', () => {
  const ticks = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((tick) => { ticks.push(tick); return ticks.length; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  // Display control (scanlines) keeps playback in exact SVG mode.
  const look = { version: 3, scanlines: 0.3, weave: 0.5, grain: 0.4, flicker: 0.3, scratches: 0.5, leak: 0.4 };
  const normalized = normalizeFilmLook(look);
  let songFrame = 4;
  let commits = 0;
  const { container } = render(
    <Profiler id="exact" onRender={() => { commits++; }}>
      <FilmLookFrame look={look} frame={0} frameAt={() => songFrame} playing><span>picture</span></FilmLookFrame>
    </Profiler>,
  );
  const root = container.querySelector('[data-film-look="exact"]');
  const svg = container.querySelector('svg');
  const weaveEl = container.querySelector('[data-fl="weave"]');
  const grainEl = container.querySelector('[data-fl="grain-fine"]');
  const leakAlphaEl = container.querySelector('[data-fl="leak-alpha"]');
  expect(root.getAttribute('data-film-look-frame')).toBe('4');
  const initAttrs = filmLookExactFrameAttributes(normalized, { frame: 4, width: 1280, height: 720 });
  expect(weaveEl.getAttribute('dx')).toBe(initAttrs.weave.dx);
  expect(grainEl.getAttribute('seed')).toBe(initAttrs['grain-fine'].seed);

  const commitsAfterMount = commits;
  for (const nextFrame of [5, 12, 27]) {
    songFrame = nextFrame;
    act(() => ticks.at(-1)());
    const expected = filmLookExactFrameAttributes(normalized, { frame: nextFrame, width: 1280, height: 720 });
    expect(root.getAttribute('data-film-look-frame')).toBe(String(nextFrame));
    expect(weaveEl.getAttribute('dx')).toBe(expected.weave.dx);
    expect(weaveEl.getAttribute('dy')).toBe(expected.weave.dy);
    expect(grainEl.getAttribute('seed')).toBe(expected['grain-fine'].seed);
    expect(leakAlphaEl.getAttribute('slope')).toBe(expected['leak-alpha'].slope);
  }
  expect(container.querySelector('svg')).toBe(svg);
  expect(commits).toBe(commitsAfterMount);
});

it('applies paused frame updates via refs without replacing the SVG node, and preserves children across mode switches and resizes', () => {
  let resizeCallback = null;
  class MockResizeObserver {
    constructor(cb) { resizeCallback = cb; }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  const look = { weave: 0.5, grain: 0.3 };
  const normalized = normalizeFilmLook(look);
  const { container, rerender } = render(
    <FilmLookFrame look={look} frame={3} playing={false}><span data-testid="child">picture</span></FilmLookFrame>,
  );
  const child = container.querySelector('[data-testid="child"]');
  const root = container.firstElementChild;
  const svg = container.querySelector('svg');
  expect(root.getAttribute('data-film-look')).toBe('exact');
  expect(root.getAttribute('data-film-look-frame')).toBe('3');

  // Advancing frame while paused patches attributes without replacing <svg>.
  rerender(<FilmLookFrame look={look} frame={18} playing={false}><span data-testid="child">picture</span></FilmLookFrame>);
  expect(container.querySelector('svg')).toBe(svg);
  expect(root.getAttribute('data-film-look-frame')).toBe('18');
  const frame18 = filmLookExactFrameAttributes(normalized, { frame: 18, width: 1280, height: 720 });
  expect(container.querySelector('[data-fl="weave"]').getAttribute('dx')).toBe(frame18.weave.dx);

  // ResizeObserver triggers static rebuild and immediately re-applies the current frame.
  Object.defineProperty(root, 'clientWidth', { configurable: true, value: 640 });
  Object.defineProperty(root, 'clientHeight', { configurable: true, value: 360 });
  act(() => resizeCallback());
  expect(root.getAttribute('data-film-look-width')).toBe('640');
  expect(root.getAttribute('data-film-look-height')).toBe('360');
  const resized = filmLookExactFrameAttributes(normalized, { frame: 18, width: 640, height: 360 });
  expect(container.querySelector('[data-fl="weave"]').getAttribute('dx')).toBe(resized.weave.dx);

  // Switching to playing motion mode removes exact frame attr, applies motion transform, and keeps child mounted.
  rerender(<FilmLookFrame look={look} frame={18} playing><span data-testid="child">picture</span></FilmLookFrame>);
  expect(root.getAttribute('data-film-look')).toBe('motion');
  expect(root.hasAttribute('data-film-look-frame')).toBe(false);
  const picture = container.querySelector('[data-film-look-layer="picture"]');
  expect(picture.style.transform).toBe(filmLookMotionLayers(look, { frame: 18, width: 640, height: 360 }).transform);
  expect(container.querySelector('[data-testid="child"]')).toBe(child);

  // Switching back to paused exact mode clears stale motion inline styles on the picture wrapper and keeps child mounted.
  rerender(<FilmLookFrame look={look} frame={18} playing={false}><span data-testid="child">picture</span></FilmLookFrame>);
  expect(root.getAttribute('data-film-look')).toBe('exact');
  expect(picture.style.transform).toBe('');
  expect(picture.style.filter).toBe('');
  expect(container.querySelector('[data-testid="child"]')).toBe(child);

  vi.unstubAllGlobals();
});
