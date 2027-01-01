/**
 * MeatSpace POST - Learn decks: user-chosen prompt/answer cards on expanding recall intervals.
 *
 * Cards run on the shared review state machine in `meatspacePostReview.js` with a
 * faster plan. The first practice of a card introduces it: it sets the schedule
 * but is not recall evidence, because nothing has been learned yet. Every later
 * due review counts once, on its first attempt. Answers to cards that are not due
 * (extra practice, a repeated submit, a second card row in one task) change nothing.
 *
 * Card text is private user content. Only `getLearnMetrics` feeds the PortOS
 * Metrics report, and it returns counts and percentages.
 *
 * Storage: `file-primary` — `data/meatspace/post-learn-decks.json`, beside the
 * other POST practice files. Machine-local, never federated, covered by the
 * `data/` backup. Created on the first deck, so an install without it has none.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { atomicWrite, PATHS, ensureDir, readJSONFile } from '../../lib/fileUtils.js';
import { unreadableStoreError } from '../../lib/jsonIo.js';
import { isPlainObject } from '../../lib/objects.js';
import { ServerError } from '../../lib/errorHandler.js';
import { LEARN_DRILL_TYPES } from '../../lib/post/postDrillTypes.js';
import { LEARN_LIMITS, isLearnAnswerCorrect, learnCardKey } from '../../lib/post/postLearnCards.js';
import { isLocalDay, todayInTimezone } from '../../lib/timezone.js';
import { getUserTimezone } from '../userTimezone.js';
import { scrubLearnCardContent } from '../postRunStore.js';
import { MAX_REVIEW_HISTORY, applyReviewResult, isReviewDue } from './meatspacePostReview.js';
// Shipped decks, added only when the user asks for one.
import starterDecks from '../../../data.reference/meatspace/post-starter-decks.json' with { type: 'json' };

const DECKS_FILE = join(PATHS.meatspace, 'post-learn-decks.json');
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COUNT = 10;
export const DAILY_NEW_CARD_CAP = 5;

// One pass per interval, then a final pass after the longest one retires the card.
export const INTERVALS_DAYS = [1, 3, 7, 30, 90];
const LEARN_REVIEW_PLAN = Object.freeze({
  intervalsDays: INTERVALS_DAYS,
  refreshDays: 1,
  permanentPasses: INTERVALS_DAYS.length + 1,
});
const LEARN_RETENTION_DAYS = 7;
const METRICS_WINDOW_DAYS = 30;

const queueDeckWrite = createFileWriteQueue();

async function loadDeckStore() {
  const data = await readJSONFile(DECKS_FILE, { decks: [] }, { allowArray: false, strict: true });
  if (!isPlainObject(data) || !Array.isArray(data.decks)) {
    throw unreadableStoreError(DECKS_FILE);
  }
  const lastDeletedAt = typeof data.lastDeletedAt === 'string' && !Number.isNaN(Date.parse(data.lastDeletedAt))
    ? data.lastDeletedAt
    : null;
  return { decks: data.decks, lastDeletedAt };
}

async function loadDecks() {
  return (await loadDeckStore()).decks;
}

async function saveDeckStore({ decks, lastDeletedAt = null }) {
  await ensureDir(PATHS.meatspace, { mode: 0o700 });
  const payload = lastDeletedAt ? { decks, lastDeletedAt } : { decks };
  await atomicWrite(DECKS_FILE, payload, { mode: 0o600, dirMode: 0o700 });
}

const notFound = (what) => new ServerError(`${what} not found`, { status: 404, code: 'NOT_FOUND' });

function findDeck(decks, deckId) {
  const deck = decks.find(candidate => candidate.id === deckId);
  if (!deck) throw notFound('Learn deck');
  return deck;
}

// A card's own fields: what is shown, what is right, an optional swatch and other right spellings.
const cardFields = ({ prompt, answer, color, accept }) => ({
  prompt,
  answer,
  ...(color ? { color } : {}),
  ...(accept ? { accept } : {}),
});

const newCard = (card, nowIso) => ({
  id: randomUUID(),
  ...cardFields(card),
  addedAt: nowIso,
  firstPracticedAt: null,
  // First recall review taken at least a week after the introduction.
  weekCheck: null,
  review: { reviewStage: -1, status: 'fresh', nextReviewAt: nowIso, verificationPasses: 0, reviewHistory: [] },
});

/**
 * Due by the user's local day, not the exact instant: with one-day intervals an
 * evening review would otherwise not be back for the next morning's session.
 * Unintroduced cards (`!firstPracticedAt`) are in state `new`, never `due`.
 */
