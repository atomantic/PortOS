import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateStudioScore, writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import FavoritePhrases from './FavoritePhrases';

afterEach(() => { cleanup(); window.localStorage.clear(); });

it('recalls the selected bars of a reordered sketch as a new song after remount', () => {
  const source = writeStudio('export default song({bars:4,bpm:120},{bass:note("<c3 d3 e3 f3>")});', {
    sections: [{ name: 'B', from: 2, to: 4, bpm: 120, endBpm: 90 }, { name: 'A', from: 0, to: 2 }],
  });
  const load = (code) => validateStudioScore(compileSongSynth(code), code).score;
  const view = render(<FavoritePhrases score={load(source)} source={source} loop={[1, 3]} canCapture />);
  fireEvent.click(screen.getByText('Favorite loop'));
  view.unmount();
  const onLoad = vi.fn();
  render(<FavoritePhrases onLoad={onLoad} />);
  fireEvent.click(screen.getByText('Develop'));
  const [item] = onLoad.mock.calls[0];
  expect(item.trackId).toBeUndefined();
  const picked = load(item.code);
  expect(picked.tempos).toEqual([90, 120]);
  expect(picked.tracks[0].layers[0].notes.map((note) => note.n)).toEqual([53, 48]);
  fireEvent.click(screen.getByText('Unfavorite'));
  expect(screen.queryByText('Develop')).toBeNull();
});
