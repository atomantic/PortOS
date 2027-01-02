import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SceneGlitches from './SceneGlitches.jsx';
import SceneTransitions from './SceneTransitions.jsx';

const fieldId = name => name;

it('previews one positioned layer and commits once without disturbing timing, tuning or siblings', () => {
  const onChange = vi.fn();
  const onPreview = vi.fn();
  const other = { atSec: 0, style: 'vhs-tear' };
  const layer = { atSec: 1, style: 'signal-tune', wholeShot: true, tuning: { travel: -35 } };
  const editor = effect => <SceneGlitches fieldId={fieldId} scene={{ glitches: [other, effect] }} onChange={onChange} onPreview={onPreview} />;
  const view = render(editor(layer));
  const slider = screen.getByLabelText('Effect 2 placement Vertical');
  fireEvent.change(slider, { target: { value: '-32' } });
  const moved = { ...layer, placement: { x: 0, y: -32, width: 100, height: 100 } };
  expect(onPreview).toHaveBeenLastCalledWith([other, moved], 1);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.pointerUp(slider);
  fireEvent.blur(slider);
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ glitches: [other, moved] });
  view.rerender(editor(moved));
  fireEvent.click(screen.getAllByText('Reset placement')[1]);
  expect(onChange).toHaveBeenLastCalledWith({ glitches: [other, layer] });
});

it('keeps a positioned cut on its own side and clears it when switching to a wipe', () => {
  const onChange = vi.fn();
  const scene = { transitionIn: 'vhs-tear', transitionOut: 'color-block' };
  const editor = shot => <SceneTransitions fieldId={fieldId} scene={shot} onChange={onChange} />;
  const view = render(editor(scene));
  fireEvent.click(screen.getByLabelText('Effect out right half'));
  const patch = { transitionOut: 'color-block', transitionOutPlacement: { x: 25, y: 0, width: 50, height: 100 } };
  expect(onChange).toHaveBeenCalledWith(patch);
  view.rerender(editor({ ...scene, ...patch }));
  fireEvent.change(screen.getByLabelText('Effect out'), { target: { value: 'horizontal-slit' } });
  expect(onChange).toHaveBeenLastCalledWith({ transitionOut: null, transitionOutPlacement: null, wipeOut: { style: 'horizontal-slit' } });
  view.rerender(editor({ wipeOut: { style: 'horizontal-slit', lengthSec: 1 } }));
  fireEvent.change(screen.getByLabelText(/Slit vertical offset/), { target: { value: '-30' } });
  expect(onChange).toHaveBeenLastCalledWith({ wipeOut: { style: 'horizontal-slit', lengthSec: 1, slit: { height: 18, opacity: 100, offsetY: -30 } } });
});