function isCardDue(card, now, timezone) {
  if (!card.firstPracticedAt) return false;
  if (card.review.status === 'permanent') return false;
  if (isReviewDue(card.review, now)) return true;
  return todayInTimezone(timezone, new Date(card.review.nextReviewAt)) <= todayInTimezone(timezone, now);
}

/** Count cards introduced on the user's current local day across all decks. */
function countNewIntroducedToday(decks, now, timezone) {
  const today = todayInTimezone(timezone, now);
  let count = 0;
  for (const deck of decks) {
    for (const card of deck.cards) {
      if (isLocalDay(card.firstPracticedAt, timezone, today)) count += 1;
    }
  }
  return count;
}

const remainingNewToday = (introducedToday) => Math.max(0, DAILY_NEW_CARD_CAP - introducedToday);

const percent = (part, total) => (total ? Math.round((part / total) * 100) : null);
const windowStart = (now) => now.getTime() - METRICS_WINDOW_DAYS * DAY_MS;
const isInWindow = (value, cutoff, nowMs) => {
  const ms = Date.parse(value ?? '');
  return !Number.isNaN(ms) && ms >= cutoff && ms <= nowMs;
};

/** First-attempt recall over the window's due reviews, without each card's introduction. */
function summarizeRecall(cards, now) {
  const nowMs = now.getTime();
  const cutoff = windowStart(now);
  const reviews = cards.flatMap(card => card.review.reviewHistory
    .filter(review => review.date !== card.firstPracticedAt && isInWindow(review.date, cutoff, nowMs)));
  return { reviews: reviews.length, recallPct: percent(reviews.filter(review => review.passed).length, reviews.length) };
}

function cardState(card, now, timezone) {
  if (card.review.status === 'permanent') return 'learned';
  if (!card.firstPracticedAt) return 'new';
  return isCardDue(card, now, timezone) ? 'due' : 'scheduled';
}

function presentDeck(deck, now, timezone, { withCards = false, newIntroducedToday = 0 } = {}) {
  return {
    id: deck.id,
    title: deck.title,
    ...(deck.starterId ? { starterId: deck.starterId } : {}),
    createdAt: deck.createdAt,
    cardCount: deck.cards.length,
    dueCount: deck.cards.filter(card => cardState(card, now, timezone) === 'due').length,
    newCount: deck.cards.filter(card => cardState(card, now, timezone) === 'new').length,
    newIntroducedToday,
    newRemainingToday: remainingNewToday(newIntroducedToday),
    learnedCount: deck.cards.filter(card => card.review.status === 'permanent').length,
    recallPct: summarizeRecall(deck.cards, now).recallPct,
    ...(withCards ? {
      cards: deck.cards.map(card => ({
        id: card.id,
        ...cardFields(card),
        state: cardState(card, now, timezone),
        nextReviewAt: card.review.nextReviewAt,
      })),
    } : {}),
  };
}

export async function listLearnDecks(now = new Date()) {
  const [decks, timezone] = await Promise.all([loadDecks(), getUserTimezone()]);
  const newIntroducedToday = countNewIntroducedToday(decks, now, timezone);
  return decks.map(deck => presentDeck(deck, now, timezone, { newIntroducedToday }));
}

export async function getLearnDeck(deckId, now = new Date()) {
  const [decks, timezone] = await Promise.all([loadDecks(), getUserTimezone()]);
  const newIntroducedToday = countNewIntroducedToday(decks, now, timezone);
  return presentDeck(findDeck(decks, deckId), now, timezone, { withCards: true, newIntroducedToday });
}

