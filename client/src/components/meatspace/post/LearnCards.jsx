import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, GraduationCap, Play, Plus, Trash2 } from '../../icons';
import {
  addLearnCards,
  addStarterDeck,
  createLearnDeck,
  deleteLearnCard,
  deleteLearnDeck,
  getLearnDeck,
  getLearnDecks,
  getStarterDecks,
} from '../../../services/apiMeatspace.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import { SkeletonCard, SkeletonRegion, SkeletonRows } from '../../ui/Skeleton';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import useListResource from '../../../hooks/useListResource';
import { formatDateShort, plural } from '../../../lib/formatters.js';
import LearnCardForm from './LearnCardForm';
import ColorSwatch from './ColorSwatch';
import { countDueCards, countNewCards } from './constants';
import { Link } from '../../../lib/router/index.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const PRACTICE_COUNT = 10;
const ICON_BUTTON = 'min-h-[44px] min-w-[44px] shrink-0 inline-flex items-center justify-center rounded-lg text-port-text-muted hover:text-port-text transition-colors';

const fetchDecks = () => getLearnDecks({ silent: true });
const fetchStarters = () => getStarterDecks({ silent: true });

// Cards are practiced in the shared POST runner, as a training run.
const practiceRun = (deckId) => ({
  training: true,
  drills: [{ type: 'learn-cards', domain: 'learn', config: { count: PRACTICE_COUNT, ...(deckId ? { deckId } : {}) } }],
});

function Header({ title, onBack }) {
  return (
    <div className="flex items-center gap-2">
      <button type="button" aria-label="Back" onClick={onBack} className={ICON_BUTTON}><ChevronLeft size={20} /></button>
      <GraduationCap size={24} className="shrink-0 text-teal-400" />
      <h2 className="min-w-0 break-words text-xl font-bold text-port-text">{title}</h2>
    </div>
  );
}

function practiceButtonLabel(dueCount, newAvailableCount) {
  const dueToServe = Math.min(dueCount, PRACTICE_COUNT);
  const newToServe = Math.min(newAvailableCount, Math.max(0, PRACTICE_COUNT - dueToServe));
  if (dueToServe > 0 && newToServe > 0) return `Review ${dueToServe} due + ${newToServe} new`;
  if (dueToServe > 0) return `Review ${plural(dueToServe, 'due card')}`;
  if (newToServe > 0) return `Introduce ${plural(newToServe, 'new card')}`;
  return 'Extra practice';
}

function PracticeButton({ dueCount, newAvailableCount = 0, onClick }) {
  return (
    <button type="button" onClick={onClick} className="port-btn port-btn-primary min-h-11 flex gap-1.5">
      <Play size={14} />
      {practiceButtonLabel(dueCount, newAvailableCount)}
    </button>
  );
}

/** Learn decks at `/post/learn`, one deck at `/post/learn/:deckId`. */
export default function LearnCards({ deckId, onOpenDeck, onExitDeck, onBack, onPractice }) {
  return deckId
    ? <LearnDeck deckId={deckId} onExit={onExitDeck} onPractice={onPractice} />
    : <LearnDeckList onOpenDeck={onOpenDeck} onBack={onBack} onPractice={onPractice} />;
}

