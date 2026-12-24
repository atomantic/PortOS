import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dt-analysis-merge-');
const twinDir = join(tempRoot, 'digital-twin');

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

const mocks = vi.hoisted(() => ({
  getProviderById: vi.fn(),
  buildPrompt: vi.fn(),
  callProviderAI: vi.fn(),
}));

vi.mock('../provider/providers.js', () => ({ getProviderById: mocks.getProviderById }));
vi.mock('../promptService.js', () => ({ buildPrompt: mocks.buildPrompt }));
vi.mock('./digital-twin-helpers.js', async () => {
  const actual = await vi.importActual('./digital-twin-helpers.js');
  return { ...actual, callProviderAI: mocks.callProviderAI };
});

const { saveMeta, loadMeta } = await import('./digital-twin-meta.js');
const { invalidateDigitalTwinCaches } = await import('./digital-twin-cache.js');
const { analyzeTraits, calculateConfidence, refreshLocalConfidence, updateTraits, mergeTraits, applyConfidenceDimensions, getGapRecommendations } = await import('./digital-twin-analysis.js');
const { SCALE_QUESTIONS } = await import('../../lib/digitalTwin/enrichmentQuestions.js');

const STORED_TRAITS = {
  bigFive: { O: 0.6, C: 0.5, E: 0.4, A: 0.7, N: 0.3 },
  valuesHierarchy: [{ value: 'Honesty', priority: 1 }],
  communicationProfile: { formality: 4, verbosity: 6, emojiUsage: 'rare' },
  lastAnalyzed: '2026-01-01T00:00:00.000Z',
  analysisVersion: 'manual',
};
const STORED_CONFIDENCE = {
  overall: 0.5,
  dimensions: { openness: 0.4, values: 0.6 },
  gaps: [],
  lastCalculated: '2026-01-01T00:00:00.000Z',
};

async function seedMeta(extra = {}) {
  mkdirSync(twinDir, { recursive: true });
  writeFileSync(join(twinDir, 'SOUL.md'), 'My name is Example and I am a builder. '.repeat(10), 'utf-8');
  await saveMeta({
    version: '1.0.0',
    documents: [{ id: 'doc-1', filename: 'SOUL.md', title: 'Soul', category: 'core', enabled: true, weight: 5, priority: 0 }],
    deletedDocuments: [],
    personas: [],
    deletedPersonas: [],
    settings: {},
    traits: structuredClone(STORED_TRAITS),
    confidence: structuredClone(STORED_CONFIDENCE),
    ...extra,
  });
  invalidateDigitalTwinCaches();
}

const answer = (body) => mocks.callProviderAI.mockResolvedValue({ text: JSON.stringify(body) });