// One queued load → edit → save; `edit` returns the deck to show, if any.
async function editDecks(edit, now, { recordDeletion = false } = {}) {
  const timezone = await getUserTimezone();
  return queueDeckWrite(async () => {
    const store = await loadDeckStore();
    const nowIso = now.toISOString();
    const deck = edit(store.decks, nowIso);
    if (recordDeletion) {
      const prevMs = Date.parse(store.lastDeletedAt ?? '');
      if (Number.isNaN(prevMs) || now.getTime() >= prevMs) {
        store.lastDeletedAt = nowIso;
      }
    }
    await saveDeckStore(store);
    const newIntroducedToday = countNewIntroducedToday(store.decks, now, timezone);
    return deck && presentDeck(deck, now, timezone, { withCards: true, newIntroducedToday });
  });
}

/** Create a deck. A starter deck already added comes back as it is, with its progress. */
export async function createLearnDeck({ title, cards, starterId }, now = new Date()) {
  return editDecks((decks, nowIso) => {
    const existing = starterId && decks.find(deck => deck.starterId === starterId);
    if (existing) return existing;
    const deck = { id: randomUUID(), title, ...(starterId ? { starterId } : {}), createdAt: nowIso, cards: cards.map(card => newCard(card, nowIso)) };
    decks.push(deck);
    console.log(`🗂️ Learn deck created: ${deck.id} (${deck.cards.length} cards)`);
    return deck;
  }, now);
}

export const listStarterDecks = () => starterDecks.decks.map(({ id, title, description, cards }) => ({ id, title, description, cardCount: cards.length }));

export async function addStarterDeck(starterId, now = new Date()) {
  const starter = starterDecks.decks.find(({ id }) => id === starterId);
  if (!starter) throw notFound('Starter deck');
  return createLearnDeck({ title: starter.title, cards: starter.cards, starterId }, now);
}

/** Add cards to a deck. A card already in it is left alone, so re-pasting an extended list keeps earned progress. */
export async function addLearnCards(deckId, cards, now = new Date()) {
  return editDecks((decks, nowIso) => {
    const deck = findDeck(decks, deckId);
    const known = new Set(deck.cards.map(learnCardKey));
    const added = cards.filter(card => !known.has(learnCardKey(card)));
    if (deck.cards.length + added.length > LEARN_LIMITS.cardsPerDeck) {
      throw new ServerError(`A deck holds at most ${LEARN_LIMITS.cardsPerDeck} cards. Start another deck for the rest.`, { status: 400, code: 'LEARN_DECK_FULL' });
    }
    deck.cards.push(...added.map(card => newCard(card, nowIso)));
    return deck;
  }, now);
}

export async function deleteLearnCard(deckId, cardId, now = new Date()) {
  const deck = await editDecks((decks) => {
    const target = findDeck(decks, deckId);
    const index = target.cards.findIndex(card => card.id === cardId);
    if (index < 0) throw notFound('Learn card');
    target.cards.splice(index, 1);
    return target;
  }, now, { recordDeletion: true });
  await scrubLearnCardContent({ cardIds: [cardId] });
  return deck;
}

export async function deleteLearnDeck(deckId, now = new Date()) {
  let cardIds = [];
  await editDecks((decks) => {
    const deck = findDeck(decks, deckId);
    cardIds = deck.cards.map(card => card.id);
    decks.splice(decks.indexOf(deck), 1);
  }, now, { recordDeletion: true });
  if (cardIds.length) await scrubLearnCardContent({ cardIds });
  console.log(`🗂️ Learn deck deleted: ${deckId}`);
  return { id: deckId };
}

/**
 * Pick up to `newQuota` unintroduced cards across `targetDecks` in round-robin
 * passes, ordering eligible decks by fewest already-introduced cards first and
 * breaking ties by deck creation order.
 */
