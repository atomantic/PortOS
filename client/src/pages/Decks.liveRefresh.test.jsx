import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  createDeck: vi.fn(), deleteDeck: vi.fn(), listDeckSummaries: vi.fn(), getDeck: vi.fn(), listUniverseSummaries: vi.fn(),
  removeDeckSample: vi.fn(), renderDeckCard: vi.fn(), renderDeckCards: vi.fn(), updateDeck: vi.fn(),
  updateDeckCard: vi.fn(), generateDeckPrompts: vi.fn(), deckPromptsProgressUrl: vi.fn(() => ''),
  getDeckPromptStatus: vi.fn(async () => ({ run: null })), cancelDeckPrompts: vi.fn(),
}));
vi.mock('../services/apiDecks.js', () => ({ ...api }));
vi.mock('../services/apiUniverseBuilder.js', () => ({ listUniverseSummaries: api.listUniverseSummaries }));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../hooks/useDeckRenderTarget', () => ({ default: () => ({}) }));
vi.mock('../hooks/useHydratedPreviewRoute', () => ({ default: () => [null, vi.fn()] }));
vi.mock('../hooks/useSseProgress', () => ({ useSseProgress: () => ({ frames: [] }) }));
vi.mock('../components/decks/DeckRenderControls', () => ({ default: () => null }));
vi.mock('../components/decks/DeckCardGrid', () => ({ default: () => null }));
vi.mock('../components/decks/DeckStylePanel', () => ({ default: () => null }));
vi.mock('../components/decks/DeckCardDrawer', () => ({ default: () => null }));
vi.mock('../components/ui/Toast');

import socket from '../services/socket';
import Decks from './Decks';
import DeckDetail from './DeckDetail';

const card = (id, extra = {}) => ({ id, name: id, prompt: 'p', imageRefs: [], ...extra });
const deck = (cards) => ({ id: 'd1', name: 'Test Deck', kind: 'tarot', cards });

beforeEach(() => {
  vi.clearAllMocks();
  socket.removeAllListeners();
  api.listUniverseSummaries.mockResolvedValue([]);
});

describe('Deck detail live refresh', () => {
  const open = () => render(
    <MemoryRouter initialEntries={['/decks/d1']}><Routes><Route path="/decks/:id" element={<DeckDetail />} /></Routes></MemoryRouter>,
  );

  it('shows a render finished elsewhere, keeps unsaved typing, and ignores other decks', async () => {
    api.getDeck.mockResolvedValueOnce(deck([card('c1')]));
    open();
    expect(await screen.findByText(/0\/1 rendered/)).toBeInTheDocument();
    const name = screen.getByLabelText('Deck name');
    fireEvent.change(name, { target: { value: 'Unsaved name' } });

    await act(async () => { socket.emit('deck:changed', { id: 'other' }); });
    expect(api.getDeck).toHaveBeenCalledTimes(1);

    api.getDeck.mockResolvedValueOnce(deck([card('c1', { imageRefs: ['a.png'], primaryImageRef: 'a.png' })]));
    await act(async () => { socket.emit('deck:changed', { id: 'd1' }); });
    expect(await screen.findByText(/1\/1 rendered/)).toBeInTheDocument();
    expect(screen.getByLabelText('Deck name')).toHaveValue('Unsaved name');
  });

  it('reads at most twice for a burst of events', async () => {
    api.getDeck.mockResolvedValueOnce(deck([card('c1')]));
    open();
    await screen.findByText(/0\/1 rendered/);
    let finish;
    api.getDeck.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(deck([card('c1')]));

    await act(async () => { for (let i = 0; i < 5; i += 1) socket.emit('deck:changed', { id: 'd1' }); });
    await act(async () => { finish(deck([card('c1')])); });

    expect(api.getDeck).toHaveBeenCalledTimes(3);
  });

  it('keeps the deck on screen when the background read fails', async () => {
    api.getDeck.mockResolvedValueOnce(deck([card('c1')]));
    open();
    await screen.findByText(/0\/1 rendered/);
    api.getDeck.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { socket.emit('deck:changed', { id: 'd1' }); });
    expect(screen.getByText(/0\/1 rendered/)).toBeInTheDocument();
  });
});

describe('Decks list live refresh', () => {
  it('rereads the list when a deck changes elsewhere', async () => {
    api.listDeckSummaries.mockResolvedValueOnce([{ id: 'd1', name: 'First deck', kind: 'tarot' }]);
    render(<MemoryRouter><Decks /></MemoryRouter>);
    expect(await screen.findByText('First deck')).toBeInTheDocument();

    api.listDeckSummaries.mockResolvedValueOnce([{ id: 'd1', name: 'First deck', kind: 'tarot' }, { id: 'd2', name: 'Synced deck', kind: 'tarot' }]);
    await act(async () => { socket.emit('deck:changed', { id: 'd2' }); });
    expect(await screen.findByText('Synced deck')).toBeInTheDocument();

    api.listDeckSummaries.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { socket.emit('deck:changed', { id: 'd2' }); });
    expect(screen.getByText('Synced deck')).toBeInTheDocument();
  });
});
