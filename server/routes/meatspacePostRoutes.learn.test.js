// Learn cards and delayed recall through the HTTP boundary, on the real file
// stores: what a client submits, what the next drill serves and what the PortOS
// Metrics report says about it.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-post-learn-routes-'),
}));
vi.mock('../services/userTimezone.js', async (importOriginal) => {
  const { todayInTimezone } = await import('../lib/timezone.js');
  return {
    ...(await importOriginal()),
    getUserTimezone: vi.fn(async () => 'UTC'),
    userLocalToday: vi.fn(async (date) => todayInTimezone('UTC', date)),
  };
});

import { PATHS } from '../lib/fileUtils.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { getPostProgress } from '../services/meatspace/meatspacePost.js';
import { getUserTimezone } from '../services/userTimezone.js';
import { buildPortosMetricsReport } from '../services/portosMetrics/report.js';
import meatspacePostRoutes from './meatspacePostRoutes.js';

const app = express();
app.use(express.json());
app.use('/api/meatspace', meatspacePostRoutes);
app.use(errorMiddleware);

const POST = '/api/meatspace/post';
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-03-02T20:00:00.000Z');
const CARDS = [
  { prompt: 'Example prompt one', answer: 'Alpha' },
  { prompt: 'Example prompt two', answer: 'Beta' },
];

const at = (days) => vi.setSystemTime(START + days * DAY);
const decksFile = () => join(PATHS.meatspace, 'post-learn-decks.json');

async function createDeck(cards = CARDS) {
  const response = await request(app).post(`${POST}/learn/decks`).send({ title: 'Example deck', cards });
  expect(response.status).toBe(201);
  return response.body;
}

const drill = (config = {}) => request(app).post(`${POST}/drill`).send({ type: 'learn-cards', config });

/** Answer a served drill; `answers` maps a prompt to what was typed. */
const answered = (questions, answers) => questions.map(question => ({
  prompt: question.prompt,
  expected: question.expected,
  cardId: question.cardId,
  answered: answers[question.prompt] ?? null,
  // The server decides; a client claiming success must not matter.
  correct: true,
  responseMs: 1000,
}));

const train = (attempt, id = randomUUID()) => request(app).post(`${POST}/training/runs`).send({
  id,
  mode: 'training',
  attempts: [{ id: `${id}:0`, module: 'learn', drillType: 'learn-cards', questionCount: attempt.questions.length, correctCount: 0, latencyMs: 2000, ...attempt }],
});

async function recall(answers, config) {
  const served = await drill(config);
  const response = await train({ questions: answered(served.body.questions, answers) });
  expect(response.status).toBe(201);
  return response.body.attempts[0];
}