function pickNewCardsRoundRobin(targetDecks, newQuota, now, timezone) {
  if (newQuota <= 0) return [];
  const eligible = [];
  for (let index = 0; index < targetDecks.length; index += 1) {
    const deck = targetDecks[index];
    const newCards = deck.cards
      .filter(card => cardState(card, now, timezone) === 'new')
      .map(card => ({ card, deckTitle: deck.title }));
    if (!newCards.length) continue;
    eligible.push({
      index,
      createdAtMs: Date.parse(deck.createdAt ?? ''),
      introducedCount: deck.cards.length - newCards.length,
      newCards,
      cursor: 0,
    });
  }
  eligible.sort((a, b) => {
    if (a.introducedCount !== b.introducedCount) return a.introducedCount - b.introducedCount;
    if (!Number.isNaN(a.createdAtMs) && !Number.isNaN(b.createdAtMs) && a.createdAtMs !== b.createdAtMs) {
      return a.createdAtMs - b.createdAtMs;
    }
    return a.index - b.index;
  });
  const picked = [];
  let progressed = true;
  while (picked.length < newQuota && progressed) {
    progressed = false;
    for (const entry of eligible) {
      if (picked.length >= newQuota) break;
      if (entry.cursor < entry.newCards.length) {
        picked.push(entry.newCards[entry.cursor]);
        entry.cursor += 1;
        progressed = true;
      }
    }
  }
  return picked;
}

/**
 * Build a Learn drill: due introduced cards (most overdue first), then backfill
 * at most `newRemainingToday` unintroduced cards up to `count`. When `deckId` is
 * omitted, new cards are allocated round-robin across eligible decks ordered by
 * fewest already-introduced cards first (tie-breaking by creation order). When
 * nothing is due and no daily new-card slots remain, serves already-introduced
 * cards only as extra practice, which is scored on screen but never introduces
 * more cards or moves a schedule. Null when there are no cards eligible to
 * practice (empty pool or daily new-card cap reached with no introduced cards in
 * the pool). `selfPaced` keeps the runner untimed and shows the answer after
 * each card.
 */
export async function generateLearnDrill({ count = DEFAULT_COUNT, deckId } = {}, now = new Date()) {
  const [decks, timezone] = await Promise.all([loadDecks(), getUserTimezone()]);
  const targetDecks = deckId ? [findDeck(decks, deckId)] : decks;
  const pool = targetDecks.flatMap(deck => deck.cards.map(card => ({ card, deckTitle: deck.title })));
  if (!pool.length) return null;
  const newIntroducedToday = countNewIntroducedToday(decks, now, timezone);
  const newRemainingToday = remainingNewToday(newIntroducedToday);
  const dueAt = ({ card }) => Date.parse(card.review.nextReviewAt ?? '') || Number.MAX_SAFE_INTEGER;
  const due = pool
    .filter(({ card }) => cardState(card, now, timezone) === 'due')
    .sort((a, b) => dueAt(a) - dueAt(b));
  const duePicked = due.slice(0, count);
  const newQuota = Math.min(newRemainingToday, Math.max(0, count - duePicked.length));
  const newPicked = pickNewCardsRoundRobin(targetDecks, newQuota, now, timezone);
  const scheduledPicked = [...duePicked, ...newPicked];
  const extraPractice = scheduledPicked.length === 0;
  let picked = scheduledPicked;
  if (extraPractice) {
    const introduced = pool.filter(({ card }) => Boolean(card.firstPracticedAt));
    if (!introduced.length) return null;
    picked = [...introduced]
      .sort((a, b) => dueAt(a) - dueAt(b))
      .slice(0, count);
  }
  return {
    type: LEARN_DRILL_TYPES[0],
    config: { count },
    selfPaced: true,
    extraPractice,
    questions: picked.map(({ card, deckTitle }) => ({
      prompt: card.prompt,
      promptLabel: deckTitle,
      expected: card.answer,
      cardId: card.id,
      ...(!card.firstPracticedAt ? { isNew: true } : {}),
      ...(card.color ? { color: card.color } : {}),
      ...(card.accept ? { accept: card.accept } : {}),
    })),
  };
}

const isLearnTask = (task) => LEARN_DRILL_TYPES.includes(task?.type ?? task?.drillType);

/**
 * Re-score Learn tasks from the stored answers; other tasks pass through. A
 * hinted answer is never a first-attempt recall and a skipped card is a miss.
 */
