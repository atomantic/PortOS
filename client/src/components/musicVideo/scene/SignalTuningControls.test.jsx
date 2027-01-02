import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SIGNAL_PRESETS, normalizeSignalTuning } from '../../../../../server/lib/musicVideo/signalTuning.js';
import SignalTuningControls from './SignalTuningControls.jsx';

const field = name => screen.getByLabelText(`Effect 2 ${name}`);
const change = (name, value) => fireEvent.change(field(name), { target: { value } });

it('previews slider motion, keeps the latest sibling settings and saves just once at release', () => {
  const onCommit = vi.fn();
  const onPreview = vi.fn();
  const editor = mix => <SignalTuningControls index={1} glitch={{ tuning: { mix } }} onPreview={onPreview} onCommit={onCommit} />;
  const view = render(editor(10));
  change('Position', '17');
  change('Position', '38');
  expect(onPreview).toHaveBeenLastCalledWith({ tuning: normalizeSignalTuning({ mix: 10, position: 38 }) });
  expect(onCommit).not.toHaveBeenCalled();
  view.rerender(editor(56));
  expect(field('Position')).toHaveAttribute('aria-valuetext', '38%');
  fireEvent.pointerUp(field('Position'));
  fireEvent.blur(field('Position'));
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ tuning: normalizeSignalTuning({ mix: 56, position: 38 }) });
});

it('supports dial drags, keyboard steps and cancellation even as previews flow back into the panel', () => {
  const save = vi.fn();
  function Editor() {
    const [saved, setSaved] = useState({ tuning: { speed: 0 } });
    const [draft, preview] = useState(null);
    return <SignalTuningControls index={1} glitch={draft ?? saved} onPreview={preview}
      onCommit={patch => { save(patch); setSaved(patch); preview(null); }} />;
  }
  render(<Editor />);
  const dial = field('Speed (Hz)');
  const pointer = { pointerId: 1, isPrimary: true, button: 0 };
  fireEvent.pointerDown(dial, { ...pointer, clientY: 100 });
  fireEvent.pointerMove(dial, { ...pointer, clientY: 85 });
  fireEvent.pointerMove(dial, { ...pointer, clientY: 70 });
  expect(dial).toHaveAttribute('aria-valuetext', '3 Hz');
  expect(save).not.toHaveBeenCalled();
  fireEvent.pointerUp(dial, pointer);
  fireEvent.blur(dial);
  expect(save).toHaveBeenCalledExactlyOnceWith({ tuning: normalizeSignalTuning({ speed: 3 }) });
  change('Waves', '2.75');
  fireEvent.keyUp(field('Waves'), { key: 'ArrowUp' });
  expect(save).toHaveBeenLastCalledWith({ tuning: normalizeSignalTuning({ speed: 3, waves: 2.75 }) });
  change('Waves', '5');
  fireEvent.pointerCancel(field('Waves'));
  fireEvent.blur(field('Waves'));
  expect(field('Waves')).toHaveValue('2.75');
  expect(save).toHaveBeenCalledTimes(2);
});

it('switches axes and tint scope independently, enables dormant tint on selection, and resets the full treatment', () => {
  const save = vi.fn();
  function Editor() {
    const [glitch, setGlitch] = useState({});
    return <SignalTuningControls index={1} glitch={glitch} onCommit={patch => { save(patch); setGlitch(patch); }} />;
  }
  render(<Editor />);
  change('Preset', 'bend');
  const bend = SIGNAL_PRESETS.find(preset => preset.id === 'bend').tuning;
  expect(save).toHaveBeenCalledExactlyOnceWith({ tuning: bend });
  expect(field('Horizontal band')).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(field('Vertical band'));
  change('Color shift', 'band');
  fireEvent.click(field('Green tint'));
  expect(field('Preset')).toHaveValue('');
  const custom = { ...bend, axis: 'vertical', zone: 'band', color: '#16ed83', mix: 90 };
  expect(save).toHaveBeenLastCalledWith({ tuning: custom });
  fireEvent.input(field('Custom tint'), { target: { value: '#412233' } });
  expect(save).toHaveBeenCalledTimes(4);
  change('Custom tint', '#412233');
  expect(save).toHaveBeenLastCalledWith({ tuning: { ...custom, color: '#412233' } });
  fireEvent.blur(field('Custom tint'));
  expect(save).toHaveBeenCalledTimes(5);
  fireEvent.click(field('Reset tuning'));
  expect(save).toHaveBeenLastCalledWith({ tuning: normalizeSignalTuning() });
});

it('uses blur as a fallback and clears a drag that returns to its starting position', () => {
  const onCommit = vi.fn();
  const onPreview = vi.fn();
  render(<SignalTuningControls index={1} glitch={{ tuning: { amount: 10 } }} onCommit={onCommit} onPreview={onPreview} />);
  change('Intensity', '30');
  change('Intensity', '10');
  fireEvent.blur(field('Intensity'));
  expect(onPreview).toHaveBeenLastCalledWith(null);
  expect(onCommit).not.toHaveBeenCalled();
  change('Travel', '-40');
  fireEvent.blur(field('Travel'));
  expect(onCommit).toHaveBeenCalledExactlyOnceWith({ tuning: normalizeSignalTuning({ amount: 10, travel: -40 }) });
});

it('saves the moving dropout preset and adjusts its streaks independently', () => {
  const save = vi.fn();
  const editor = tuning => <SignalTuningControls index={1} glitch={{ tuning }} onCommit={save} />;
  const view = render(editor());
  fireEvent.change(screen.getByRole('combobox', { name: /preset/i }), { target: { value: 'dropouts' } });
  const { tuning } = save.mock.calls[0][0];
  expect(tuning).toMatchObject({ dropouts: 38, travel: -76, axis: 'horizontal' });
  view.rerender(editor(tuning));
  change('Thickness', '3');
  fireEvent.pointerUp(field('Thickness'));
  expect(save).toHaveBeenLastCalledWith({ tuning: { ...tuning, thickness: 3 } });
});
