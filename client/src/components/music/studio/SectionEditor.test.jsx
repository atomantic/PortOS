import { it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

it('takes the keyboard along with a moved section, and to the next section after Remove', async () => {
  const user = userEvent.setup();
  const source = 'export default song({ bpm:120, bars:4 }, { lead:note("c4") });';
  const { engineScore } = validateSynthScore({ score: compileSongSynth(source) }, source);
  const onChange = vi.fn();
  render(<SectionEditor source={source} original={engineScore} score={engineScore} onChange={onChange} />);
  await user.click(screen.getByText(/^Sections · /));
  await user.click(screen.getByText('Duplicate'));
  await user.click(screen.getAllByText('Duplicate')[1]);
  ['Verse', 'Bridge', 'Outro'].forEach((value, i) => fireEvent.change(screen.getByLabelText(`Section ${i + 1} name`), { target: { value } }));
  const names = () => screen.getAllByRole('group', { name: /^Section / }).map((group) => group.getAttribute('aria-label'));
  const button = (group, name) => within(screen.getByRole('group', { name: group })).getByRole('button', { name });

  act(() => button('Section 3: Outro', 'Earlier').focus());
  await user.keyboard('{Enter}');
  expect(button('Section 2: Outro', 'Earlier')).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(names()).toEqual(['Section 1: Outro', 'Section 2: Verse', 'Section 3: Bridge']);
  expect(button('Section 1: Outro', 'Earlier')).toHaveFocus();
  // At the start the button stays put and does nothing more.
  await user.keyboard('{Enter}');
  expect(names()[0]).toBe('Section 1: Outro');

  act(() => button('Section 1: Outro', 'Later').focus());
  await user.keyboard('{Enter}');
  expect(button('Section 2: Outro', 'Later')).toHaveFocus();

  act(() => button('Section 2: Outro', 'Remove').focus());
  await user.keyboard('{Enter}');
  expect(screen.getByLabelText('Section 2 name')).toHaveFocus();
  expect(screen.getByLabelText('Section 2 name')).toHaveValue('Bridge');
  act(() => button('Section 2: Bridge', 'Remove').focus());
  await user.keyboard('{Enter}');
  expect(screen.getByLabelText('Section 1 name')).toHaveFocus();
  expect(names()).toEqual(['Section 1: Verse']);

  await user.click(screen.getByText('Apply arrangement'));
  expect(onChange.mock.calls[0][0]).not.toContain('"id"');
});