export async function scoreLearnTasks(tasks) {
  if (!tasks.some(isLearnTask)) return tasks;
  const cards = new Map((await loadDecks()).flatMap(deck => deck.cards.map(card => [card.id, card])));
  return tasks.map((task) => {
    if (!isLearnTask(task)) return task;
    const questions = (task.questions || []).map((question) => {
      const card = cards.get(question.cardId);
      const expected = card?.answer ?? question.expected;
      return { ...question, expected, correct: question.hintUsed !== true && isLearnAnswerCorrect(question.answered, expected, card?.accept) };
    });
    const total = questions.length;
    const correct = questions.filter(question => question.correct).length;
    const answered = questions.filter(question => question.answered != null).length;
    return {
      ...task,
      questions,
      questionCount: total,
      correctCount: correct,
      correct: total ? correct === total : null,
      score: percent(correct, total) ?? 0,
      // As for every other drill: accuracy over what was answered, completion for the rest.
      accuracy: answered ? correct / answered : null,
      completion: total ? answered / total : null,
      scorerProvenance: 'server-deterministic',
    };
  });
}

function introduceCard(card, now) {
  const nowIso = now.toISOString();
  card.firstPracticedAt = nowIso;
  card.review = {
    ...card.review,
    lastPracticedAt: nowIso,
    reviewStage: 0,
    status: 'fresh',
    nextReviewAt: new Date(now.getTime() + INTERVALS_DAYS[0] * DAY_MS).toISOString(),
    verificationPasses: 1,
  };
}

function reviewCard(card, passed, now) {
  if (!card.firstPracticedAt) {
    introduceCard(card, now);
    return;
  }
  const nowIso = now.toISOString();
  card.review = applyReviewResult(card.review, passed, now, LEARN_REVIEW_PLAN);
  if (!card.weekCheck && now.getTime() - Date.parse(card.firstPracticedAt) >= LEARN_RETENTION_DAYS * DAY_MS) {
    card.weekCheck = { at: nowIso, passed };
  }
}

/** Advance the schedule of every due or within-cap new card answered in already-scored non-extra-practice tasks, in one write. */
export async function applySessionToLearnCards(tasks, now = new Date()) {
  const questions = tasks
    .filter(task => isLearnTask(task) && task.extraPractice !== true)
    .flatMap(task => task.questions || [])
    .filter(question => question?.unseen !== true);
  if (!questions.length) return { reviewed: 0 };
  const timezone = await getUserTimezone();
  return queueDeckWrite(async () => {
    const store = await loadDeckStore();
    const { decks } = store;
    const cards = new Map(decks.flatMap(deck => deck.cards.map(card => [card.id, card])));
    let introducedToday = countNewIntroducedToday(decks, now, timezone);
    let reviewed = 0;
    for (const question of questions) {
      const card = cards.get(question.cardId);
      if (!card) continue;
      if (isCardDue(card, now, timezone)) {
        reviewCard(card, question.correct === true, now);
        reviewed += 1;
      } else if (cardState(card, now, timezone) === 'new' && introducedToday < DAILY_NEW_CARD_CAP) {
        reviewCard(card, question.correct === true, now);
        introducedToday += 1;
        reviewed += 1;
      }
    }
    if (reviewed) await saveDeckStore(store);
    return { reviewed };
  });
}

function intervalBucketIndex(gapDays) {
  for (let i = INTERVALS_DAYS.length - 1; i >= 0; i -= 1) {
    if (gapDays >= INTERVALS_DAYS[i] - 0.5) return i;
  }
  return 0;
}

function isOnOrBefore(value, nowMs) {
  const ms = Date.parse(value ?? '');
  return Number.isNaN(ms) || ms <= nowMs;
}

function isAfterMs(value, nowMs) {
  const ms = Date.parse(value ?? '');
  return !Number.isNaN(ms) && ms > nowMs;
}

function hasFutureCardReviewActivity(review, history, nowMs) {
  if (isAfterMs(review?.lastReviewedAt, nowMs) || isAfterMs(review?.permanentAt, nowMs)) {
    return true;
  }
  return history.some((entry) => isAfterMs(entry?.date, nowMs));
}

function isCardHistoryTruncated(review, history) {
  if (Number.isInteger(review?.reviewsTaken)) {
    return review.reviewsTaken > history.length;
  }
  return history.length >= MAX_REVIEW_HISTORY;
}