async function metrics() {
  const now = new Date();
  return buildPortosMetricsReport({
    engagement: { today: now.toISOString().slice(0, 10), post: { status: 'ok' }, creativeCommissions: { status: 'ok' } },
    progress: await getPostProgress({ days: 28 }),
    generatedAt: now.toISOString(),
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.mocked(getUserTimezone).mockResolvedValue('UTC');
  at(0);
  await rm(PATHS.data, { recursive: true, force: true });
  await mkdir(PATHS.data, { recursive: true });
});
afterAll(async () => {
  vi.useRealTimers();
  await cleanupTempDataRoots();
});

describe('Learn decks', () => {
  it('creates, extends, trims and deletes a deck without resetting cards already in it', async () => {
    const deck = await createDeck();
    expect(deck).toMatchObject({ cardCount: 2, dueCount: 0, newCount: 2, learnedCount: 0, recallPct: null });
    await recall({ [CARDS[0].prompt]: 'alpha', [CARDS[1].prompt]: 'beta' });

    const extended = await request(app).post(`${POST}/learn/decks/${deck.id}/cards`)
      .send({ cards: [...CARDS, { prompt: 'Example prompt three', answer: 'Gamma' }] });
    expect(extended.body.cards.map(card => card.state)).toEqual(['scheduled', 'scheduled', 'new']);

    const list = await request(app).get(`${POST}/learn/decks`);
    expect(list.body).toEqual([expect.objectContaining({ id: deck.id, cardCount: 3, dueCount: 0, newCount: 1 })]);
    expect(list.text).not.toContain('Gamma');

    const trimmed = await request(app).delete(`${POST}/learn/decks/${deck.id}/cards/${deck.cards[0].id}`);
    expect(trimmed.body.cardCount).toBe(2);
    expect((await request(app).delete(`${POST}/learn/decks/${deck.id}`)).status).toBe(200);
    expect((await request(app).get(`${POST}/learn/decks/${deck.id}`)).status).toBe(404);
    expect((await drill()).body.code).toBe('LEARN_NO_CARDS');
  });

  it('refuses an empty list, a blank answer and more cards than a deck holds', async () => {
    const send = (cards) => request(app).post(`${POST}/learn/decks`).send({ title: 'Example deck', cards });
    expect((await send([])).status).toBe(400);
    expect((await send([{ prompt: 'Example', answer: '  ' }])).status).toBe(400);
    const deck = await createDeck(Array.from({ length: 500 }, (_, i) => ({ prompt: `p${i}`, answer: 'a' })));
    const full = await request(app).post(`${POST}/learn/decks/${deck.id}/cards`).send({ cards: CARDS });
    expect(full.body.code).toBe('LEARN_DECK_FULL');
    expect((await request(app).get(`${POST}/learn/decks/${deck.id}`)).body.cardCount).toBe(500);
  });

  it('keeps every deck when two are created at once', async () => {
    await Promise.all([createDeck(), createDeck(), createDeck()]);
    expect(JSON.parse(await readFile(decksFile(), 'utf8')).decks).toHaveLength(3);
  });
});

describe('Learn starter decks', () => {
  const starters = `${POST}/learn/starters`;

  it('installs none, then adds a chosen one once and keeps its progress', async () => {
    const shipped = (await request(app).get(starters)).body;
    expect(shipped.map(starter => starter.id)).toEqual(['color-names', 'intervals-and-chords', 'key-signatures']);
    expect((await request(app).get(`${POST}/learn/decks`)).body).toEqual([]);

    const added = await request(app).post(`${starters}/color-names`);
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ starterId: 'color-names', cardCount: shipped[0].cardCount, dueCount: 0, newCount: shipped[0].cardCount });
    await recall({ 'Name this color': added.body.cards[0].answer }, { count: 1 });

    const again = await request(app).post(`${starters}/color-names`);
    expect(again.body).toMatchObject({ id: added.body.id, dueCount: 0, newCount: shipped[0].cardCount - 1 });
    expect((await request(app).get(`${POST}/learn/decks`)).body).toHaveLength(1);
    expect((await request(app).post(`${starters}/unknown`)).status).toBe(404);
  });

  it('adds all three starter decks (94 cards) with 0 due reviews and daily new-card cap across consecutive drills', async () => {
    for (const id of ['color-names', 'intervals-and-chords', 'key-signatures']) {
      expect((await request(app).post(`${starters}/${id}`)).status).toBe(201);
    }
    const decks = (await request(app).get(`${POST}/learn/decks`)).body;
    expect(decks.reduce((sum, d) => sum + d.cardCount, 0)).toBe(94);
    expect(decks.reduce((sum, d) => sum + d.dueCount, 0)).toBe(0);
    expect(decks.reduce((sum, d) => sum + d.newCount, 0)).toBe(94);
    expect(decks[0]).toMatchObject({ newIntroducedToday: 0, newRemainingToday: 5 });

    const report = await metrics();
    expect(report.post.learning.recallHorizons.learn).toMatchObject({
      totalCards: 94,
      dueCount: 0,
      states: { new: 94, due: 0, scheduled: 0, learned: 0 },
    });
    expect(report.post.learning.newMaterial).toMatchObject({
      deckCount: 3,
      totalCards: 94,
      newCards: 94,
      dueCards: 0,
      learnedCards: 0,
    });

    const recs = (await request(app).get(`${POST}/recommendations?limit=10`)).body.recommendations;
    expect(recs.filter(rec => rec.kind === 'learn-due')).toEqual([]);
    expect(JSON.stringify(recs)).not.toContain('94 cards due for recall');

    // Two consecutive Learn drills on the same local day introduce at most 5 new cards total.
    const firstRun = await recall({}, { count: 10 });
    expect(firstRun.questions).toHaveLength(5);
    const secondDrill = (await drill({ count: 10 })).body;
    expect(secondDrill.extraPractice).toBe(true);
    await train({ questions: answered(secondDrill.questions, {}) });
    const decksAfter = (await request(app).get(`${POST}/learn/decks`)).body;
    expect(decksAfter.reduce((sum, d) => sum + d.newCount, 0)).toBe(89);
    expect(decksAfter[0]).toMatchObject({ newIntroducedToday: 5, newRemainingToday: 0 });
  });

  it('serves the swatch, accepts another right spelling and stores the swatch with the result', async () => {
    await createDeck([{ prompt: 'Name this color', answer: 'teal', color: '#008080' }]);
    const served = (await drill()).body.questions[0];
    expect(served).toMatchObject({ color: '#008080', expected: 'teal' });
    const { questions } = (await train({ questions: [{ ...answered([served], { 'Name this color': 'Teal' })[0], color: served.color }] })).body.attempts[0];
    expect(questions).toEqual([expect.objectContaining({ correct: true, color: '#008080' })]);
    expect((await request(app).post(`${POST}/learn/decks`).send({ title: 'x', cards: [{ prompt: 'a', answer: 'b', color: 'teal' }] })).status).toBe(400);

    const { id: keySigDeckId, cards } = (await request(app).post(`${starters}/key-signatures`)).body;
    // Introduce the remaining 4 slots for today, then advance 1 day so B♭ major (card index 8) enters the next day's new-card batch.
    await recall({}, { count: 4, deckId: keySigDeckId });
    at(1);
    const flat = cards.find(card => card.answer === 'B♭ major');
    expect((await recall({ [flat.prompt]: 'Bb' }, { count: 20, deckId: keySigDeckId })).questions.filter(question => question.correct))
      .toEqual([expect.objectContaining({ cardId: flat.id })]);
  });
});

