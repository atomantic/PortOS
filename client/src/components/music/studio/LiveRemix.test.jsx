import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { readStudio, writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { busValue } from '../../../../../server/lib/songSynth/songSynthEngine.js';
import { validateSynthScore } from '../synthPlayer';
import LiveRemix from './LiveRemix';

afterEach(cleanup);
const source = writeStudio('export default song({bpm:120,bars:4},{bass:note("f2").room(0.2),pad:note("c4")});',
  { patches: [{ track: 'bass', layer: 0, effects: { width: 0.8 }, automation: { delay: { points: [[0, 0.3]] } } }] });
const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
function setup() {
  const controls = { setRemix: vi.fn(), position: vi.fn(() => 1), seek: vi.fn() };
  const onChange = vi.fn();
  const view = render(<LiveRemix playing score={load(source)} {...{ source, controls, onChange }} />);
  return { ...view, controls, onChange };
}
const turn = (name, value) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const click = (text) => fireEvent.click(screen.getByText(text));

it('monitors without writing, then records a dial, lever and switch and reopens the timed mix', () => {
  const { controls, onChange } = setup();
  turn('Room', '0.4');
  expect(controls.setRemix).toHaveBeenLastCalledWith('bass', 0, { room: 0.4 });
  expect(screen.getByLabelText('Live buslpf')).toHaveAttribute('aria-valuetext', '20000');
  click('Record moves');
  expect(screen.getByRole('status')).toHaveTextContent('Recording moves.');
  controls.position.mockReturnValue(3);
  turn('Room', '0.76');
  turn('Level', '0.31');
  click('Mono bass');
  controls.position.mockReturnValue(2);
  turn('Level', '1.2');
  click('Finish pass');
  expect(screen.getByRole('status')).toHaveTextContent('Pass recorded.');
  click('Replay pass');
  expect(screen.getByRole('status')).toHaveTextContent('Replaying the pass.');
  expect(controls.seek).toHaveBeenCalledWith(0);
  expect(onChange).not.toHaveBeenCalled();
  click('Apply pass to song');
  const code = onChange.mock.calls[0][0];
  const mix = load(code).tracks[0].layers[0].bus;
  expect(busValue(mix.room, 0.2, 0)).toBe(0.2);
  expect(busValue(mix.room, 0.6, 0)).toBe(0.4);
  expect(busValue(mix.room, 1.6, 0)).toBe(0.76);
  expect(busValue(mix.volume, 1.4, 1)).toBe(1.2);
  expect(busValue(mix.volume, 1.6, 1)).toBe(0.31);
  expect(busValue(mix.lowwidth, 1.6, 1)).toBe(0);
  expect(mix.width).toBe(0.8);
  expect(readStudio(code).patches[0].automation.delay).toEqual({ points: [[0, 0.3]] });
});

it('discards the preview and clears the selected layer on exit', () => {
  const { controls, onChange, unmount } = setup();
  turn('Remix layer', '1');
  click('Record moves');
  click('Bit crush');
  click('Discard / reset');
  expect(controls.setRemix).toHaveBeenLastCalledWith('pad', 0, null);
  turn('Heat', '0.8');
  unmount();
  expect(controls.setRemix).toHaveBeenLastCalledWith('pad', 0, null);
  expect(onChange).not.toHaveBeenCalled();
});

it('performs across layers, punch previews preserve the repeating source and reset clears every monitor', () => {
  const settings = readStudio(source);
  settings.patches[0].automation.delay = { shape: 'bezier', repeat: 1, points: [[0, 0.1, 0.3], [1, 0.7]] };
  settings.macros = [{ name: 'Bloom', targets: [
    { track: 'bass', layer: 0, key: 'delay', low: 0, high: 1 },
    { track: 'pad', layer: 0, key: 'buslpf', low: 9000, high: 1000 },
  ] }];
  const code = writeStudio(source, settings);
  const score = load(code);
  const controls = { setRemix: vi.fn(), position: vi.fn(() => 4), seek: vi.fn() };
  const onChange = vi.fn();
  render(<LiveRemix playing source={code} {...{ score, controls, onChange }} />);
  click('Punch in');
  click('Record moves');
  turn('Perform Bloom', '0.75');
  expect(controls.setRemix).toHaveBeenCalledWith('pad', 0, { buslpf: 3000 });
  turn('Remix layer', '1');
  controls.position.mockReturnValue(5);
  turn('Room', '0.4');
  controls.position.mockReturnValue(6);
  click('Finish pass');
  click('Replay pass');
  expect(controls.seek).toHaveBeenCalledWith(3);
  click('Apply pass to song');
  const mix = load(onChange.mock.calls[0][0]);
  const delay = mix.tracks[0].layers[0].bus.delay;
  const pad = mix.tracks[1].layers[0].bus;
  expect(busValue(delay, 2.2, 0)).toBe(0.75);
  for (const bar of [1.9, 3.2]) expect(busValue(delay, bar, 0)).toBe(busValue(score.tracks[0].layers[0].bus.delay, bar, 0));
  expect(busValue(pad.room, 2.4, 0)).toBe(0);
  expect(busValue(pad.room, 2.6, 0)).toBe(0.4);
  expect(busValue(pad.buslpf, 2.4, 20000)).toBe(3000);
  click('Discard / reset');
  for (const track of ['bass', 'pad']) expect(controls.setRemix).toHaveBeenCalledWith(track, 0, null);
});

it('creates reusable links and prevents ambiguous targets before saving', () => {
  const { onChange } = setup();
  click('Add linked control');
  turn('Control name', 'Distance');
  click('Link target');
  fireEvent.change(screen.getAllByLabelText('Linked effect')[1], { target: { value: 'buslpf' } });
  click('Save mappings to song');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(screen.getAllByLabelText('Linked layer')[1], { target: { value: '1' } });
  click('Save mappings to song');
  expect(load(onChange.mock.calls[0][0]).macros[0]).toMatchObject({ name: 'Distance', targets: [{ track: 'bass' }, { track: 'pad' }] });
});

it('keeps its buttons and their focus when the song takes a saved mapping, and drops a pass made on another version', () => {
  const controls = { setRemix: vi.fn(), position: vi.fn(() => 1), seek: vi.fn() };
  function Host() {
    const [code, setCode] = useState(source);
    return <><button type="button" onClick={() => setCode(source)}>Undo</button>
      <LiveRemix playing score={load(code)} source={code} controls={controls} onChange={setCode} /></>;
  }
  render(<Host />);
  click('Add linked control');
  turn('Control name', 'Distance');
  const save = screen.getByText('Save mappings to song');
  save.focus();
  fireEvent.click(save);
  expect(save).toHaveFocus();
  expect(save).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByLabelText('Control name')).toHaveValue('Distance');

  turn('Room', '0.4');
  expect(screen.getByLabelText('Room')).toHaveValue('0.4');
  click('Undo');
  expect(screen.queryByLabelText('Control name')).toBeNull();
  expect(screen.getByLabelText('Room')).toHaveValue('0.2');
  expect(controls.setRemix).toHaveBeenLastCalledWith('bass', 0, null);
});

