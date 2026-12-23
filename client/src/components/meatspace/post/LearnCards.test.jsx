import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getLearnDecks: vi.fn(),
  getLearnDeck: vi.fn(),
  createLearnDeck: vi.fn(),
  addLearnCards: vi.fn(),
  deleteLearnCard: vi.fn(),
  deleteLearnDeck: vi.fn(),
}));
vi.mock('../../ui/Toast');

import {
  addLearnCards, createLearnDeck, deleteLearnCard, deleteLearnDeck, getLearnDeck, getLearnDecks,
} from '../../../services/apiMeatspace.js';
import LearnCards from './LearnCards';

const deck = (overrides = {}) => ({
  id: 'deck-1', title: 'Example deck', cardCount: 2, dueCount: 1, learnedCount: 0, recallPct: null,
  cards: [
    { id: 'card-1', prompt: 'Prompt one', answer: 'Alpha', state: 'due', nextReviewAt: '2026-03-02T12:00:00.000Z' },
    { id: 'card-2', prompt: 'Prompt two', answer: 'Beta', state: 'scheduled', nextReviewAt: '2026-03-09T12:00:00.000Z' },
  ],
  ...overrides,
});

function renderPage(props = {}) {
  const handlers = { onOpenDeck: vi.fn(), onExitDeck: vi.fn(), onBack: vi.fn(), onPractice: vi.fn() };
  render(<LearnCards {...handlers} {...props} />);
  return handlers;
}
const pasteCards = (text) => fireEvent.change(screen.getByLabelText('Cards'), { target: { value: text } });

beforeEach(() => vi.resetAllMocks());

describe('Learn deck list', () => {
  it('creates a deck from a pasted list and says which lines it leaves out', async () => {
    getLearnDecks.mockResolvedValue([]);
    createLearnDeck.mockResolvedValue(deck());
    const { onOpenDeck } = renderPage();
    fireEvent.change(await screen.findByLabelText('Deck name'), { target: { value: ' Example deck ' } });
    pasteCards('Prompt one | Alpha\nno answer here\nPrompt two :: Beta');
    expect(screen.getByText('2 cards ready')).toBeInTheDocument();
    expect(screen.getByText(/Line 2 will be left out/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Create deck' }));
    await waitFor(() => expect(onOpenDeck).toHaveBeenCalledWith('deck-1'));
    expect(createLearnDeck.mock.calls[0][0]).toEqual({
      title: 'Example deck',
      cards: [{ prompt: 'Prompt one', answer: 'Alpha' }, { prompt: 'Prompt two', answer: 'Beta' }],
    });
  });

  it('loads a chosen file and names the deck after it', async () => {
    getLearnDecks.mockResolvedValue([]);
    renderPage();
    await screen.findByLabelText('Deck name');
    const file = new File(['Prompt one\tAlpha'], 'example-list.tsv', { type: 'text/tab-separated-values' });
    fireEvent.change(screen.getByLabelText('Card list file'), { target: { files: [file] } });
    expect(await screen.findByText('1 card ready')).toBeInTheDocument();
    expect(screen.getByLabelText('Deck name')).toHaveValue('example-list');
  });

  it('keeps the pasted text when saving fails', async () => {
    getLearnDecks.mockResolvedValue([]);
    createLearnDeck.mockRejectedValue(new Error('Example failure'));
    const { onOpenDeck } = renderPage();
    fireEvent.change(await screen.findByLabelText('Deck name'), { target: { value: 'Example deck' } });
    pasteCards('Prompt one | Alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Create deck' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Example failure');
    expect(screen.getByLabelText('Cards')).toHaveValue('Prompt one | Alpha');
    expect(onOpenDeck).not.toHaveBeenCalled();
  });

  it('starts training on the due cards of every deck', async () => {
    getLearnDecks.mockResolvedValue([deck(), deck({ id: 'deck-2', title: 'Other deck', dueCount: 2 })]);
    const { onPractice } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Practice 3 cards' }));
    expect(onPractice).toHaveBeenCalledWith({ training: true, drills: [{ type: 'learn-cards', domain: 'learn', config: { count: 10 } }] });
  });

  it('shows a failed read as an error, not as an empty page', async () => {
    getLearnDecks.mockRejectedValueOnce(new Error('Example outage')).mockResolvedValue([deck()]);
    renderPage();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByLabelText('Deck name')).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText('Example deck')).toBeInTheDocument();
  });
});

describe('one Learn deck', () => {
  it('practices, extends and trims the deck from server responses', async () => {
    getLearnDeck.mockResolvedValue(deck());
    addLearnCards.mockResolvedValue(deck({ cardCount: 3, cards: [...deck().cards, { id: 'card-3', prompt: 'Prompt three', answer: 'Gamma', state: 'new' }] }));
    deleteLearnCard.mockResolvedValue(deck({ cardCount: 1, cards: [deck().cards[1]] }));
    const { onPractice } = renderPage({ deckId: 'deck-1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Practice 1 card' }));
    expect(onPractice.mock.calls[0][0].drills[0].config).toEqual({ count: 10, deckId: 'deck-1' });

    fireEvent.click(screen.getByRole('button', { name: 'Add cards' }));
    pasteCards('Prompt three | Gamma');
    fireEvent.click(within(screen.getByLabelText('Cards').closest('form')).getByRole('button', { name: 'Add cards' }));
    expect(await screen.findByText('Prompt three')).toBeInTheDocument();
    expect(addLearnCards.mock.calls[0].slice(0, 2)).toEqual(['deck-1', [{ prompt: 'Prompt three', answer: 'Gamma' }]]);

    fireEvent.click(screen.getByRole('button', { name: 'Delete Prompt one' }));
    expect(deleteLearnCard).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Prompt one')).toBeNull());
    expect(deleteLearnCard).toHaveBeenCalledWith('deck-1', 'card-1');
  });

  it('leaves for the list only after the deck is really deleted', async () => {
    getLearnDeck.mockResolvedValue(deck());
    deleteLearnDeck.mockRejectedValueOnce(new Error('Example failure')).mockResolvedValue({ id: 'deck-1' });
    const { onExitDeck } = renderPage({ deckId: 'deck-1' });
    const confirm = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Delete deck' }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    };
    await confirm();
    await waitFor(() => expect(deleteLearnDeck).toHaveBeenCalledTimes(1));
    expect(onExitDeck).not.toHaveBeenCalled();
    await confirm();
    await waitFor(() => expect(onExitDeck).toHaveBeenCalled());
  });

  it('explains a stale deck link', async () => {
    getLearnDeck.mockRejectedValue(Object.assign(new Error('Learn deck not found'), { status: 404 }));
    renderPage({ deckId: 'gone' });
    expect(await screen.findByText('Deck not found')).toBeInTheDocument();
  });
});
