import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { framingAt, shotCrop } from '../../../../../server/lib/film/filmFrame.js';
import FilmShotFraming from './FilmShotFraming.jsx';

const size = (width, height) => ({ width, height, aspect: width / height });
const TAKE = size(1920, 1080);

/** The controls over one shot's settings, which follow a preview and a save as the finishing draft does. */
function renderControls(framing, { frame = { aspect: '16:9', height: 1080 }, source = TAKE, player } = {}) {
  const onPatch = vi.fn();
  const onPreview = vi.fn();
  const onSettle = vi.fn();
  function Harness() {
    const [own, setOwn] = useState(framing);
    const shot = { sceneId: 'door', framing: own ?? undefined, crop: shotCrop(frame, { framing: own }) };
    const keep = (mock) => (id, patch) => { mock(id, patch); setOwn(patch.framing); };
    return <FilmShotFraming shot={shot} projectFit="fit" frameAspect={frame.aspect} frameHeight={frame.height} source={source} player={player}
      onPatch={keep(onPatch)} onPreview={keep(onPreview)} onSettle={onSettle} />;
  }
  render(<Harness />);
  return { onPatch, onPreview, onSettle, last: (mock) => mock.mock.lastCall[1].framing };
}
const slider = (name) => screen.getByRole('slider', { name });
const drag = (name, value) => fireEvent.change(slider(name), { target: { value: String(value) } });
const button = (name) => screen.getByRole('button', { name });
const moveBox = () => screen.getByRole('checkbox', { name: 'Move during the shot' });