it('performs, records and resets mix-group linked controls', () => {
  const settings = {
    groups: [{ name: 'Keys', buslpf: 4000 }],
    patches: [{ track: 'pad', layer: 0, group: 0 }],
    macros: [{ name: 'Bus Sweep', targets: [{ group: 0, key: 'buslpf', low: 500, high: 4500 }] }],
  };
  const code = writeStudio('export default song({bpm:120,bars:4},{bass:note("f2"),pad:note("c4")});', settings);
  const score = load(code);
  const controls = { setRemix: vi.fn(), setGroupRemix: vi.fn(), position: vi.fn(() => 2), seek: vi.fn() };
  const onChange = vi.fn();
  render(<LiveRemix playing source={code} {...{ score, controls, onChange }} />);
  click('Record moves');
  turn('Perform Bus Sweep', '0.75');
  expect(controls.setGroupRemix).toHaveBeenCalledWith(0, { buslpf: 3500 });
  controls.position.mockReturnValue(4);
  click('Finish pass');
  click('Apply pass to song');
  const next = readStudio(onChange.mock.calls[0][0]);
  expect(next.groups[0].automation.buslpf.points[0][1]).toBe(3500);
  click('Discard / reset');
  expect(controls.setGroupRemix).toHaveBeenLastCalledWith(0, null);
});

it('hands the keyboard on when a linked control or its last target goes away', async () => {
  const user = userEvent.setup();
  setup();
  click('Add linked control');
  click('Link target');
  const press = async (button) => { act(() => button.focus()); await user.keyboard('{Enter}'); };
  await press(screen.getAllByText('Unlink')[1]);
  expect(screen.getByText('Link target')).toHaveFocus();
  await press(screen.getByText('Remove control'));
  expect(screen.getByText('Add linked control')).toHaveFocus();
});

it('renders live remix switches with the shared decorative ToggleSwitch inside each switch button', () => {
  setup();
  const monoBass = screen.getByRole('switch', { name: 'Mono bass' });
  expect(monoBass).toHaveAttribute('aria-checked', 'false');
  const track = monoBass.querySelector('.port-toggle-track');
  expect(track).toBeTruthy();
  expect(track).toHaveAttribute('aria-hidden', 'true');
  expect(track).toHaveClass('port-toggle-track-off');
  expect(track.querySelector('.port-toggle-knob')).toBeTruthy();

  fireEvent.click(monoBass);
  expect(monoBass).toHaveAttribute('aria-checked', 'true');
  expect(track).toHaveClass('bg-port-accent');
});

it('keeps the keyboard on a dial when the song pauses, and ignores it until the song plays', () => {
  const controls = { setRemix: vi.fn(), position: vi.fn(() => 1), seek: vi.fn() };
  const show = (playing) => <LiveRemix score={load(source)} source={source} controls={controls} playing={playing} onChange={vi.fn()} />;
  const { rerender } = render(show(true));
  const room = screen.getByLabelText('Room');
  act(() => room.focus());
  rerender(show(false));
  expect(room).toHaveFocus();
  expect(room).toBeEnabled();
  turn('Room', '0.7');
  expect(room).toHaveValue('0.2');
  expect(controls.setRemix).not.toHaveBeenCalled();
  rerender(show(true));
  turn('Room', '0.7');
  expect(controls.setRemix).toHaveBeenLastCalledWith('bass', 0, { room: 0.7 });
});
