import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  createDeck: vi.fn(), deleteDeck: vi.fn(), listDeckSummaries: vi.fn(), listUniverseSummaries: vi.fn(),
}));
vi.mock('../services/apiDecks.js', () => ({
  createDeck: api.createDeck,
  deleteDeck: api.deleteDeck,
  listDeckSummaries: api.listDeckSummaries,
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({ listUniverseSummaries: api.listUniverseSummaries }));
vi.mock('../components/ui/Toast');

import Decks from './Decks';

const DECKS = [
  { id: 'deck-1', name: 'Tarot Example', kind: 'tarot' },
  { id: 'deck-2', name: 'Playing Sample', kind: 'playing' },
];

describe('Decks search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.listDeckSummaries.mockResolvedValue(DECKS);
    api.listUniverseSummaries.mockResolvedValue([]);
  });

  it('filters decks by name from the search field and clears back to the full list', async () => {
    render(<MemoryRouter><Decks /></MemoryRouter>);
    expect(await screen.findByText('Tarot Example')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search decks' }), { target: { value: 'playing' } });
    expect(screen.queryByText('Tarot Example')).not.toBeInTheDocument();
    expect(screen.getByText('Playing Sample')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search decks' }), { target: { value: 'nothing matches' } });
    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(screen.queryByText('No decks yet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(await screen.findByText('Tarot Example')).toBeInTheDocument();
  });

  it('restores the query from the q URL param on load', async () => {
    render(<MemoryRouter initialEntries={['/decks?q=tarot']}><Decks /></MemoryRouter>);
    expect(await screen.findByText('Tarot Example')).toBeInTheDocument();
    expect(screen.queryByText('Playing Sample')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search decks' })).toHaveValue('tarot');
  });
});
