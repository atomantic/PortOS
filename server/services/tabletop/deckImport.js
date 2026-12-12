/**
 * Seed a tabletop card game from a deck: a Decks record (its art, approvals and back carried over) or a standard playing or tarot roster.
 *
 * A Decks record is where a deck gets its coherent look (one style guide,
 * one layout clause, sample-based style analysis, per-card review), so a card
 * game built on a standard deck designs the deck there and imports it here.
 * Every imported card keeps its source (`deckId` + roster key): importing the
 * same deck again refreshes those cards' names and art in place, leaving the
 * designer's own rules text and notes alone. A roster import has no art yet
 * and uses a synthetic source id so it, too, refreshes instead of duplicating.
 */

import { ServerError } from '../../lib/errorHandler.js';
import {
  cardActiveImageRef, cardApproved, DECK_BACK_KEY, DECK_KIND, DECK_KIND_LABELS, deckCardRoster,
} from '../../lib/deckTemplates.js';
import { PRINT_CARD_TRIMS } from '../../lib/print/printLayout.js';
import {
  TABLETOP_COMPONENT_KIND, TABLETOP_ITEM_STATUS, TABLETOP_LIMITS as L,
} from '../../lib/tabletop/tabletopTemplates.js';
import { importComponents, requireTabletopGame } from './records.js';

// Tarot runs taller than the tabletop card default (poker).
const sizeFor = (kind) => (kind === DECK_KIND.TAROT ? { widthMm: PRINT_CARD_TRIMS.tarot.widthMm, heightMm: PRINT_CARD_TRIMS.tarot.heightMm } : null);

function fromDeck(deck, { approvedOnly }) {
  const group = deck.name.slice(0, L.COMPONENT_GROUP_MAX);
  return deck.cards
    .filter((card) => card.key === DECK_BACK_KEY || !approvedOnly || cardApproved(card))
    .map((card) => {
      const active = cardActiveImageRef(card);
      const refs = active ? [...card.imageRefs.filter((r) => r !== active), active] : [...card.imageRefs];
      return {
        kind: TABLETOP_COMPONENT_KIND.CARD,
        name: card.name,
        group,
        quantity: 1,
        text: '',
        notes: '',
        prompt: (card.prompt || '').slice(0, L.COMPONENT_PROMPT_MAX),
        size: sizeFor(deck.kind),
        status: cardApproved(card) ? TABLETOP_ITEM_STATUS.APPROVED : TABLETOP_ITEM_STATUS.DRAFT,
        imageRefs: refs.slice(-L.IMAGE_REFS_MAX),
        primaryImageRef: active,
        cardBack: card.key === DECK_BACK_KEY,
        source: { deckId: deck.id, cardKey: card.key },
      };
    });
}

function fromRoster(kind) {
  const group = `${kind === DECK_KIND.TAROT ? 'Tarot' : 'Standard'} deck`;
  return deckCardRoster(kind).map((card) => ({
    kind: TABLETOP_COMPONENT_KIND.CARD,
    name: card.name,
    group,
    quantity: 1,
    text: '',
    notes: '',
    prompt: card.motif || '',
    size: sizeFor(kind),
    status: TABLETOP_ITEM_STATUS.DRAFT,
    imageRefs: [],
    primaryImageRef: null,
    cardBack: card.key === DECK_BACK_KEY,
    source: { deckId: `roster-${kind}`, cardKey: card.key },
  }));
}

/** @returns {Promise<{ game: object, added: number, updated: number, source: string }>} */
export async function importDeckIntoTabletop(id, { deckId, roster, approvedOnly = false }) {
  await requireTabletopGame(id);
  if (roster) {
    const result = await importComponents(id, fromRoster(roster));
    console.log(`🎲 tabletop ${id}: ${DECK_KIND_LABELS[roster]} roster imported (${result.added} added, ${result.updated} refreshed)`);
    return { ...result, source: `${DECK_KIND_LABELS[roster]} roster` };
  }
  const { getDeck } = await import('../decks.js');
  const deck = await getDeck(deckId);
  if (!deck) throw new ServerError('Deck not found', { status: 404, code: 'NOT_FOUND' });
  const entries = fromDeck(deck, { approvedOnly });
  const result = await importComponents(id, entries);
  console.log(`🎲 tabletop ${id}: deck "${deck.name}" imported (${result.added} added, ${result.updated} refreshed)`);
  return { ...result, source: deck.name };
}
