import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getLearnDecks: vi.fn(),
  getStarterDecks: vi.fn(),
  addStarterDeck: vi.fn(),
  getLearnDeck: vi.fn(),
  createLearnDeck: vi.fn(),
  addLearnCards: vi.fn(),
  deleteLearnCard: vi.fn(),
  deleteLearnDeck: vi.fn(),
}));
vi.mock('../../ui/Toast');

import {
  addLearnCards, addStarterDeck, createLearnDeck, deleteLearnCard, deleteLearnDeck, getLearnDeck, getLearnDecks, getStarterDecks,
} from '../../../services/apiMeatspace.js';
import { MemoryRouter } from '../../../lib/router/index.js';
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
  render(<MemoryRouter><LearnCards {...handlers} {...props} /></MemoryRouter>);
  return handlers;
}
const pasteCards = (text) => fireEvent.change(screen.getByLabelText('Cards'), { target: { value: text } });

beforeEach(() => {
  vi.resetAllMocks();
  getStarterDecks.mockResolvedValue([]);
});

describe('Learn deck list', () => {
  it('keeps LearnCardForm collapsed behind Create custom deck at zero decks and shows StarterDecks first', async () => {
    getLearnDecks.mockResolvedValue([]);
    getStarterDecks.mockResolvedValue([
      { id: 'one', title: 'Starter one', description: 'About one.', cardCount: 5 },
    ]);
    renderPage();

    const starterHeading = await screen.findByRole('heading', { name: 'Starter decks' });
    const createBtn = screen.getByRole('button', { name: 'Create custom deck' });
    expect(starterHeading.compareDocumentPosition(createBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByLabelText('Deck name')).toBeNull();

    fireEvent.click(createBtn);
    expect(screen.getByLabelText('Deck name')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Deck name')).toBeNull();
  });

  it('creates a deck from a pasted list and says which lines it leaves out', async () => {
    getLearnDecks.mockResolvedValue([]);
    createLearnDeck.mockResolvedValue(deck());
    const { onOpenDeck } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create custom deck' }));
    fireEvent.change(screen.getByLabelText('Deck name'), { target: { value: ' Example deck ' } });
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

  it('adds a starter deck and immediately launches training on Add and practice', async () => {
    getLearnDecks.mockResolvedValue([]);
    getStarterDecks.mockResolvedValue([
      { id: 'one', title: 'Starter one', description: 'About one.', cardCount: 5 },
      { id: 'two', title: 'Starter two', description: 'About two.', cardCount: 6 },
    ]);
    addStarterDeck.mockResolvedValue(deck({ id: 'starter-deck-1', title: 'Starter one', starterId: 'one', dueCount: 5 }));
    const { onPractice, onOpenDeck } = renderPage();
    expect(await screen.findByRole('link', { name: 'do a one-minute drill' })).toHaveAttribute('href', '/post/launcher?start=one');
    fireEvent.click(await screen.findByRole('button', { name: 'Add and practice Starter one' }));
    expect(await screen.findByText('5 due')).toBeInTheDocument();
    expect(addStarterDeck.mock.calls[0][0]).toBe('one');
    expect(onPractice).toHaveBeenCalledWith({
      training: true,
      drills: [{ type: 'learn-cards', domain: 'learn', config: { count: 10, deckId: 'starter-deck-1' } }],
    });
    expect(onOpenDeck).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Add and practice Starter one' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add and practice Starter two' })).toBeInTheDocument();
  });

  it('opens the added starter deck without starting practice on Add only', async () => {
    getLearnDecks.mockResolvedValue([]);
    getStarterDecks.mockResolvedValue([
      { id: 'one', title: 'Starter one', description: 'About one.', cardCount: 5 },
    ]);
    addStarterDeck.mockResolvedValue(deck({ id: 'starter-deck-2', title: 'Starter one', starterId: 'one', dueCount: 5 }));
    const { onPractice, onOpenDeck } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add Starter one only' }));
    await waitFor(() => expect(onOpenDeck).toHaveBeenCalledWith('starter-deck-2'));
    expect(addStarterDeck.mock.calls[0][0]).toBe('one');
    expect(onPractice).not.toHaveBeenCalled();
  });

  it('loads a chosen file and names the deck after it', async () => {
    getLearnDecks.mockResolvedValue([]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create custom deck' }));
    const file = new File(['Prompt one\tAlpha'], 'example-list.tsv', { type: 'text/tab-separated-values' });
    fireEvent.change(screen.getByLabelText('Choose a file'), { target: { files: [file] } });
    expect(await screen.findByText('1 card ready')).toBeInTheDocument();
    expect(screen.getByLabelText('Deck name')).toHaveValue('example-list');
  });

  it('keeps the pasted text when saving fails', async () => {
    getLearnDecks.mockResolvedValue([]);
    createLearnDeck.mockRejectedValue(new Error('Example failure'));
    const { onOpenDeck } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create custom deck' }));
    fireEvent.change(screen.getByLabelText('Deck name'), { target: { value: 'Example deck' } });
    pasteCards('Prompt one | Alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Create deck' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Example failure');
    expect(screen.getByLabelText('Cards')).toHaveValue('Prompt one | Alpha');
    expect(onOpenDeck).not.toHaveBeenCalled();
  });

  it('starts training on the due cards of every deck', async () => {
    getLearnDecks.mockResolvedValue([deck(), deck({ id: 'deck-2', title: 'Other deck', dueCount: 2 })]);
    const { onPractice } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Review 3 due cards' }));
    expect(onPractice).toHaveBeenCalledWith({ training: true, drills: [{ type: 'learn-cards', domain: 'learn', config: { count: 10 } }] });
  });

  it('displays due reviews and available new cards distinctly on the deck list', async () => {
    getLearnDecks.mockResolvedValue([
      deck({ id: 'deck-new', title: 'Starter deck', cardCount: 27, dueCount: 0, newCount: 27, newRemainingToday: 5 }),
      deck({ id: 'deck-mixed', title: 'Mixed deck', cardCount: 12, dueCount: 2, newCount: 10, newRemainingToday: 5 }),
    ]);
    renderPage();
    expect(await screen.findByRole('button', { name: 'Review 2 due + 5 new' })).toBeInTheDocument();
    expect(screen.getByText('27 new')).toBeInTheDocument();
    expect(screen.getByText('2 due')).toBeInTheDocument();
    expect(screen.getByText('10 new')).toBeInTheDocument();
  });

  it('offers Introduce N new cards when only unintroduced cards are available and notes when the daily cap is reached', async () => {
    getLearnDecks.mockResolvedValueOnce([
      deck({ id: 'deck-new', title: 'Starter deck', cardCount: 94, dueCount: 0, newCount: 94, newRemainingToday: 5 }),
    ]);
    const { onPractice } = renderPage();
    const introBtn = await screen.findByRole('button', { name: 'Introduce 5 new cards' });
    expect(screen.queryByText(/94 due/)).toBeNull();
    expect(screen.getByText('94 new')).toBeInTheDocument();
    fireEvent.click(introBtn);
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
    fireEvent.click(await screen.findByRole('button', { name: 'Review 1 due card' }));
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

  it('hides Extra practice and explains the daily cap for an unopened deck when daily quota is exhausted', async () => {
    getLearnDeck.mockResolvedValue(deck({
      cardCount: 10,
      dueCount: 0,
      newCount: 10,
      newRemainingToday: 0,
      learnedCount: 0,
      cards: Array.from({ length: 10 }, (_, idx) => ({
        id: `new-${idx + 1}`,
        prompt: `Prompt ${idx + 1}`,
        answer: `Answer ${idx + 1}`,
        state: 'new',
        nextReviewAt: '2026-03-02T12:00:00.000Z',
      })),
    }));
    renderPage({ deckId: 'deck-unopened' });
    expect(await screen.findByText(/0 due, 10 new, 0 learned/)).toBeInTheDocument();
    expect(screen.getByText(/Daily new-card limit reached for today\. Come back tomorrow to introduce cards from this deck\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Extra practice/i })).toBeNull();
  });

  it('offers Extra practice for already-introduced cards only when daily cap is reached on a partially introduced deck', async () => {
    getLearnDeck.mockResolvedValue(deck({
      cardCount: 10,
      dueCount: 0,
      newCount: 5,
      newRemainingToday: 0,
      learnedCount: 0,
    }));
    renderPage({ deckId: 'deck-1' });
    expect(await screen.findByRole('button', { name: 'Extra practice' })).toBeInTheDocument();
    expect(screen.getByText(/0 due, 5 new, 0 learned/)).toBeInTheDocument();
    expect(screen.getByText(/Daily new-card limit reached for today\./)).toBeInTheDocument();
    expect(screen.getByText(/Extra practice reviews already-introduced cards only and does not change when a card comes back\./)).toBeInTheDocument();
  });

  it('hides Add and practice on starter decks when the daily new-card limit is already reached', async () => {
    getLearnDecks.mockResolvedValue([
      deck({ id: 'deck-a', title: 'Deck A', cardCount: 6, dueCount: 0, newCount: 1, newRemainingToday: 0 }),
    ]);
    getStarterDecks.mockResolvedValue([
      { id: 'one', title: 'Starter one', description: 'About one.', cardCount: 10 },
    ]);
    renderPage();
    expect(await screen.findByText(/Daily new-card limit reached/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Add Starter one only' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add and practice Starter one' })).toBeNull();
  });
});
