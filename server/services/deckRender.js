/**
 * Deck rendering — queue one image job per card through the shared media
 * queue, tagged `deckCard` so `deckRenderHook` files the finished gallery
 * image back onto the card even when no client is watching.
 *
 * The backend resolves through the render-target ladder
 * (`RENDER_TARGET.DECK`): per-request mode → the deck's own `imageMode` /
 * `imageModelId` pin → Media Gen Settings → Defaults "Deck card renders" default →
 * the install-wide mode.
 */

import { RENDER_TARGET } from '../lib/renderTargets.js';
import { composeCardRenderPrompt } from '../lib/deckTemplates.js';
import { ServerError } from '../lib/errorHandler.js';
import { getDeck, markCardsRenderQueued } from './decks.js';
import { renderRecordParts } from './recordPartRenders.js';

/**
 * Select which cards a render request covers: an explicit id list, else every
 * card; `onlyMissing` drops cards that already have an image. Cards with no
 * prompt are always skipped — a blank subject would render the layout clause
 * alone, and the client shows them as "needs a prompt".
 */
export function selectCardsToRender(cards, { cardIds, onlyMissing = false } = {}) {
  const wanted = Array.isArray(cardIds) && cardIds.length ? new Set(cardIds) : null;
  return cards.filter((card) => {
    if (wanted && !wanted.has(card.id)) return false;
    if (!card.prompt) return false;
    if (onlyMissing && card.imageRefs.length) return false;
    return true;
  });
}

/**
 * @returns {Promise<{ mode, jobs: [{ cardId, key, jobId }], skipped: number }>}
 */
export async function renderDeckCards(deckId, { cardIds, onlyMissing = false, mode: requestedMode, model, seed } = {}) {
  const deck = await getDeck(deckId);
  const targets = selectCardsToRender(deck.cards, { cardIds, onlyMissing });
  if (!targets.length) {
    throw new ServerError('No cards to render — write or generate prompts first.', { status: 400, code: 'DECK_NO_RENDERABLE_CARDS' });
  }

  const { mode, jobIds } = await renderRecordParts({
    record: deck, request: { mode: requestedMode, model }, target: RENDER_TARGET.DECK, parts: targets,
    refusal: {
      message: 'Deck rendering requires a queueable image backend (local, codex, grok or agy) — pin one on the deck or in Media Gen Settings → Defaults',
      code: 'DECK_EXTERNAL_UNSUPPORTED',
    },
    owner: 'decks', noun: 'card renders', idKey: 'cardId',
    saveStamps: (stamps) => markCardsRenderQueued(deck.id, stamps),
    jobParams: (card) => {
      const { prompt, negativePrompt, promptAdditions } = composeCardRenderPrompt(deck, card);
      return {
        prompt,
        negativePrompt: negativePrompt || undefined,
        ...(promptAdditions.length ? { promptAdditions } : {}),
        width: deck.cardSize.width,
        height: deck.cardSize.height,
        ...(seed != null ? { seed } : {}),
        // Destination tag the completion hook files the render by.
        deckCard: { deckId: deck.id, cardId: card.id, key: card.key },
      };
    },
  });
  console.log(`🃏 deck render "${deck.name}": ${jobIds.length} card(s) queued mode=${mode}`);
  return {
    mode,
    jobs: targets.map((card, index) => ({ cardId: card.id, key: card.key, jobId: jobIds[index] })),
    skipped: deck.cards.length - targets.length,
  };
}
