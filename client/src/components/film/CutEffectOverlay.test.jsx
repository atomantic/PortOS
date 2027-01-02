import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import CutEffectOverlay from './CutEffectOverlay.jsx';

const FPS = 24;
const CUT = 4 * FPS;
// A 1 s dissolve at 24 fps: 12 frames on each side of the cut, as the MP4 draws it (services/videoTimeline/finish.test.js).
const scenes = [
  { sceneId: 'a', startSec: 0, endSec: 4, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 } },
  { sceneId: 'b', startSec: 4, endSec: 8 },
];
const posters = new Map([['a', '/data/images/a-first.png'], ['b', '/data/images/b.png']]);
const endPosters = new Map([['a', '/data/images/a-last.png'], ['b', '/data/images/b-last.png']]);

describe('CutEffectOverlay', () => {
  // The last picture drawn on each canvas.
  let drawn;
  beforeEach(() => {
    drawn = new Map();
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(320);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(180);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return { fillRect() {}, save() {}, restore() {}, translate() {}, scale() {}, drawImage: (source) => drawn.set(this, source) };
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const figure = (src) => {
    const element = document.createElement('figure');
    element.innerHTML = `<img data-shown="true" src="${src}">`;
    return element;
  };
  const stage = (frame, props) => {
    const time = frame / FPS;
    return <CutEffectOverlay scenes={scenes} posters={posters} endPosters={endPosters} figureRef={{ current: figure('/data/images/b.png') }}
      clock={{ read: () => ({ t: time }), playing: false }} time={time} endSec={8} fps={FPS} {...props} />;
  };
  const incoming = () => screen.getByTestId('film-cut-incoming');
  const outgoing = () => screen.getByTestId('film-cut-outgoing');
  const shown = (element) => (element.style.visibility === 'visible' ? Number(element.style.opacity) : 0);
  // The outgoing canvas takes its picture from the held one.
  const heldSource = () => drawn.get(drawn.get(outgoing()));

  it('blends half the dissolve on each side of the cut, at the opacities the MP4 draws', () => {
    const { rerender } = render(stage(CUT - 13));
    const at = (frame) => { rerender(stage(CUT + frame)); return [shown(incoming()), shown(outgoing())].map((value) => Math.round(value * 1000) / 1000); };
    expect(at(-13)).toEqual([0, 0]);
    expect(at(-6)).toEqual([0.25, 0]);
    expect(incoming()).toHaveAttribute('src', '/data/images/b.png');
    expect(at(-1)).toEqual([0.458, 0]);
    expect(at(0)).toEqual([0, 0.5]);
    expect(at(6)).toEqual([0, 0.25]);
    expect(at(12)).toEqual([0, 0]);
  });

  // A poster has the file's colors, and Chrome on macOS shows the clip itself lighter (#28726).
  it('takes the next shot from its own clip once that has its first frame, and from its poster before', () => {
    const element = figure('/data/images/a.png');
    const clip = document.createElement('video');
    clip.dataset.nextShot = 'b';
    clip.setAttribute('aria-hidden', 'true');
    let seeking = true;
    Object.defineProperties(clip, { seeking: { get: () => seeking }, readyState: { value: 4 }, videoWidth: { value: 320 }, videoHeight: { value: 180 } });
    element.append(clip);
    const { rerender } = render(stage(CUT - 6, { figureRef: { current: element } }));
    const fromClip = screen.getByTestId('film-cut-incoming-clip');
    expect([incoming(), fromClip].map((element) => shown(element) > 0)).toEqual([true, false]);
    seeking = false;
    rerender(stage(CUT - 3, { figureRef: { current: element } }));
    expect(shown(incoming())).toBe(0);
    expect(shown(fromClip)).toBeCloseTo(0.375, 5);
    expect(drawn.get(fromClip)).toBe(clip);
    // After the cut the shot plays in the figure.
    rerender(stage(CUT, { figureRef: { current: element } }));
    expect(shown(fromClip)).toBe(0);
  });

  it('keeps the picture the previous shot ended on after the cut, or its end poster when playback jumped there', () => {
    const { rerender, unmount } = render(stage(CUT - 1, { figureRef: { current: figure('/data/images/last-frame.png') } }));
    rerender(stage(CUT + 6));
    expect(heldSource().getAttribute('src')).toBe('/data/images/last-frame.png');
    unmount();
    render(stage(CUT + 6));
    expect(heldSource().getAttribute('src')).toBe('/data/images/a-last.png');
  });

  it('fades through black on both sides of the cut and needs no second picture', () => {
    const faded = [{ ...scenes[0], cutEffect: { style: 'fade-black', enabled: true, overlapSec: 1 } }, scenes[1]];
    const { rerender } = render(stage(CUT - 6, { scenes: faded }));
    const black = screen.getByTestId('film-cut-fade');
    expect(shown(black)).toBeCloseTo(0.5, 5);
    rerender(stage(CUT, { scenes: faded }));
    expect(shown(black)).toBeCloseTo(1, 5);
    rerender(stage(CUT + 3, { scenes: faded }));
    expect(shown(black)).toBeCloseTo(0.75, 5);
    expect(screen.queryByTestId('film-cut-outgoing')).toBeNull();
  });
});
