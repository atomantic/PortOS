import { it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSynthScore } from '../synthPlayer';
import StudioRoll from './StudioRoll';

afterEach(cleanup);

it('writes one layer back to source and reloads its note, sound and automation', () => {
  const source = 'export default song({ bpm:120, bars:2 }, { lead:note("c4 e4"), kick:sound("kick*4") });';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code).engineScore;
  const score = load(source);
  const onChange = vi.fn();
  render(<StudioRoll source={source} score={score} onChange={onChange} />);
  fireEvent.click(screen.getByText(/Piano roll · instrument/));
  fireEvent.click(screen.getByText('Next note'));
  const set = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  set('Pitch', '67');
  set('Velocity', '0.35');
  set('Sound', 'wavetable');
  set('attack', '0.1');
  set('0%', '0.4');
  fireEvent.click(screen.getByText('Apply to song'));
  const edited = load(onChange.mock.calls[0][0]);
  expect(edited.tracks[1]).toEqual(score.tracks[1]);
  const layer = edited.tracks[0].layers[0];
  expect(layer.notes[1]).toMatchObject({ n: 67, s: 'wavetable', p: { velocity: 0.35, attack: 0.1 } });
  expect(layer.bus.volume.curve[0]).toBe(0.4);
});
