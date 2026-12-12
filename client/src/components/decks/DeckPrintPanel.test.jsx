import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiDecks.js', () => ({
  downloadDeckPrintPdf: vi.fn(async () => ({ blob: new Blob(['%PDF-1.7']), filename: 'night-deck-print.pdf' })),
}));
vi.mock('../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));

import { downloadDeckPrintPdf } from '../../services/apiDecks.js';
import DeckPrintPanel from './DeckPrintPanel';

const card = (key, name, extra = {}) => ({ id: key, key, name, imageRefs: [`${key}.png`], primaryImageRef: null, ...extra });
const deck = {
  id: 'deck-1',
  name: 'Night Deck',
  kind: 'playing',
  cardSize: { width: 1104, height: 1536 },
  cards: [
    card('hearts-A', 'Ace of Hearts', { approvedImageRef: 'hearts-A.png' }),
    card('hearts-2', 'Two of Hearts'),
    card('back', 'Card back'),
  ],
};

describe('DeckPrintPanel', () => {
  it('plans poker-size sheets with backs, names unapproved cards and downloads the PDF', async () => {
    render(<DeckPrintPanel deck={deck} />);
    expect(screen.getByText(/2 to print · 9 per US Letter sheet · 1 sheet, each followed by its back — print double-sided and flip on long edge/)).toBeInTheDocument();
    expect(screen.getByText(/1 of 2 cards are not approved yet/)).toBeInTheDocument();
    expect(screen.getByText('The deck has a rendered back.')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Approved only'));
    expect(screen.getByText(/1 to print · 9 per US Letter sheet/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Card size'), { target: { value: 'tarot' } });
    fireEvent.click(screen.getByRole('button', { name: /download print pdf/i }));
    await waitFor(() => expect(downloadDeckPrintPdf).toHaveBeenCalledWith('deck-1', expect.objectContaining({ trim: 'tarot', approvedOnly: '1', paper: 'letter' })));
  });
});