describe('Learn scheduling and scoring', () => {
  it('brings a recalled card back after 1, 3, 7, 30 and 90 days, then retires it', async () => {
    await createDeck([CARDS[0]]);
    const answers = { [CARDS[0].prompt]: 'Alpha' };
    let day = 0;
    for (const interval of [1, 3, 7, 30, 90]) {
      await recall(answers);
      const [deck] = (await request(app).get(`${POST}/learn/decks`)).body;
      expect(deck.dueCount).toBe(0);
      day += interval;
      at(day - 1);
      expect((await request(app).get(`${POST}/learn/decks`)).body[0].dueCount).toBe(0);
      // Due from the morning of its day, not at the hour of the last review.
      vi.setSystemTime(START + day * DAY - 12 * 60 * 60 * 1000);
      expect((await request(app).get(`${POST}/learn/decks`)).body[0].dueCount).toBe(1);
      at(day);
    }
    await recall(answers);
    at(day + 1000);
    expect((await request(app).get(`${POST}/learn/decks`)).body[0]).toMatchObject({ dueCount: 0, learnedCount: 1 });
  });

  it('starts a missed card over the next day', async () => {
    await createDeck([CARDS[0]]);
    await recall({ [CARDS[0].prompt]: 'Alpha' });
    at(1);
    await recall({ [CARDS[0].prompt]: 'wrong' });
    at(2);
    expect((await drill()).body).toMatchObject({ extraPractice: false, questions: [{ prompt: CARDS[0].prompt }] });
    await recall({ [CARDS[0].prompt]: 'Alpha' });
    at(4);
    expect((await drill()).body.extraPractice).toBe(true);
    at(5);
    expect((await drill()).body.extraPractice).toBe(false);
  });

  it('scores on the server and never counts a hinted, skipped or second answer as recalled', async () => {
    const deck = await createDeck([...CARDS, { prompt: 'Example prompt three', answer: 'Gamma' }]);
    await recall(Object.fromEntries(deck.cards.map(card => [card.prompt, card.answer])));
    at(1);
    const { questions } = (await drill()).body;
    const [hinted, skipped, retried] = answered(questions, {
      [questions[0].prompt]: questions[0].expected,
      [questions[2].prompt]: 'wrong',
    });
    const body = (await train({ questions: [
      { ...hinted, hintUsed: true },
      skipped,
      retried,
      { ...retried, answered: questions[2].expected },
    ] })).body.attempts[0];
    expect(body.questions.map(question => question.correct)).toEqual([false, false, false, true]);
    expect(body.score).toBe(25);
    expect((await metrics()).post.learning.newMaterial).toMatchObject({ reviews: 3, recallPct: 0 });
  });

  it('counts a run once when the save is retried, and extra practice not at all', async () => {
    await createDeck();
    await recall({ [CARDS[0].prompt]: 'Alpha', [CARDS[1].prompt]: 'Beta' });
    at(1);
    const questions = answered((await drill()).body.questions, { [CARDS[0].prompt]: 'Alpha', [CARDS[1].prompt]: 'Beta' });
    const id = randomUUID();
    await train({ questions }, id);
    await train({ questions }, id);
    const extra = await drill();
    expect(extra.body.extraPractice).toBe(true);
    await train({ questions: answered(extra.body.questions, {}) });
    expect((await metrics()).post.learning.newMaterial).toMatchObject({ reviews: 2, recallPct: 100 });
  });

  it('schedules cards answered in a scored session too', async () => {
    await createDeck([CARDS[0]]);
    const { questions, config } = (await drill()).body;
    const session = await request(app).post(`${POST}/sessions`).send({
      id: randomUUID(),
      cadence: 'daily',
      modules: ['learn'],
      tasks: [{ module: 'learn', type: 'learn-cards', config, questions: answered(questions, { [CARDS[0].prompt]: 'nope' }), score: 100, totalMs: 1000 }],
    });
    expect(session.status).toBe(201);
    expect(session.body.tasks[0]).toMatchObject({ module: 'learn', score: 0, accuracy: 0 });
    expect(session.body.score).toBe(0);
    expect((await request(app).get(`${POST}/learn/decks`)).body[0].dueCount).toBe(0);
  });

  it('leaves unseen early-finish Learn cards untouched while preserving partial completion and deliberate skip penalties', async () => {
    const tenCards = Array.from({ length: 10 }, (_, idx) => ({
      prompt: `Prompt ${idx + 1}`,
      answer: `Answer ${idx + 1}`,
    }));
    const deck = await createDeck(tenCards);

    // Training run: answer 1 of 5 daily-capped new cards and pad the remaining 4 as unseen.
    const trainDrill = (await drill()).body;
    expect(trainDrill.questions).toHaveLength(5);
    const trainQuestions = trainDrill.questions.map((q, idx) => (
      idx === 0
        ? { prompt: q.prompt, expected: q.expected, answered: q.expected, correct: true, responseMs: 500, cardId: q.cardId }
        : { prompt: q.prompt, expected: q.expected, answered: null, correct: false, responseMs: 0, cardId: q.cardId, unseen: true }
    ));
    const trainRes = await train({ questions: trainQuestions });
    expect(trainRes.status).toBe(201);
    expect(trainRes.body.attempts[0].completion).toBeCloseTo(0.2, 5);

    const afterTrainDeck = (await request(app).get(`${POST}/learn/decks/${deck.id}`)).body;
    expect(afterTrainDeck.dueCount).toBe(0);
    expect(afterTrainDeck.newCount).toBe(9);
    expect(afterTrainDeck.newRemainingToday).toBe(4);
    expect(afterTrainDeck.cards.find(c => c.id === trainQuestions[0].cardId).state).toBe('scheduled');
    for (const card of afterTrainDeck.cards.filter(c => c.id !== trainQuestions[0].cardId)) {
      expect(card.state).toBe('new');
    }
    const storedAfterTrain = JSON.parse(await readFile(decksFile(), 'utf8')).decks.find(d => d.id === deck.id);
    const seenCard = storedAfterTrain.cards.find(c => c.id === trainQuestions[0].cardId);
    const unseenCards = storedAfterTrain.cards.filter(c => c.id !== trainQuestions[0].cardId);
    expect(seenCard.firstPracticedAt).toBeTruthy();
    expect(seenCard.review.status).toBe('fresh');
    expect(seenCard.review.reviewStage).toBe(0);
    expect(seenCard.review.reviewHistory).toHaveLength(0);
    for (const card of unseenCards) {
      expect(card.firstPracticedAt).toBeNull();
      expect(card.weekCheck).toBeNull();
      expect(card.review.reviewHistory).toHaveLength(0);
    }

    // Scored session: deliberately skip 1 visible card (no unseen flag) and finish early on the other 3 unseen cards.
    const scoredDrill = (await drill()).body;
    expect(scoredDrill.questions).toHaveLength(4);
    const scoredQuestions = scoredDrill.questions.map((q, idx) => (
      idx === 0
        ? { prompt: q.prompt, expected: q.expected, answered: null, correct: false, responseMs: 800, cardId: q.cardId }
        : { prompt: q.prompt, expected: q.expected, answered: null, correct: false, responseMs: 0, cardId: q.cardId, unseen: true }
    ));
    const sessionRes = await request(app).post(`${POST}/sessions`).send({
      id: randomUUID(),
      cadence: 'daily',
      modules: ['learn'],
      tasks: [{ module: 'learn', type: 'learn-cards', config: scoredDrill.config, questions: scoredQuestions, score: 0, totalMs: 800 }],
    });
    expect(sessionRes.status).toBe(201);

    const afterScoredDeck = (await request(app).get(`${POST}/learn/decks/${deck.id}`)).body;
    expect(afterScoredDeck.dueCount).toBe(0);
    expect(afterScoredDeck.newCount).toBe(8);
    expect(afterScoredDeck.newRemainingToday).toBe(3);
    const storedAfterScored = JSON.parse(await readFile(decksFile(), 'utf8')).decks.find(d => d.id === deck.id);
    const skippedCard = storedAfterScored.cards.find(c => c.id === scoredQuestions[0].cardId);
    expect(skippedCard.firstPracticedAt).toBeTruthy();
    expect(skippedCard.review.status).toBe('fresh');
    expect(skippedCard.review.reviewStage).toBe(0);
    expect(skippedCard.review.reviewHistory).toHaveLength(0);
    const stillUnseen = storedAfterScored.cards.filter(c => !new Set([trainQuestions[0].cardId, scoredQuestions[0].cardId]).has(c.id));
    expect(stillUnseen).toHaveLength(8);
    for (const card of stillUnseen) {
      expect(card.firstPracticedAt).toBeNull();
      expect(card.weekCheck).toBeNull();
      expect(card.review.reviewHistory).toHaveLength(0);
    }
  });

  it('suggests learn-due only while introduced cards are due', async () => {
    const suggested = async () => (await request(app).get(`${POST}/recommendations?limit=20`)).body.recommendations
      .filter(rec => rec.kind === 'learn-due');
    expect(await suggested()).toEqual([]);
    await createDeck();
    // Unintroduced cards do not trigger learn-due in the reserved tier.
    expect(await suggested()).toEqual([]);
    await recall({});
    expect(await suggested()).toEqual([]);
    // Once introduced cards reach their review day, learn-due appears with exact due count.
    at(1);
    expect(await suggested()).toEqual([expect.objectContaining({ deepLink: '/post/launcher', detail: '2 cards due for recall' })]);
    await recall({});
    expect(await suggested()).toEqual([]);
  });

  it('blocks unopened deck drills with 409 LEARN_DAILY_NEW_CAP after cross-deck quota is spent and preserves schedules on next-day extraPractice saves', async () => {
    const deckA = await createDeck(Array.from({ length: 6 }, (_, i) => ({ prompt: `Deck A prompt ${i + 1}`, answer: `A${i + 1}` })));
    const deckB = await createDeck(Array.from({ length: 6 }, (_, i) => ({ prompt: `Deck B secret ${i + 1}`, answer: `B${i + 1}` })));

    // Use all 5 daily new-card slots in Deck A.
    const introRun = await recall({}, { count: 10, deckId: deckA.id });
    expect(introRun.questions).toHaveLength(5);

    // Unopened Deck B must return 409 LEARN_DAILY_NEW_CAP and never expose unintroduced prompts/answers.
    const blockedB = await drill({ count: 10, deckId: deckB.id });
    expect(blockedB.status).toBe(409);
    expect(blockedB.body.code).toBe('LEARN_DAILY_NEW_CAP');
    expect(blockedB.text).not.toContain('Deck B secret');

    // Deck A extra practice serves only its 5 already-introduced cards.
    const extraA = await drill({ count: 10, deckId: deckA.id });
    expect(extraA.status).toBe(200);
    expect(extraA.body.extraPractice).toBe(true);
    expect(extraA.body.questions).toHaveLength(5);

    // Advance past midnight to the next local day: Deck A's 5 introduced cards are now due
    // and daily new-card quota resets to 5.
    at(1);
    const beforeNextDaySave = (await request(app).get(`${POST}/learn/decks`)).body;
    expect(beforeNextDaySave.find(d => d.id === deckA.id)).toMatchObject({ dueCount: 5, newCount: 1, newRemainingToday: 5 });
    expect(beforeNextDaySave.find(d => d.id === deckB.id)).toMatchObject({ dueCount: 0, newCount: 6, newRemainingToday: 5 });

    // Saving Day 1's extraPractice training run on Day 2 must NOT consume Deck A's 5 due reviews.
    const lateTrain = await train({
      extraPractice: true,
      questions: answered(extraA.body.questions, {}),
    });
    expect(lateTrain.status).toBe(201);

    // Saving an extraPractice scored session on Day 2 with unintroduced Deck B cards must NOT introduce them.
    const lateSession = await request(app).post(`${POST}/sessions`).send({
      id: randomUUID(),
      cadence: 'daily',
      modules: ['learn'],
      tasks: [{
        module: 'learn',
        type: 'learn-cards',
        extraPractice: true,
        config: { count: 6, deckId: deckB.id },
        questions: deckB.cards.map(card => ({
          prompt: card.prompt,
          expected: card.answer,
          cardId: card.id,
          answered: card.answer,
          correct: true,
          responseMs: 500,
        })),
        score: 100,
        totalMs: 3000,
      }],
    });
    expect(lateSession.status).toBe(201);

    const afterNextDaySaves = (await request(app).get(`${POST}/learn/decks`)).body;
    expect(afterNextDaySaves.find(d => d.id === deckA.id)).toMatchObject({
      dueCount: 5,
      newCount: 1,
      newIntroducedToday: 0,
      newRemainingToday: 5,
    });
    expect(afterNextDaySaves.find(d => d.id === deckB.id)).toMatchObject({
      dueCount: 0,
      newCount: 6,
      newIntroducedToday: 0,
      newRemainingToday: 5,
    });
  });
});