function LearnDeckList({ onOpenDeck, onBack, onPractice }) {
  const { items: decks, setItems: setDecks, state, error, retry } = useListResource(fetchDecks);
  const [adding, setAdding] = useState(false);
  const dueCount = countDueCards(decks);
  const newCount = countNewCards(decks);
  const newRemainingToday = decks.length > 0 && typeof decks[0].newRemainingToday === 'number'
    ? decks[0].newRemainingToday
    : newCount;
  const newAvailableToday = Math.min(newCount, newRemainingToday);
  const showForm = adding;
  const addRef = useSwapFocus(showForm);

  async function handleCreate(input) {
    const deck = await createLearnDeck(input, { silent: true });
    toast.success(`${plural(deck.cardCount, 'card')} added`);
    onOpenDeck(deck.id);
  }

  return (
    <div className="max-w-2xl space-y-4">
      <Header title="Learn" onBack={onBack} />
      <p className="text-sm text-port-text-muted">
        Learn new facts from your own cards. Each card comes back after 1, 3, 7, 30 and 90 days while you keep recalling it, and the next day when you miss it.
      </p>

      {state === 'loading' && (
        <SkeletonRegion label="Loading Learn decks" className="space-y-2">
          <SkeletonRows rows={3} columnWidthClasses={['flex-1', 'w-16']} />
        </SkeletonRegion>
      )}
      {state === 'error' && <ListLoadError what="Learn decks" error={error} onRetry={retry} />}
      {state === 'ready' && decks.length === 0 && (
        <p className="text-sm text-port-text-muted">
          You have no cards yet. Pick a starter deck below, create a custom deck, or{' '}
          <Link to="/post/launcher?start=one" className="py-3 text-port-accent hover:underline">do a one-minute drill</Link>.
        </p>
      )}

      {decks.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {dueCount > 0 || newAvailableToday > 0
              ? <PracticeButton dueCount={dueCount} newAvailableCount={newAvailableToday} onClick={() => onPractice(practiceRun())} />
              : (
                <p className="text-sm text-port-text-muted">
                  {newCount > 0
                    ? `No cards due right now. Daily new-card limit reached (${plural(newCount, 'new card')} waiting).`
                    : 'No cards are due right now.'}
                </p>
              )}
            {!showForm && (
              <button ref={addRef} type="button" onClick={() => setAdding(true)} className="port-btn port-btn-secondary min-h-11 flex gap-1.5">
                <Plus size={14} />
                New deck
              </button>
            )}
          </div>
          <ul className="space-y-2">
            {decks.map((deck) => (
              <li key={deck.id}>
                <button
                  type="button"
                  onClick={() => onOpenDeck(deck.id)}
                  className="flex min-h-11 w-full items-center gap-3 rounded-lg border border-port-border bg-port-card p-3 text-left transition-colors hover:border-port-accent/50"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium text-port-text">{deck.title}</span>
                    <span className="block text-xs text-port-text-muted">
                      {plural(deck.cardCount, 'card')}, {deck.learnedCount} learned{deck.recallPct != null && `, ${deck.recallPct}% recalled in 30 days`}
                    </span>
                  </span>
                  {(deck.dueCount > 0 || deck.newCount > 0) && (
                    <span className="flex shrink-0 flex-wrap items-center justify-end gap-2 text-sm">
                      {deck.dueCount > 0 && <span className="text-port-accent">{deck.dueCount} due</span>}
                      {deck.newCount > 0 && <span className="text-port-text-muted">{deck.newCount} new</span>}
                    </span>
                  )}
                  <ChevronRight size={16} className="shrink-0 text-port-text-muted" />
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {state === 'ready' && (
        <StarterDecks
          decks={decks}
          canIntroduceToday={!(decks.length > 0 && decks[0].newRemainingToday === 0)}
          onAdded={(deck) => setDecks([...decks, deck])}
          onPractice={onPractice}
          onOpenDeck={onOpenDeck}
        />
      )}

      {state === 'ready' && decks.length === 0 && !showForm && (
        <div>
          <button
            ref={addRef}
            type="button"
            onClick={() => setAdding(true)}
            className="port-btn port-btn-secondary min-h-11 flex gap-1.5"
          >
            <Plus size={14} />
            Create custom deck
          </button>
        </div>
      )}

      {showForm && (
        <LearnCardForm ref={addRef} withTitle submitLabel="Create deck" onSubmit={handleCreate} onCancel={() => setAdding(false)} />
      )}
    </div>
  );
}

/** Shipped decks not added yet, each ready to add and practice immediately. */
function StarterDecks({ decks, canIntroduceToday = true, onAdded, onPractice, onOpenDeck }) {
  const { items: starters, state, error, retry } = useListResource(fetchStarters);
  const [adding, setAdding] = useState(null);
  const available = starters.filter((starter) => !decks.some((deck) => deck.starterId === starter.id));

  async function add(starter, afterAdd) {
    setAdding({ id: starter.id, mode: afterAdd });
    // A failed add is reported by the request layer and leaves the row in place.
    const deck = await addStarterDeck(starter.id).catch(() => null);
    setAdding(null);
    if (!deck) return;
    toast.success(`${plural(deck.cardCount, 'card')} added`);
    onAdded(deck);
    const deckNewCount = deck.newCount ?? deck.cardCount;
    const deckNewAvailable = typeof deck.newRemainingToday === 'number'
      ? Math.min(deckNewCount, deck.newRemainingToday)
      : deckNewCount;
    if (afterAdd === 'practice' && (deck.dueCount > 0 || deckNewAvailable > 0)) {
      onPractice?.(practiceRun(deck.id));
    } else if (afterAdd === 'open' || afterAdd === 'practice') {
      onOpenDeck?.(deck.id);
    }
  }

  if (state === 'error') return <ListLoadError what="starter decks" error={error} onRetry={retry} />;
  if (available.length === 0) return null;
  return (
    <section aria-labelledby="starter-decks" className="space-y-2">
      <h3 id="starter-decks" className="text-sm font-medium text-port-text">Starter decks</h3>
      <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
        {available.map((starter) => {
          const isAddingPractice = adding?.id === starter.id && adding?.mode === 'practice';
          const isAddingOpen = adding?.id === starter.id && adding?.mode === 'open';
          return (
            <li key={starter.id} className="flex flex-col sm:flex-row sm:items-center gap-3 p-3">
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm text-port-text">{starter.title}</span>
                <span className="block text-xs text-port-text-muted">{starter.description} {plural(starter.cardCount, 'card')}.</span>
              </span>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {canIntroduceToday && (
                  <button
                    type="button"
                    disabled={adding !== null}
                    onClick={() => add(starter, 'practice')}
                    aria-label={`Add and practice ${starter.title}`}
                    className="port-btn port-btn-tint min-h-11 shrink-0 flex gap-1.5"
                  >
                    <Play size={14} aria-hidden="true" />
                    {isAddingPractice ? 'Adding...' : 'Add and practice'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={adding !== null}
                  onClick={() => add(starter, 'open')}
                  aria-label={`Add ${starter.title} only`}
                  className="port-btn port-btn-secondary min-h-11 shrink-0 flex gap-1.5"
                >
                  <Plus size={14} aria-hidden="true" />
                  {isAddingOpen ? 'Adding...' : 'Add only'}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// Color cards share a prompt, so their answer tells them apart.
const cardName = (card) => (card.color ? card.answer : card.prompt);

function cardStatus(card) {
  if (card.state === 'new') return 'New';
  if (card.state === 'due') return 'Due now';
  if (card.state === 'learned') return 'Learned';
  return `Next ${formatDateShort(card.nextReviewAt)}`;
}

function LearnDeck({ deckId, onExit, onPractice }) {
  const [deck, setDeck] = useState(null);
  const [error, setError] = useState(null);
  const [adding, setAdding] = useState(false);
  const addRef = useSwapFocus(adding);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const load = useCallback(() => {
    setError(null);
    return getLearnDeck(deckId, { silent: true }).then(setDeck, setError);
  }, [deckId]);
  useEffect(() => { load(); }, [load]);

  async function handleAdd({ cards }) {
    const updated = await addLearnCards(deckId, cards, { silent: true });
    const added = updated.cardCount - deck.cardCount;
    setDeck(updated);
    setAdding(false);
    toast.success(added > 0 ? `${plural(added, 'card')} added` : 'Those cards are already in this deck');
  }

  // A failed delete is reported by the request layer and leaves the row in place.
  const removeCard = (cardId) => deleteLearnCard(deckId, cardId).then(setDeck, () => {});
  const removeDeck = () => deleteLearnDeck(deckId).then(onExit, () => {});

  if (!deck) {
    return (
      <div className="max-w-2xl space-y-4">
        <Header title={error?.status === 404 ? 'Deck not found' : 'Learn'} onBack={onExit} />
        {error?.status === 404 && <p role="status" className="text-sm text-port-text-muted">This deck may have been deleted.</p>}
        {error && error.status !== 404 && <ListLoadError what="this deck" error={error} onRetry={load} />}
        {!error && (
          <SkeletonRegion label="Loading Learn deck" className="space-y-3">
            <SkeletonCard titleWidthClass="w-1/2" lineWidths={['w-3/4', 'w-1/3']} />
            <SkeletonRows rows={4} columnWidthClasses={['flex-1', 'w-20']} />
          </SkeletonRegion>
        )}
      </div>
    );
  }

  const newCount = deck.newCount || 0;
  const introducedCount = Math.max(0, deck.cardCount - newCount);
  const newRemainingToday = typeof deck.newRemainingToday === 'number' ? deck.newRemainingToday : newCount;
  const newAvailableToday = Math.min(newCount, newRemainingToday);
  const canExtraPractice = deck.dueCount === 0 && newAvailableToday === 0 && introducedCount > 0;
  const canPractice = deck.dueCount > 0 || newAvailableToday > 0 || canExtraPractice;
  const isCapBlockedUnopened = deck.cardCount > 0 && !canPractice && newCount > 0;

  return (
    <div className="max-w-2xl space-y-4">
      <Header title={deck.title} onBack={onExit} />
      <p className="text-sm text-port-text-muted">
        {plural(deck.cardCount, 'card')}, {deck.dueCount} due{newCount > 0 ? `, ${newCount} new` : ''}, {deck.learnedCount} learned.
        {newCount > 0 && newAvailableToday > 0 && ` Up to ${plural(newAvailableToday, 'new card')} available to introduce today.`}
        {isCapBlockedUnopened && ' Daily new-card limit reached for today. Come back tomorrow to introduce cards from this deck.'}
        {!isCapBlockedUnopened && newCount > 0 && newAvailableToday === 0 && ' Daily new-card limit reached for today.'}
        {canExtraPractice && ' Extra practice reviews already-introduced cards only and does not change when a card comes back.'}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {canPractice && (
          <PracticeButton
            dueCount={deck.dueCount}
            newAvailableCount={newAvailableToday}
            onClick={() => onPractice(practiceRun(deck.id))}
          />
        )}
        {!adding && (
          <button ref={addRef} type="button" onClick={() => setAdding(true)} className="port-btn port-btn-secondary min-h-11 flex gap-1.5">
            <Plus size={14} />
            Add cards
          </button>
        )}
        {isConfirming('deck') ? (
          <ConfirmButtonPair
            prompt="Delete deck and its history?"
            confirmIcon={Trash2}
            ariaLabel={`Confirm delete ${deck.title}`}
            onConfirm={() => confirmDelete(removeDeck)}
            onCancel={cancelDelete}
          />
        ) : (
          <button type="button" onClick={() => requestDelete('deck')} className="port-btn port-btn-secondary min-h-11 flex gap-1.5">
            <Trash2 size={14} />
            Delete deck
          </button>
        )}
      </div>

      {adding && <LearnCardForm ref={addRef} submitLabel="Add cards" onSubmit={handleAdd} onCancel={() => setAdding(false)} />}

      <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
        {deck.cards.map((card) => (
          <li key={card.id} className="flex flex-wrap items-center gap-2 py-1 pl-3 pr-1">
            <div className="min-w-0 flex-1 py-1 text-sm">
              <p className="break-words text-port-text">
                {card.color && <ColorSwatch color={card.color} className="mr-1.5 h-3.5 w-6 align-middle" />}{card.prompt}
              </p>
              <p className="break-words text-port-text-muted">{card.answer}</p>
              <p className="text-xs text-port-text-muted">{cardStatus(card)}</p>
            </div>
            {isConfirming(card.id) ? (
              <ConfirmButtonPair
                prompt="Delete?"
                confirmIcon={Trash2}
                ariaLabel={`Confirm delete ${cardName(card)}`}
                onConfirm={() => confirmDelete(() => removeCard(card.id))}
                onCancel={cancelDelete}
              />
            ) : (
              <button type="button" aria-label={`Delete ${cardName(card)}`} onClick={() => requestDelete(card.id)} className={ICON_BUTTON}>
                <Trash2 size={14} />
              </button>
            )}
          </li>
        ))}
        {deck.cards.length === 0 && <li className="px-3 py-2 text-sm text-port-text-muted">This deck has no cards.</li>}
      </ul>
    </div>
  );
}
