import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  click('Record moves');
  controls.position.mockReturnValue(3);
  turn('Room', '0.76');
  turn('Level', '0.31');
  click('Mono bass');
  controls.position.mockReturnValue(2);
  turn('Level', '1.2');
  click('Finish pass');
  click('Replay pass');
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