beforeEach(() => {
  rmSync(twinDir, { recursive: true, force: true });
  vi.clearAllMocks();
  mocks.getProviderById.mockResolvedValue({ id: 'example-provider', enabled: true });
  mocks.buildPrompt.mockImplementation(async (_stage, vars) => JSON.stringify(vars));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('analyzeTraits keeps stored traits the model answer omits or gets wrong', () => {
  it('leaves the stored communicationProfile unchanged when the answer has none', async () => {
    await seedMeta();
    answer({ bigFive: { O: 0.9 }, valuesHierarchy: [{ value: 'Craft', priority: 2 }] });

    const { traits } = await analyzeTraits('example-provider', 'example-model', true);

    expect(traits.communicationProfile).toEqual(STORED_TRAITS.communicationProfile);
    expect((await loadMeta()).traits.communicationProfile).toEqual(STORED_TRAITS.communicationProfile);
    expect(traits.bigFive).toEqual({ ...STORED_TRAITS.bigFive, O: 0.9 });
    expect(traits.analysisVersion).toBe('1.0');
  });

  it('drops a non-number field only and applies the other valid fields', async () => {
    await seedMeta();
    answer({
      bigFive: { O: 'high', C: 0.8, E: 1.7, A: 0.2 },
      communicationProfile: { formality: 9, verbosity: 'wordy' },
    });

    const { traits } = await analyzeTraits('example-provider', 'example-model', true);

    expect(traits.bigFive).toEqual({ O: 0.6, C: 0.8, E: 0.4, A: 0.2, N: 0.3 });
    expect(traits.communicationProfile).toEqual({ formality: 9, verbosity: 6, emojiUsage: 'rare' });
  });

  it('clears the stored values with a valid empty valuesHierarchy but ignores a wholly invalid one', async () => {
    await seedMeta();
    answer({ valuesHierarchy: [] });
    expect((await analyzeTraits('example-provider', 'example-model', true)).traits.valuesHierarchy).toEqual([]);

    await seedMeta();
    answer({ bigFive: { O: 0.6 }, valuesHierarchy: [{ value: 7 }, 'x'] });
    expect((await analyzeTraits('example-provider', 'example-model', true)).traits.valuesHierarchy).toEqual(STORED_TRAITS.valuesHierarchy);
  });
});

describe('analyzeTraits with a reply that holds no usable trait (#26618)', () => {
  it.each([
    ['percentages', { bigFive: { O: 72, C: 55 } }],
    ['scores one level too deep', { traits: { bigFive: { O: 0.7 } } }],
    ['nothing', {}],
  ])('is an error for %s and keeps the stored traits and their date', async (_name, reply) => {
    await seedMeta();
    answer(reply);
    expect(await analyzeTraits('example-provider', 'example-model', true)).toEqual({ error: expect.stringContaining('could not be read') });
    invalidateDigitalTwinCaches();
    expect((await loadMeta()).traits).toEqual(STORED_TRAITS);
  });

  it('saves a reply with one usable value', async () => {
    await seedMeta();
    answer({ bigFive: { O: 72, C: 0.9 } });
    const { traits } = await analyzeTraits('example-provider', 'example-model', true);
    expect(traits.bigFive).toEqual({ ...STORED_TRAITS.bigFive, C: 0.9 });
    expect(traits.lastAnalyzed).not.toBe(STORED_TRAITS.lastAnalyzed);
  });
});

describe('mergeTraits and updateTraits', () => {
  it('keeps the stored section for a non-object or non-array candidate', () => {
    const merged = mergeTraits(STORED_TRAITS, { bigFive: 'x', valuesHierarchy: { a: 1 }, communicationProfile: [1] });
    expect(merged).toEqual(STORED_TRAITS);
  });

  it('lets a manual edit win over the stored field and rejects out-of-range edits', async () => {
    await seedMeta();
    const traits = await updateTraits({ bigFive: { O: 0.1, C: 5 }, communicationProfile: { formality: 2 } });
    expect(traits.bigFive).toEqual({ ...STORED_TRAITS.bigFive, O: 0.1 });
    expect(traits.communicationProfile.formality).toBe(2);
    expect(traits.analysisVersion).toBe('manual');
  });
});

describe('rejected input leaves stored traits untouched', () => {
  it('does not invent an empty section or restamp a manual edit that was wholly rejected', async () => {
    await seedMeta({ traits: { lastAnalyzed: '2026-01-01T00:00:00.000Z', analysisVersion: '1.0' } });
    const emit = vi.fn();
    const { digitalTwinEvents } = await import('./digital-twin-meta.js');
    digitalTwinEvents.on('traits:updated', emit);
    const traits = await updateTraits({ bigFive: { O: 'x' }, communicationProfile: { formality: 99 } });
    digitalTwinEvents.off('traits:updated', emit);
    expect(traits).toEqual({ lastAnalyzed: '2026-01-01T00:00:00.000Z', analysisVersion: '1.0' });
    expect((await loadMeta()).traits).toEqual(traits);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('confidence writes', () => {
  it('keeps the stored value for an out-of-range dimension and applies the rest', async () => {
    await seedMeta();
    answer({ overall: 99, dimensions: { openness: 7, values: 0.9, identity: 'high', bogus: 0.5, boundaries: 0.333 }, gaps: 'x' });

    const { confidence } = await calculateConfidence('example-provider', 'example-model');

    expect(confidence.dimensions).toEqual({ openness: 0.4, values: 0.9, boundaries: 0.33 });
    expect(confidence.overall).toBe(0.54);
    expect(Array.isArray(confidence.gaps)).toBe(true);
    expect((await loadMeta()).confidence.dimensions).toEqual(confidence.dimensions);
  });

  it.each([
    ['has no valid dimension', { overall: 0.8, dimensions: { openness: 'x' } }],
    ['is not JSON', 'I am fairly confident about most of it.'],
  ])('is an error that keeps the stored scores when the answer %s', async (_name, reply) => {
    await seedMeta();
    const before = (await loadMeta()).confidence;
    answer(reply);
    const result = await calculateConfidence('example-provider', 'example-model');
    expect(result).toEqual({ error: expect.stringMatching(/could not be read.*without a provider/) });
    expect((await loadMeta()).confidence).toEqual(before);
  });

  it.each([
    ['the call fails', () => mocks.callProviderAI.mockResolvedValue({ error: 'Provider timeout' }), /call failed: Provider timeout/],
    ['the provider is gone', () => mocks.getProviderById.mockResolvedValue(null), /Provider not found/],
  ])('is an error, not the local estimate, when %s', async (_name, arrange, why) => {
    await seedMeta();
    const before = (await loadMeta()).confidence;
    arrange();
    const result = await calculateConfidence('example-provider', 'example-model');
    expect(result).toEqual({ error: expect.stringMatching(why) });
    expect((await loadMeta()).confidence).toEqual(before);
  });

  it('gives the local estimate when no provider is chosen', async () => {
    await seedMeta();
    expect((await calculateConfidence()).method).toBe('local');
    expect(mocks.callProviderAI).not.toHaveBeenCalled();
  });

  it('keeps a model\'s scores through Analyze Traits and an enrichment answer, until Recalculate (#26667)', async () => {
    await seedMeta();
    answer({ dimensions: { openness: 0.9, values: 0.8 } });
    const { confidence } = await calculateConfidence('example-provider', 'example-model');
    expect(confidence.source).toBe('model');

    answer({ bigFive: { O: 0.2 } });
    await analyzeTraits('example-provider', 'example-model', true);
    invalidateDigitalTwinCaches();
    const meta = structuredClone(await loadMeta());
    expect(meta.confidence).toEqual(confidence);
    expect(await refreshLocalConfidence()).toEqual({ confidence });
    expect(confidence.scoredAt).toEqual(expect.any(String));
    expect(applyConfidenceDimensions(meta, { values: 0.95 })).toMatchObject({ source: 'model', scoredAt: confidence.scoredAt });

    expect((await calculateConfidence()).confidence).not.toHaveProperty('source');
    invalidateDigitalTwinCaches();
    expect((await loadMeta()).confidence).not.toHaveProperty('source');
  });

  it('keeps the questions a model wrote for the gaps until Recalculate (#26713)', async () => {
    await seedMeta({ confidence: undefined });
    const questionsFor = async (dimension) => (await getGapRecommendations()).find((gap) => gap.dimension === dimension);
    const fixed = (await questionsFor('openness')).suggestedQuestions;
    answer({
      dimensions: { openness: 0.2, values: 0.3, boundaries: 0.1, identity: 0.2 },
      gaps: [
        { dimension: 'values', suggestedQuestions: ['What would you give up for it?', 7, '', 'x'.repeat(501), 'Two?', 'Three?', 'Four?'], suggestedCategory: 'music_taste' },
        { dimension: 'openness', suggestedQuestions: 'not a list' },
        { dimension: 'boundaries', suggestedQuestions: [null] },
        { dimension: 'charm', suggestedQuestions: ['Unknown?'] },
        null,
      ],
    });
    const { confidence } = await calculateConfidence('example-provider', 'example-model');
    invalidateDigitalTwinCaches();

    const written = ['What would you give up for it?', 'Two?', 'Three?'];
    expect(await questionsFor('values')).toMatchObject({ suggestedQuestions: written, suggestedCategory: 'values' });
    expect((await questionsFor('openness')).suggestedQuestions).toEqual(fixed);
    expect((await questionsFor('boundaries')).suggestedQuestions).toHaveLength(3);

    // An Enrich answer re-derives the stored gaps.
    const answered = applyConfidenceDimensions({ confidence }, { values: 0.45 });
    expect(answered.gaps.find((gap) => gap.dimension === 'values')).toMatchObject({ confidence: 0.45, suggestedQuestions: written });

    await calculateConfidence();
    expect((await questionsFor('openness')).suggestedQuestions).toEqual(fixed);
    expect((await questionsFor('values'))?.suggestedQuestions).not.toEqual(written);
  });

  it('still renews the local estimate after Analyze Traits', async () => {
    await seedMeta();
    answer({ bigFive: { O: 0.2 } });
    await analyzeTraits('example-provider', 'example-model', true);
    expect((await loadMeta()).confidence.lastCalculated).not.toBe(STORED_CONFIDENCE.lastCalculated);
  });

  it('applyConfidenceDimensions leaves meta untouched when nothing valid is supplied', () => {
    const meta = { confidence: structuredClone(STORED_CONFIDENCE) };
    expect(applyConfidenceDimensions(meta, { openness: Number.NaN })).toBeNull();
    expect(meta.confidence).toEqual(STORED_CONFIDENCE);
  });
});

describe('readMeta schema failures', () => {
  it('logs the failing path once and keeps serving the file', async () => {
    await seedMeta();
    const raw = JSON.parse(JSON.stringify(await loadMeta()));
    raw.traits.bigFive.O = 4;
    mkdirSync(twinDir, { recursive: true });
    writeFileSync(join(twinDir, 'meta.json'), JSON.stringify(raw), 'utf-8');
    invalidateDigitalTwinCaches();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await loadMeta();
    await loadMeta();

    expect(first.documents).toHaveLength(1);
    const schemaWarnings = warn.mock.calls.filter(([line]) => String(line).includes('failed schema validation'));
    expect(schemaWarnings).toHaveLength(1);
    expect(schemaWarnings[0][0]).toContain('traits.bigFive.O');
    warn.mockRestore();
  });
});

describe('gap recommendations', () => {
  it('sends a trait gap to questions whose ratings raise that trait, also for a saved list', async () => {
    await saveMeta({
      ...(await loadMeta()),
      confidence: {
        overall: 0,
        dimensions: { extraversion: 0, agreeableness: 0 },
        gaps: [{ dimension: 'extraversion', confidence: 0, suggestedCategory: 'communication' }],
        lastCalculated: '2026-01-01T00:00:00.000Z',
      },
    });
    const gaps = await getGapRecommendations();

    expect(gaps).toHaveLength(2);
    for (const { dimension, suggestedCategory } of gaps) {
      expect(SCALE_QUESTIONS.some((q) => q.category === suggestedCategory && q.dimension === dimension)).toBe(true);
    }
  });
});