describe('learning outcome in the PortOS Metrics report', () => {
  it('reports nulls, not zeros, before anything was reviewed', async () => {
    const { learning } = (await metrics()).post;
    expect(learning.memory).toMatchObject({ delayedRecallPct: null, delayedRecallReviews: 0 });
    expect(learning.newMaterial).toEqual({
      status: 'ok',
      windowDays: 30,
      deckCount: 0,
      totalCards: 0,
      newCards: 0,
      dueCards: 0,
      learnedCards: 0,
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    });
    expect(learning.recallHorizons.learn).toMatchObject({
      status: 'ok',
      windowDays: 30,
      totalCards: 0,
      dueCount: 0,
      states: { new: 0, due: 0, scheduled: 0, learned: 0 },
    });
  });

  it('counts cards, first-attempt recall and 7-day retention, and never sends card text', async () => {
    await createDeck();
    const both = { [CARDS[0].prompt]: 'Alpha', [CARDS[1].prompt]: 'Beta' };
    // The introduction is not evidence of recall.
    await recall(both);
    expect((await metrics()).post.learning.newMaterial).toMatchObject({ cardsAdded: 2, reviews: 0, recallPct: null });
    at(1);
    await recall(both);
    expect((await metrics()).post.learning.newMaterial).toMatchObject({ reviews: 2, recallPct: 100, cardsRetainedAt7Days: null });
    at(7);
    await recall({ [CARDS[0].prompt]: 'Alpha' });
    const report = await metrics();
    expect(report.post.learning.newMaterial).toEqual({
      status: 'ok',
      windowDays: 30,
      deckCount: 1,
      totalCards: 2,
      newCards: 0,
      dueCards: 0,
      learnedCards: 0,
      cardsAdded: 2,
      reviews: 4,
      recallPct: 75,
      cardsCheckedAt7Days: 2,
      cardsRetainedAt7Days: 1,
    });
    expect(JSON.stringify(report)).not.toMatch(/Example deck|Example prompt|Alpha|Beta/);
    at(60);
    expect((await metrics()).post.learning.newMaterial).toMatchObject({
      deckCount: 1,
      totalCards: 2,
      newCards: 0,
      dueCards: 2,
      learnedCards: 0,
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsRetainedAt7Days: null,
    });
  });

  it('keeps an unpracticed 94-card backlog visible after 30 days without leaking text', async () => {
    const backlogCards = Array.from({ length: 94 }, (_, index) => ({
      prompt: `Backlog prompt ${index}`,
      answer: `Backlog answer ${index}`,
    }));
    await createDeck(backlogCards);
    at(45);

    const report = await metrics();
    expect(report.post.learning.recallHorizons.learn).toMatchObject({
      status: 'ok',
      windowDays: 30,
      totalCards: 94,
      dueCount: 0,
      states: { new: 94, due: 0, scheduled: 0, learned: 0 },
    });
    expect(report.post.learning.newMaterial).toEqual({
      status: 'ok',
      windowDays: 30,
      deckCount: 1,
      totalCards: 94,
      newCards: 94,
      dueCards: 0,
      learnedCards: 0,
      cardsAdded: 0,
      reviews: 0,
      recallPct: null,
      cardsCheckedAt7Days: 0,
      cardsRetainedAt7Days: null,
    });
    expect(JSON.stringify(report)).not.toMatch(/Backlog prompt|Backlog answer|Example deck/);
  });

  it('tracks mutually exclusive states across new, scheduled, due, and learned lifecycle stages', async () => {
    const deckCards = [
      { prompt: 'Lifecycle card 1', answer: 'One' },
      { prompt: 'Lifecycle card 2', answer: 'Two' },
      { prompt: 'Lifecycle card 3', answer: 'Three' },
      { prompt: 'Lifecycle card 4', answer: 'Four' },
    ];
    await createDeck(deckCards);

    // Introduce card 1 and advance it all the way through permanent (learned).
    let day = 0;
    for (const interval of [1, 3, 7, 30, 90]) {
      await recall({ 'Lifecycle card 1': 'One' }, { count: 1 });
      day += interval;
      at(day);
    }
    await recall({ 'Lifecycle card 1': 'One' }, { count: 1 });

    // Introduce card 2 now, then advance 1 day so it becomes due.
    await recall({ 'Lifecycle card 2': 'Two' }, { count: 1 });
    day += 1;
    at(day);
    // Introduce card 3 today so it is scheduled (not due yet), leaving card 4 as new.
    await recall({ 'Lifecycle card 2': 'Two', 'Lifecycle card 3': 'Three' }, { count: 2 });
    // Now card 2 is scheduled (3d out) and card 3 is scheduled (1d out). Advance 1 day so card 3 is due while card 2 stays scheduled.
    day += 1;
    at(day);

    const report = await metrics();
    const { learn } = report.post.learning.recallHorizons;
    expect(learn.totalCards).toBe(4);
    expect(learn.states).toEqual({ new: 1, due: 1, scheduled: 1, learned: 1 });
    expect(learn.states.new + learn.states.due + learn.states.scheduled + learn.states.learned).toBe(learn.totalCards);
    expect(learn.dueCount).toBe(1);
    expect(report.post.learning.newMaterial).toMatchObject({
      deckCount: 1,
      totalCards: 4,
      newCards: 1,
      dueCards: 1,
      learnedCards: 1,
    });
  });

  it('uses the user local timezone for due counts to match listLearnDecks', async () => {
    // 2026-03-02T20:00:00Z is 2026-03-02 12:00 PST in America/Los_Angeles.
    await createDeck([CARDS[0]]);
    await recall({ [CARDS[0].prompt]: 'Alpha' });

    // At 2026-03-03T02:00:00Z:
    // - In UTC it is already 2026-03-03 (next day -> card is due).
    // - In America/Los_Angeles it is still 2026-03-02 18:00 PST (same day -> card is scheduled).
    vi.setSystemTime(Date.parse('2026-03-03T02:00:00.000Z'));

    vi.mocked(getUserTimezone).mockResolvedValue('UTC');
    const utcReport = await metrics();
    const utcDecks = (await request(app).get(`${POST}/learn/decks`)).body;
    expect(utcDecks[0].dueCount).toBe(1);
    expect(utcReport.post.learning.recallHorizons.learn).toMatchObject({
      totalCards: 1,
      dueCount: 1,
      states: { new: 0, due: 1, scheduled: 0, learned: 0 },
    });
    expect(utcReport.post.learning.newMaterial).toMatchObject({ totalCards: 1, dueCards: 1, newCards: 0, learnedCards: 0 });

    vi.mocked(getUserTimezone).mockResolvedValue('America/Los_Angeles');
    const laReport = await metrics();
    const laDecks = (await request(app).get(`${POST}/learn/decks`)).body;
    expect(laDecks[0].dueCount).toBe(0);
    expect(laReport.post.learning.recallHorizons.learn).toMatchObject({
      totalCards: 1,
      dueCount: 0,
      states: { new: 0, due: 0, scheduled: 1, learned: 0 },
    });
    expect(laReport.post.learning.newMaterial).toMatchObject({ totalCards: 1, dueCards: 0, newCards: 0, learnedCards: 0 });
  });

  it('says Learn cards are unavailable when their file cannot be read, and keeps the rest', async () => {
    await mkdir(PATHS.meatspace, { recursive: true });
    await writeFile(decksFile(), '{"decks":');
    const { learning } = (await metrics()).post;
    expect(learning.status).toBe('ok');
    expect(learning.newMaterial).toEqual({ status: 'unavailable', reason: 'learn-cards-read-failed' });
    expect((await request(app).get(`${POST}/recommendations`)).status).toBe(200);
  });
});

