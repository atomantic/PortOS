/**
 * A recalculation keeps the confidence that answering Enrich questions added (#26663).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'digital-twin-answer-confidence-'));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, digitalTwin: root } };
});
vi.mock('../provider/providers.js', () => ({ getActiveProvider: async () => null, getProviderById: async () => null }));
vi.mock('../../lib/databaseMaintenanceJournal.js', () => ({ assertDatabaseAdmission() {} }));

const { processEnrichmentAnswer } = await import('./digital-twin-enrichment.js');
const { calculateConfidence, getGapRecommendations } = await import('./digital-twin-analysis.js');
const { DEFAULT_META, cache } = await import('./digital-twin-meta.js');
const { SCALE_QUESTIONS } = await import('./digital-twin-constants.js');

beforeEach(async () => {
  cache.meta.data = null; cache.meta.timestamp = 0;
  await rm(root, { recursive: true, force: true }); await mkdir(root);
  await writeFile(join(root, 'meta.json'), JSON.stringify(structuredClone(DEFAULT_META)));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

// Neutral wording, so the answers add no keyword evidence of their own.
const text = (category, count, extra = {}) => Array.from({ length: count }, (_, i) =>
  () => processEnrichmentAnswer({ category, question: `Q${category}${i}`, answer: `A${i}`, ...extra }));
const rate = (dimension) => SCALE_QUESTIONS.filter(q => q.dimension === dimension).map(q => () => processEnrichmentAnswer({
  category: q.category, questionType: 'scale', question: `Q ${q.id}`, scaleQuestionId: q.id, scaleValue: 3,
}));
const run = async (steps) => { for (const step of steps) await step(); };
const recalculate = async () => (await calculateConfidence()).confidence;
const gapFor = async (dimension) => (await getGapRecommendations()).find(g => g.dimension === dimension);

describe('local confidence and answered questions', () => {
  it('keeps rating answers, text answers and both after recalculating, and repeats itself', async () => {
    const before = (await recalculate()).dimensions;

    await run([
      ...rate('neuroticism'),
      ...text('values', 5),
      ...rate('communication'),
      ...text('communication', 2),
      ...text('error_intolerance', 1),
    ]);
    const first = await recalculate();
    const second = await recalculate();

    expect(second.dimensions).toEqual(first.dimensions);
    // The stored trait adds 0.3; the two ratings count once, although questionsAnswered has them too.
    expect(first.dimensions.neuroticism).toBeCloseTo(before.neuroticism + 0.3 + 0.3, 2);
    expect(first.dimensions.values).toBeGreaterThanOrEqual(0.75);
    expect(first.dimensions.communication).toBeGreaterThanOrEqual(0.6);
    expect(await gapFor('values')).toBeUndefined();
    expect(await gapFor('communication')).toBeUndefined();
    expect(await gapFor('neuroticism')).toBeUndefined();
    expect(await gapFor('boundaries')).toMatchObject({ evidenceCount: 1 });
    // No answers: unchanged.
    expect(first.dimensions.agreeableness).toBe(before.agreeableness);
  });

  it('counts a text answer for the dimension the caller named', async () => {
    const before = (await recalculate()).dimensions;
    await run([...rate('extraversion'), ...text('personality_assessments', 2, { dimension: 'extraversion' })]);

    const { dimensions } = await recalculate();

    expect(dimensions.extraversion).toBeGreaterThanOrEqual(0.6);
    expect(dimensions.openness).toBe(before.openness);
    expect(await gapFor('extraversion')).toBeUndefined();
  });
});
