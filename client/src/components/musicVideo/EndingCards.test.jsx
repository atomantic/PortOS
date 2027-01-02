import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import CreditsEndingCard, { CreditsThumbnail } from './CreditsEndingCard.jsx';
import EndingCard, { EndingThumbnail } from './EndingCard.jsx';

vi.mock('../../services/apiMusicVideo.js', () => ({
  getMusicVideoOutroStats: vi.fn(() => new Promise(() => {})),
  getMusicVideoCreditsPrefill: vi.fn(() => new Promise(() => {})),
}));

// The canvases draw through a 2D context the test DOM does not have; their painters have their own tests.
vi.mock('./StatsOutroCanvas.jsx', () => ({ default: () => null }));
vi.mock('./CreditsOutroCanvas.jsx', () => ({ default: () => null }));

const project ={ id: 'mv-1', scenes: [] };

function Ending({ Thumbnail, Card }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Thumbnail project={project} open={open} onOpen={() => setOpen(true)} />
      {open && <Card project={project} onEditLocal={() => {}} onSave={() => {}} onClose={() => setOpen(false)} />}
    </>
  );
}

describe('ending cards', () => {
  it.each([
    ['cutting room floor', EndingThumbnail, EndingCard, 'Ending · Cutting room floor', 'Close the ending'],
    ['credits', CreditsThumbnail, CreditsEndingCard, 'Ending · Credits', 'Close the credits'],
  ])('opens the %s card, plays it and closes it', (name, Thumbnail, Card, heading, closeLabel) => {
    render(<Ending Thumbnail={Thumbnail} Card={Card} />);
    fireEvent.click(screen.getByRole('button', { name: `Open the ending: ${name}` }));

    expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Play \d+s$/ }));
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: closeLabel }));
    expect(screen.queryByRole('heading', { name: heading })).toBeNull();
  });
});