describe('memory items made from a track', () => {
  const items = `${POST}/memory-items`;
  const verse = ['Paper boats go home', 'Rain on the slate'];
  const hook = ['Hold the rope', 'Hold the light'];
  const create = (lines, extra) => request(app).post(items).send({ title: 'Example song', type: 'song', trackId: 'track-1', lines, ...extra });
  const chunks = ({ content }) => content.chunks.map(({ lineRange: [start, end] }) => content.lines.slice(start, end + 1).map(line => line.text));
  const drillLines = async (item, type) => (await request(app).post(`${POST}/drill`).send({ type, config: { count: 20, memoryItemId: item.id } })).body.questions;

  it('makes one item per track with a chunk for each section', async () => {
    const first = await create([...verse, '', ...hook]);
    expect(first.status).toBe(201);
    expect(first.body.trackId).toBe('track-1');
    expect(chunks(first.body)).toEqual([verse, hook]);
    expect((await create(['Something else', 'entirely'])).body.id).toBe(first.body.id);
    expect((await request(app).get(items)).body.filter(item => item.trackId === 'track-1')).toHaveLength(1);
  });

  it('accepts blank lines from the Memory Builder form, but not a text of only blank lines', async () => {
    const lines = [...verse, '', ...hook].map(text => ({ text }));
    const response = await create(lines, { trackId: undefined });
    expect(response.status).toBe(201);
    expect(chunks(response.body)).toEqual([verse, hook]);
    expect((await create([{ text: ' ' }, ''])).status).toBe(400);
    expect((await request(app).put(`${items}/${response.body.id}`).send({ lines: [''] })).status).toBe(400);
  });

  it('updates the text, keeps progress on unchanged sections and brings the item back', async () => {
    const { body: item } = await create([...verse, '', ...hook]);
    await request(app).post(`${items}/${item.id}/practice`).send({ mode: 'sequence', chunkId: item.content.chunks[1].id, results: [{ correct: true }] });
    await request(app).post(`${items}/${item.id}/attest-mastery`).send({ acknowledged: true });
    const update = (lines) => request(app).put(`${items}/${item.id}`).send({ lines });

    const same = (await update([...verse, '', 'Hold the rope!', 'hold the light'])).body;
    expect(same.mastery.retention.status).toBe('attested');

    const bridge = ['A new line to learn', 'Another one'];
    const changed = (await update([...bridge, '', ...hook])).body;
    expect(chunks(changed)).toEqual([bridge, hook]);
    expect(changed.mastery.chunks).toEqual({ [changed.content.chunks[1].id]: expect.objectContaining({ correct: 1 }) });
    expect(changed.mastery.retention.status).toBe('learning');
    expect(Date.parse(changed.schedule.nextReview)).toBeLessThanOrEqual(Date.now());
  });

  it('keeps each section and its own progress when a client sends back the lines it was given', async () => {
    const { body: item } = await create([...verse, 'Lamps go out', '', ...hook, '', 'Snow on the slate', '', ...hook]);
    const practice = (index, correct) => request(app).post(`${items}/${item.id}/practice`)
      .send({ mode: 'sequence', chunkId: item.content.chunks[index].id, results: [{ correct }] });
    await practice(0, true);
    await practice(1, true);
    const before = (await practice(3, false)).body;
    const update = async (lines) => (await request(app).put(`${items}/${item.id}`).send({ lines })).body;

    const same = await update(item.content.lines);
    expect(same.content).toEqual(item.content);
    expect(same.mastery).toEqual(before.mastery);

    const edited = await update(['A new first line', ...item.content.lines.map(({ text }) => text.replace('Snow', 'Frost'))]);
    expect(chunks(edited)).toEqual([['A new first line', ...verse, 'Lamps go out'], hook, ['Frost on the slate'], hook]);
    expect(Object.values(edited.mastery.chunks).map(({ correct, attempts }) => [correct, attempts])).toEqual([[1, 1], [0, 1]]);
  });

  it('asks only what has one right answer', async () => {
    const { body: item } = await create([...hook, ...verse, ...hook, 'Go — home now', 'Go', 'Go']);
    // "Hold the light" and "Go" are followed by different lines in different places.
    expect((await drillLines(item, 'memory-sequence')).map(question => [question.prompt, question.expected]).sort()).toEqual([
      ['Go — home now', 'Go'],
      ['Hold the rope', 'Hold the light'],
      ['Paper boats go home', 'Rain on the slate'],
      ['Rain on the slate', 'Hold the rope'],
    ]);
    const blanks = await drillLines(item, 'memory-fill-blank');
    expect(blanks.map(question => question.fullText).sort()).toEqual(['Go — home now', 'Hold the light', 'Hold the rope', ...verse]);
    expect(blanks.flatMap(question => question.answers.map(answer => answer.word))).not.toContain('—');
  });

  it('marks a right word right whatever its punctuation', async () => {
    const { body: item } = await create(['“Hold the (rope),” don’t let go!', 'Rain']);
    const words = { 'hold': '“Hold', 'rope': '(rope),”', "don't": 'don’t', 'Go': 'go!' };
    const answers = Object.entries(words).map(([value, expected], index) => ({ index, value, expected }));
    const session = await request(app).post(`${POST}/sessions`).send({
      id: randomUUID(), cadence: 'daily', modules: ['memory'],
      tasks: [{ module: 'memory', type: 'memory-fill-blank', memoryItemId: item.id, questions: [{ prompt: 'x', expected: 'x', answered: answers, responseMs: 1 }], score: 100, totalMs: 1 }],
    });
    expect(session.body.tasks[0].questions[0]).toMatchObject({ correct: true });
  });
});

