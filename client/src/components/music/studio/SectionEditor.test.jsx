import { it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSynthScore } from '../synthPlayer';
import SectionEditor from './SectionEditor';
import StudioDeck from './StudioDeck';

afterEach(cleanup);

it('appends a loop and moves it before the theme, then navigates the performed section', () => {
  const source = 'export default song({ bpm:120, bars:4 }, { lead:note("c4") });';
  const load = (code) => validateSynthScore({ score: compileSongSynth(code) }, code);
  const original = load(source).engineScore;
  const onChange = vi.fn();
  const view = render(<SectionEditor source={source} original={original} score={original} loop={[1, 3]} onChange={onChange} />);
  fireEvent.click(screen.getByText('Append selected loop'));
  fireEvent.click(screen.getAllByText('Earlier')[1]);
  fireEvent.change(screen.getAllByLabelText('Beats')[0], { target: { value: '3' } });
  fireEvent.click(screen.getByText('Apply arrangement'));
  const { score } = load(onChange.mock.calls[0][0]);
  expect(score.bars).toBe(6);
  const seek = vi.fn();
  view.rerender(<StudioDeck score={score} controls={{ seek }} />);
  fireEvent.click(screen.getByText('3 · Theme'));
  expect(seek).toHaveBeenCalledWith(3);
});