describe('FilmShotFraming (#28325)', () => {
  it('zooms a shot that plays whole, and then lets it be placed on both axes', () => {
    const { onPatch, onPreview, onSettle, last } = renderControls(undefined);
    expect(slider('Horizontal')).toBeDisabled();
    drag('Zoom', 150);
    expect(last(onPreview)).toEqual({ fit: 'crop', x: 50, y: 50, zoom: 1.5 });
    expect(slider('Zoom')).toHaveAttribute('aria-valuetext', '150%');
    expect(slider('Horizontal')).toBeEnabled();
    expect(slider('Vertical')).toBeEnabled();
    drag('Vertical', 80);
    expect(last(onPreview)).toEqual({ fit: 'crop', x: 50, y: 80, zoom: 1.5 });
    // Dragging saves nothing until it ends, by pointer or by key.
    expect(onPatch).not.toHaveBeenCalled();
    expect(onSettle).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider('Vertical'));
    fireEvent.keyUp(slider('Zoom'), { key: 'ArrowRight' });
    expect(onSettle).toHaveBeenCalledTimes(2);
    // Back at 100% the crop is the one that was saved before a zoom existed.
    drag('Zoom', 100);
    expect(last(onPreview)).toEqual({ fit: 'crop', x: 50, y: 80 });
    expect(slider('Horizontal')).toBeDisabled();
  });

  it('starts a move where the crop is, edits its end on the last picture and swaps its ends', () => {
    const player = { cueEdge: vi.fn(), playing: false, playStill: vi.fn() };
    const { onPatch, onPreview, last } = renderControls({ fit: 'crop', x: 30, y: 50, zoom: 1.2 }, { player });
    fireEvent.click(moveBox());
    expect(last(onPatch)).toEqual({ fit: 'crop', x: 30, y: 50, zoom: 1.2, to: { x: 30, y: 50, zoom: 1.2 } });
    expect(player.cueEdge).not.toHaveBeenCalled();
    drag('Zoom at the end', 200);
    drag('Horizontal at the end', 90);
    expect(last(onPreview)).toEqual({ fit: 'crop', x: 30, y: 50, zoom: 1.2, to: { x: 90, y: 50, zoom: 2 } });
    expect(player.cueEdge).toHaveBeenLastCalledWith('end');
    drag('Vertical', 10);
    expect(player.cueEdge).toHaveBeenLastCalledWith('start');
    fireEvent.click(button('Play move'));
    expect(player.playStill).toHaveBeenCalledOnce();
    fireEvent.click(button('Swap start and end'));
    expect(last(onPatch)).toEqual({ fit: 'crop', x: 90, y: 50, zoom: 2, to: { x: 30, y: 10, zoom: 1.2 } });
    fireEvent.click(moveBox());
    expect(last(onPatch)).toEqual({ fit: 'crop', x: 90, y: 50, zoom: 2 });
    expect(screen.queryByRole('button', { name: 'Swap start and end' })).toBeNull();
  });

  it('goes straight to a corner from 100%, where the position of the start shows nothing', () => {
    const { onPreview, last } = renderControls({ fit: 'crop', x: 50, y: 50, to: { x: 50, y: 50, zoom: 1.5 } });
    drag('Horizontal at the end', 100);
    expect(last(onPreview)).toEqual({ fit: 'crop', x: 100, y: 50, to: { x: 100, y: 50, zoom: 1.5 } });
    expect(slider('Horizontal')).toBeDisabled();
    // A start that is enlarged has a place of its own.
    drag('Zoom', 120);
    drag('Horizontal', 40);
    expect(last(onPreview)).toEqual({ fit: 'crop', x: 40, y: 50, zoom: 1.2, to: { x: 100, y: 50, zoom: 1.5 } });
  });

  it('gives an end its position back when one drag takes its zoom to 100% and up again', () => {
    const framing = { fit: 'crop', x: 20, y: 30, zoom: 1.5, to: { x: 80, y: 60, zoom: 1.5 } };
    const { onPreview, last } = renderControls(framing);
    for (const name of ['Zoom', 'Zoom at the end']) {
      drag(name, 100);
      drag(name, 150);
      expect(last(onPreview), name).toEqual(framing);
      fireEvent.pointerUp(slider(name));
    }
    // A drag that ends at 100% gives the position up.
    drag('Zoom', 100);
    fireEvent.pointerUp(slider('Zoom'));
    drag('Zoom', 150);
    expect(last(onPreview)).toEqual({ ...framing, x: 80, y: 60 });
  });

  it('makes a move of its own of a split half when its inner end changes, and not when the outer one does', () => {
    const half = { fit: 'crop', x: 50, y: 50, zoom: 1.5, to: { x: 20, y: 50, zoom: 2 } };
    for (const [part, name, left] of [
      [{ from: 0, to: 0.25 }, 'Zoom', { from: 0, to: 0.25 }],
      [{ from: 0, to: 0.25 }, 'Zoom at the end', undefined],
      [{ from: 0.25, to: 1 }, 'Zoom', undefined],
      [{ from: 0.25, to: 1 }, 'Zoom at the end', { from: 0.25, to: 1 }],
      // The middle of three parts still goes on at the end that did not change.
      [{ from: 0.25, to: 0.5 }, 'Zoom', { from: 0, to: 0.5 }],
    ]) {
      const { onPreview, last } = renderControls({ ...half, part });
      drag(name, 180);
      expect(last(onPreview).part, `${name} of ${part.from} to ${part.to}`).toEqual(left);
      cleanup();
    }
    const { onPatch, last } = renderControls({ ...half, part: { from: 0, to: 0.25 } });
    fireEvent.click(button('Center'));
    expect(last(onPatch)).toEqual({ ...half, to: { x: 50, y: 50, zoom: 2 } });
  });

  it('keeps the stretch of a split move, turned round by Swap, and drops it with the move', () => {
    const first = { fit: 'crop', x: 50, y: 50, zoom: 1.5, to: { x: 20, y: 50, zoom: 2 }, part: { from: 0, to: 0.25 } };
    const { onPatch, last } = renderControls(first);
    fireEvent.click(button('Swap start and end'));
    const swapped = last(onPatch);
    expect(swapped.part).toEqual({ from: 0.75, to: 1 });
    for (const share of [0, 0.3, 1]) expect(framingAt(swapped, share).x).toBeCloseTo(framingAt(first, 1 - share).x, 6);
    fireEvent.click(moveBox());
    expect(last(onPatch)).toEqual({ fit: 'crop', x: 20, y: 50, zoom: 2 });
  });

  it.each([
    [TAKE, { zoom: 1 }, false], [TAKE, { zoom: 1.01 }, true], [size(3840, 2160), { zoom: 2 }, false], [size(3840, 2160), { zoom: 2.1 }, true],
    [size(3840, 2160), { to: { x: 50, y: 50, zoom: 2.1 } }, true], [size(1280, 720), { zoom: 1 }, false],
  ])('warns when a take of %o is enlarged beyond its own size by %o: %s', (source, more, warned) => {
    renderControls({ fit: 'crop', x: 50, y: 50, ...more }, { source });
    expect(screen.queryAllByText('The picture is enlarged beyond its own size')).toHaveLength(warned ? 1 : 0);
  });

  it('waits for the size of the take, and offers no Play beside a clip', () => {
    renderControls({ fit: 'crop', x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } }, { source: null, player: { cueEdge: vi.fn(), playing: false, playStill: null } });
    expect(slider('Zoom')).toBeDisabled();
    expect(moveBox()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Play move' })).toBeNull();
  });
});