describe('delayed recall of mastered memory items', () => {
  const lines = ['First example line', 'Second example line', 'Third example line', 'Fourth example line'];

  /** A memory item marked as known on day 0; its one spot check falls 30 to 90 days later. */
  async function masteredItem(title = 'Example text') {
    const item = (await request(app).post(`${POST}/memory-items`).send({ title, type: 'text', lines: lines.map(text => ({ text })) })).body;
    await request(app).post(`${POST}/memory-items/${item.id}/attest-mastery`).send({ acknowledged: true });
    return item;
  }
  const practice = (item, results, mode = 'sequence') => request(app)
    .post(`${POST}/memory-items/${item.id}/practice`)
    .send({ mode, chunkId: null, results, totalMs: 1000 });
  const result = (correct, extra = {}) => ({ correct, expected: 'x', answered: 'x', ...extra });
  const delayed = async () => {
    const { delayedRecallPct, delayedRecallReviews } = (await metrics()).post.learning.memory;
    return [delayedRecallPct, delayedRecallReviews];
  };

  it('records only the first attempt at a due item, and nothing before it is due', async () => {
    const item = await masteredItem();
    await practice(item, [result(false)]);
    expect(await delayed()).toEqual([null, 0]);
    at(91);
    await practice(item, [result(true), result(true), result(false), result(false), result(true, { retry: true })]);
    expect(await delayed()).toEqual([50, 1]);
    // The miss put the item back in training, so doing better now is not a due review.
    await practice(item, [result(true), result(true), result(true), result(true)]);
    expect(await delayed()).toEqual([50, 1]);
    at(130);
    expect(await delayed()).toEqual([null, 0]);
  });

  it('weighs each due review the same and leaves hinted answers out of the correct count', async () => {
    const [short, long] = [await masteredItem('Example short'), await masteredItem('Example long')];
    at(91);
    await practice(short, [result(true, { hintUsed: true })]);
    await practice(long, Array.from({ length: 9 }, () => result(true)));
    expect(await delayed()).toEqual([50, 2]);
    expect(JSON.stringify(await metrics())).not.toMatch(/Example (short|long)|example line/);
  });

  it('does not count recall right after re-reading the text', async () => {
    const item = await masteredItem();
    at(91);
    await practice(item, [], 'learn');
    await practice(item, [result(true), result(true)]);
    expect(await delayed()).toEqual([0, 1]);
  });

  it('settles a due item practiced in a training run, and keeps the evidence when mastery is replaced', async () => {
    const item = await masteredItem();
    at(91);
    const served = (await request(app).post(`${POST}/drill`).send({ type: 'memory-sequence', config: { count: 3, memoryItemId: item.id } })).body;
    const questions = served.questions.map(question => ({ prompt: question.prompt, expected: question.expected, answered: question.expected, correct: true, responseMs: 500 }));
    const response = await train({ module: 'memory', drillType: 'memory-sequence', memoryItemId: item.id, questions });
    expect(response.status).toBe(201);
    expect(await delayed()).toEqual([100, 1]);
    const stored = (await request(app).get(`${POST}/memory-items/${item.id}`)).body;
    expect(stored.mastery.retention.spotCheckCompletedAt).toBeTruthy();
    const { recallChecks: _recorded, ...mastery } = stored.mastery;
    expect((await request(app).put(`${POST}/memory-items/${item.id}`).send({ mastery })).status).toBe(200);
    expect(await delayed()).toEqual([100, 1]);
  });

  it('enforces composed dueOnly checks on explicit memoryItemId through POST /post/drill while keeping explicit practice working', async () => {
    // Seed config with elements-song disabled so only our test items are eligible.
    await request(app).put(`${POST}/config`).send({
      sessionModules: ['mental-math', 'memory'],
      memory: { enabled: true, items: { 'elements-song': { enabled: false } } },
    });

    // Item A is already mastered and not due yet (spot check 30-90d out).
    const notDueItem = await masteredItem('Not Due Item');
    // Item B is actively learning and due now.
    const dueCreate = await request(app).post(`${POST}/memory-items`).send({
      title: 'Due Replacement Item',
      type: 'text',
      lines: ['Alpha line one', 'Beta line two', 'Gamma line three'],
    });
    expect(dueCreate.status).toBe(201);
    const dueItem = dueCreate.body;

    // Composed request naming the non-due item replaces it with the eligible due item.
    const replaced = await request(app).post(`${POST}/drill`).send({
      type: 'memory-sequence',
      config: { count: 2, memoryItemId: notDueItem.id, dueOnly: true },
    });
    expect(replaced.status).toBe(200);
    expect(replaced.body.memoryItemId).toBe(dueItem.id);

    // Deleting the due item leaves no due enabled items: composed request gets 409 MEMORY_NO_DUE_ITEMS
    // instead of falling back to the non-due or disabled item.
    expect((await request(app).delete(`${POST}/memory-items/${dueItem.id}`)).status).toBe(200);
    const staleDeleted = await request(app).post(`${POST}/drill`).send({
      type: 'memory-sequence',
      config: { count: 2, memoryItemId: dueItem.id, dueOnly: true },
    });
    expect(staleDeleted.status).toBe(409);
    expect(staleDeleted.body.code).toBe('MEMORY_NO_DUE_ITEMS');

    // Explicit practice outside composition (no dueOnly) still drills the non-due explicit item.
    const explicit = await request(app).post(`${POST}/drill`).send({
      type: 'memory-sequence',
      config: { count: 2, memoryItemId: notDueItem.id },
    });
    expect(explicit.status).toBe(200);
    expect(explicit.body.memoryItemId).toBe(notDueItem.id);
  });

  it('exposes 30-day and 90-day memory recall horizons and [1, 3, 7, 30, 90]-day Learn intervals without leaking text', async () => {
    await createDeck([{ prompt: 'Secret Learn Prompt', answer: 'Secret Learn Answer' }]);
    await recall({ 'Secret Learn Prompt': 'Secret Learn Answer' });
    at(1);
    await recall({ 'Secret Learn Prompt': 'Secret Learn Answer' });
    at(4);
    await recall({ 'Secret Learn Prompt': 'Secret Learn Answer' });

    const item = await masteredItem('Secret Memory Title');
    at(95);
    await practice(item, [result(true), result(false)]);
    at(135);

    const report = await metrics();
    expect(report.post.learning.recallHorizons.memory).toEqual({
      status: 'ok',
      horizons: [
        { windowDays: 30, reviews: 0, recallPct: null },
        { windowDays: 90, reviews: 1, recallPct: 50 },
      ],
    });
    expect(report.post.learning.recallHorizons.learn.status).toBe('ok');
    expect(report.post.learning.recallHorizons.learn.intervals.map(b => b.intervalDays)).toEqual([1, 3, 7, 30, 90]);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('Secret Learn Prompt');
    expect(serialized).not.toContain('Secret Learn Answer');
    expect(serialized).not.toContain('Secret Memory Title');
    expect(serialized).not.toContain('Example deck');
  });
});
