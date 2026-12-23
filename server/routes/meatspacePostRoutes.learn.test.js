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
    expect(deck).toMatchObject({ cardCount: 2, dueCount: 2, learnedCount: 0, recallPct: null });
    await recall({ [CARDS[0].prompt]: 'alpha', [CARDS[1].prompt]: 'beta' });

    const extended = await request(app).post(`${POST}/learn/decks/${deck.id}/cards`)
      .send({ cards: [...CARDS, { prompt: 'Example prompt three', answer: 'Gamma' }] });
    expect(extended.body.cards.map(card => card.state)).toEqual(['scheduled', 'scheduled', 'new']);

    const list = await request(app).get(`${POST}/learn/decks`);
    expect(list.body).toEqual([expect.objectContaining({ id: deck.id, cardCount: 3, dueCount: 1 })]);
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

  it('suggests Learn only while cards are due', async () => {
    const suggested = async () => (await request(app).get(`${POST}/recommendations?limit=20`)).body.recommendations
      .filter(rec => rec.kind === 'learn-due');
    expect(await suggested()).toEqual([]);
    await createDeck();
    expect(await suggested()).toEqual([expect.objectContaining({ deepLink: '/post/learn', detail: '2 cards due for recall' })]);
    await recall({});
    expect(await suggested()).toEqual([]);
  });
});

describe('learning outcome in the PortOS Metrics report', () => {
  it('reports nulls, not zeros, before anything was reviewed', async () => {
    const { learning } = (await metrics()).post;
    expect(learning.memory).toMatchObject({ delayedRecallPct: null, delayedRecallReviews: 0 });
    expect(learning.newMaterial).toEqual({
      status: 'ok', windowDays: 30, cardsAdded: 0, reviews: 0, recallPct: null, cardsCheckedAt7Days: 0, cardsRetainedAt7Days: null,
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
      status: 'ok', windowDays: 30, cardsAdded: 2, reviews: 4, recallPct: 75, cardsCheckedAt7Days: 2, cardsRetainedAt7Days: 1,
    });
    expect(JSON.stringify(report)).not.toMatch(/Example deck|Example prompt|Alpha|Beta/);
    at(60);
    expect((await metrics()).post.learning.newMaterial).toMatchObject({ cardsAdded: 0, reviews: 0, recallPct: null, cardsRetainedAt7Days: null });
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
});