/**
 * Reconstruct a Learn card's state as of `nowMs`:
 *   - Cards introduced after `nowMs` appear unintroduced (`new`).
 *   - Cards with no future review activity are returned as-is (with any future
 *     `weekCheck` stripped) so live snapshots stay exact.
 *   - Cards with future review activity and truncated/incomplete `reviewHistory`
 *     return `reconstructable: false` instead of inventing a day-zero baseline.
 *   - Cards with complete history replay either from pre-introduction stage -1
 *     (when the initial exposure at `firstPracticedAt` is in `reviewHistory`,
 *     preserving failed initial exposures) or from the `introduceCard` baseline.
 */
function cardAsOf(card, nowMs) {
  const firstPracticedMs = Date.parse(card.firstPracticedAt ?? '');
  if (!Number.isNaN(firstPracticedMs) && firstPracticedMs > nowMs) {
    return {
      card: {
        ...card,
        firstPracticedAt: null,
        weekCheck: null,
        review: {
          reviewStage: -1,
          status: 'fresh',
          nextReviewAt: card.addedAt ?? null,
          verificationPasses: 0,
          reviewHistory: [],
        },
      },
      reconstructable: true,
    };
  }
  const history = Array.isArray(card.review?.reviewHistory) ? card.review.reviewHistory : [];
  const causalWeekCheck = isOnOrBefore(card.weekCheck?.at, nowMs) ? card.weekCheck : null;
  if (!hasFutureCardReviewActivity(card.review, history, nowMs)) {
    return {
      card: causalWeekCheck === card.weekCheck ? card : { ...card, weekCheck: causalWeekCheck },
      reconstructable: true,
    };
  }
  if (isCardHistoryTruncated(card.review, history)) {
    return { card: null, reconstructable: false, reason: 'truncated-review-history' };
  }
  if (Number.isNaN(firstPracticedMs) || history.length === 0 || history.some((entry) => Number.isNaN(Date.parse(entry?.date ?? '')))) {
    return { card: null, reconstructable: false, reason: 'incomplete-review-history' };
  }

  // Legacy cards recorded their initial exposure in `reviewHistory` at
  // `firstPracticedAt` via `applyReviewResult` on `reviewStage: -1`; a failed
  // initial exposure yields `verificationPasses: 0` and `needs-refresh`, so we
  // must replay it rather than assuming `introduceCard`'s `verificationPasses: 1`.
  const hasInitialHistoryEntry = history.some((entry) => entry.date === card.firstPracticedAt);
  let replayedReview = hasInitialHistoryEntry
    ? {
      ...card.review,
      lastPracticedAt: null,
      lastReviewedAt: null,
      reviewStage: -1,
      status: 'fresh',
      nextReviewAt: card.addedAt ?? null,
      reviewsPassed: 0,
      reviewsTaken: 0,
      verificationPasses: 0,
      permanentAt: undefined,
      reviewHistory: [],
    }
    : {
      ...card.review,
      lastPracticedAt: card.firstPracticedAt,
      lastReviewedAt: null,
      reviewStage: 0,
      status: 'fresh',
      nextReviewAt: new Date(firstPracticedMs + INTERVALS_DAYS[0] * DAY_MS).toISOString(),
      reviewsPassed: 0,
      reviewsTaken: 0,
      verificationPasses: 1,
      permanentAt: undefined,
      reviewHistory: [],
    };
  for (const entry of history) {
    const t = Date.parse(entry.date);
    if (t > nowMs) continue;
    replayedReview = applyReviewResult(replayedReview, !!entry.passed, new Date(t), LEARN_REVIEW_PLAN);
  }
  return {
    card: {
      ...card,
      weekCheck: causalWeekCheck,
      review: replayedReview,
    },
    reconstructable: true,
  };
}

function summarizeLearnIntervals(cards, now) {
  const nowMs = now.getTime();
  const cutoff = windowStart(now);
  const buckets = INTERVALS_DAYS.map((intervalDays) => ({
    intervalDays,
    cards: 0,
    reviews: 0,
    passed: 0,
  }));
  for (const card of cards) {
    const stage = card.review?.reviewStage;
    const firstPracticedMs = Date.parse(card.firstPracticedAt ?? '');
    const introducedByNow = !Number.isNaN(firstPracticedMs) && firstPracticedMs <= nowMs;
    if (introducedByNow && card.review?.status !== 'permanent' && Number.isInteger(stage) && stage >= 0) {
      const clampedStage = Math.min(INTERVALS_DAYS.length - 1, stage);
      buckets[clampedStage].cards += 1;
    }
    const history = Array.isArray(card.review?.reviewHistory) ? card.review.reviewHistory : [];
    for (let i = 0; i < history.length; i += 1) {
      const entry = history[i];
      if (!entry || entry.date === card.firstPracticedAt) continue;
      const reviewMs = Date.parse(entry.date);
      if (Number.isNaN(reviewMs) || reviewMs < cutoff || reviewMs > nowMs) continue;
      const prevDate = i > 0 ? history[i - 1]?.date : card.firstPracticedAt;
      const prevMs = Date.parse(prevDate ?? '');
      const gapDays = Number.isNaN(prevMs) ? INTERVALS_DAYS[0] : Math.max(0, (reviewMs - prevMs) / DAY_MS);
      const bucket = buckets[intervalBucketIndex(gapDays)];
      bucket.reviews += 1;
      if (entry.passed) bucket.passed += 1;
    }
  }
  return buckets.map(({ intervalDays, cards: cardCount, reviews, passed }) => ({
    intervalDays,
    cards: cardCount,
    reviews,
    passed,
    recallPct: percent(passed, reviews),
  }));
}

/** Aggregate learning outcome over the window. Counts and percentages only, never card or deck text. */
export async function getLearnMetrics(now = new Date()) {
  const nowMs = now.getTime();
  const cutoff = windowStart(now);
  const [{ decks, lastDeletedAt }, timezone] = await Promise.all([loadDeckStore(), getUserTimezone()]);
  let totalSurvivingCards = 0;
  let cardsAdded = 0;
  let unreconstructableCount = 0;
  let unreconstructableReason = null;
  const causalDecks = decks
    .filter(deck => isOnOrBefore(deck.createdAt, nowMs))
    .map((deck) => {
      const survivingCards = (deck.cards || []).filter(card => isOnOrBefore(card.addedAt, nowMs));
      const reconstructedCards = [];
      for (const card of survivingCards) {
        totalSurvivingCards += 1;
        if (isInWindow(card.addedAt, cutoff, nowMs)) cardsAdded += 1;
        const reconstructed = cardAsOf(card, nowMs);
        if (reconstructed.reconstructable) {
          reconstructedCards.push(reconstructed.card);
        } else {
          unreconstructableCount += 1;
          unreconstructableReason ??= reconstructed.reason;
        }
      }
      return { ...deck, cards: reconstructedCards };
    });
  const cards = causalDecks.flatMap(deck => deck.cards);
  const states = { new: 0, due: 0, scheduled: 0, learned: 0 };
  for (const card of cards) {
    states[cardState(card, now, timezone)] += 1;
  }
  const newIntroducedToday = countNewIntroducedToday(causalDecks, now, timezone);
  const checked = cards.filter(card => isInWindow(card.weekCheck?.at, cutoff, nowMs));
  const hasFutureDeletion = isAfterMs(lastDeletedAt, nowMs);
  const reasons = [];
  if (unreconstructableCount > 0) reasons.push(unreconstructableReason);
  if (hasFutureDeletion) reasons.push('deleted-history-unreconstructable');
  const historicalStatus = reasons.length > 0
    ? {
      status: totalSurvivingCards > 0 && unreconstructableCount === totalSurvivingCards ? 'unavailable' : 'partial',
      reason: reasons.join(','),
      ...(unreconstructableCount > 0 ? { unreconstructableCount } : {}),
    }
    : {};
  return {
    ...historicalStatus,
    windowDays: METRICS_WINDOW_DAYS,
    deckCount: causalDecks.length,
    totalCards: totalSurvivingCards,
    dueCount: states.due,
    newIntroducedToday,
    newRemainingToday: remainingNewToday(newIntroducedToday),
    states,
    cardsAdded,
    cardsCheckedAt7Days: checked.length,
    cardsRetainedAt7Days: checked.length ? checked.filter(card => card.weekCheck.passed).length : null,
    ...summarizeRecall(cards, now),
    intervals: summarizeLearnIntervals(cards, now),
  };
}
