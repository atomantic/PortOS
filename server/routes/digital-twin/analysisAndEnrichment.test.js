import express from '../../lib/http/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import * as twin from '../../services/digitalTwin/digital-twin.js';
import analysisRoutes from './analysis.js';
import enrichmentRoutes from './enrichment.js';
import { MAX_ANALYSIS_INPUT_CHARS, joinWritingSamples, joinWrittenSamples } from '../../lib/digitalTwin/inputLimits.js';

vi.mock('../../services/digitalTwin/digital-twin.js', () => ({
  refreshLocalConfidence: async () => ({}),
  validateCompleteness: vi.fn(),
  detectContradictions: vi.fn(),
  analyzeWritingSamples: vi.fn(),
  compareSpokenWrittenStyle: vi.fn(),
  analyzeIdentityImage: vi.fn(),
  saveIdentityImageDocument: vi.fn(),
  getTraits: vi.fn(),
  analyzeTraits: vi.fn(),
  updateTraits: vi.fn(),
  getConfidence: vi.fn(),
  calculateConfidence: vi.fn(),
  getGapRecommendations: vi.fn(),
  analyzeAssessment: vi.fn(),
  getEnrichmentProgress: vi.fn(),
  generateEnrichmentQuestion: vi.fn(),
  processEnrichmentAnswer: vi.fn(),
  analyzeEnrichmentList: vi.fn(),
  saveEnrichmentListDocument: vi.fn(),
  getEnrichmentListItems: vi.fn(),
}));

const base = '/api/digital-twin';
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(base, analysisRoutes, enrichmentRoutes);
app.use(errorMiddleware);

beforeEach(() => vi.resetAllMocks());

const picker = { providerId: 'example-provider', model: 'example-model' };
const pickerArgs = [picker.providerId, picker.model];
const samples = ['Example writing sample.'];
const spokenStyle = { spokenTranscript: 'Example transcript. '.repeat(6), writtenSamples: samples, ...picker };
const imageInput = { imageDataUrl: 'data:image/png;base64,ZXhhbXBsZQ==', ...picker };
const appearance = { content: 'Example appearance description.', title: 'Example appearance' };
const traits = { bigFive: { O: 0.6 } };
const assessment = 'Example assessment with fictional results about communication style.';
const category = 'favorite_books';
const items = [{ title: 'Example book', note: 'Example note' }];
const listContent = 'Example reading preferences.';
const overrides = { providerOverride: picker.providerId, modelOverride: picker.model };
const answer = {
  questionId: '00000000-0000-4000-8000-000000000001',
  category,
  question: 'What kind of books do you enjoy?',
  answer: 'Example adventure novels.',
  ...overrides,
};

describe('Digital Twin analysis and enrichment routes', () => {
  it.each([
    { path: '/validate/completeness', service: twin.validateCompleteness, result: { complete: false }, body: { complete: false }, args: [] },
    { path: '/traits', service: twin.getTraits, result: traits, body: { traits }, args: [] },
    { path: '/confidence', service: twin.getConfidence, result: null, body: { confidence: null }, args: [] },
    { path: '/gaps', service: twin.getGapRecommendations, result: [], body: { gaps: [] }, args: [] },
    { path: '/enrich/progress', service: twin.getEnrichmentProgress, result: { completedCategories: [category] }, body: { completedCategories: [category] }, args: [] },
    { path: '/enrich/list-items/favorite_books', service: twin.getEnrichmentListItems, result: items, body: items, args: [category] },
  ])('GET $path returns the service data', async ({ path, service, result, body, args }) => {
    service.mockResolvedValueOnce(result);
    const response = await request(app).get(base + path);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(body);
    expect(service).toHaveBeenCalledExactlyOnceWith(...args);
  });

  it('rejects an unsupported enrichment list category before reading it', async () => {
    const response = await request(app).get(base + '/enrich/list-items/unsupported');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(twin.getEnrichmentListItems).not.toHaveBeenCalled();
  });

  const mutations = [
    {
      method: 'post', path: '/validate/contradictions', service: twin.detectContradictions,
      input: picker, invalid: { ...picker, providerId: '' }, args: pickerArgs,
    },
    {
      method: 'post', path: '/analyze-writing', service: twin.analyzeWritingSamples,
      input: { samples, ...picker }, invalid: { samples: ['Too short'], ...picker }, args: [samples, ...pickerArgs],
    },
    {
      method: 'post', path: '/style/spoken-written', service: twin.compareSpokenWrittenStyle,
      input: { ...spokenStyle, effort: 'high' }, invalid: { ...spokenStyle, spokenTranscript: 'Too short' }, args: [{ ...spokenStyle, effort: 'high' }],
    },
    {
      method: 'post', path: '/identity/image', service: twin.analyzeIdentityImage,
      input: imageInput, invalid: { ...imageInput, imageDataUrl: 'https://example.com/image.png' }, args: [imageInput],
    },
    {
      method: 'post', path: '/identity/image/save', service: twin.saveIdentityImageDocument,
      input: appearance, invalid: { ...appearance, content: '' }, args: [appearance],
    },
    {
      method: 'post', path: '/traits/analyze', service: twin.analyzeTraits,
      input: picker, invalid: { ...picker, forceReanalyze: 'yes' }, args: [...pickerArgs, false],
    },
    {
      method: 'put', path: '/traits', service: twin.updateTraits,
      input: traits, invalid: { bigFive: { O: 2 } }, args: [traits],
      wrap: 'traits',
    },
    {
      method: 'post', path: '/confidence/calculate', service: twin.calculateConfidence,
      input: picker, invalid: { ...picker, providerId: 1 }, args: pickerArgs,
    },
    {
      method: 'post', path: '/interview/analyze', service: twin.analyzeAssessment,
      input: { content: assessment, ...picker, effort: 'high' }, invalid: { content: 'Too short', ...picker }, args: [assessment, { ...picker, effort: 'high' }],
    },
    {
      method: 'post', path: '/enrich/question', service: twin.generateEnrichmentQuestion,
      input: { category, ...overrides, skipIndices: [1, 3], structuredOnly: true, skippedQuestions: ['Skipped?'] },
      invalid: { category, skippedQuestions: Array(11).fill('Skipped?') },
      args: [category, ...pickerArgs, [1, 3], { structuredOnly: true, skippedQuestions: ['Skipped?'] }],
    },
    {
      method: 'post', path: '/enrich/answer', service: twin.processEnrichmentAnswer,
      input: answer, invalid: { ...answer, questionType: 'scale', scaleValue: 4 },
      args: [{ ...answer, questionType: 'text' }],
    },
    {
      method: 'post', path: '/enrich/analyze-list', service: twin.analyzeEnrichmentList,
      input: { category, items, ...picker }, invalid: { category, items: [], ...picker },
      args: [category, items, ...pickerArgs],
    },
    {
      method: 'post', path: '/enrich/save-list', service: twin.saveEnrichmentListDocument,
      input: { category, content: listContent, items },
      invalid: { category, content: listContent, items: [{ title: '' }] }, args: [category, listContent, items],
    },
    {
      method: 'post', path: '/enrich/save-list', service: twin.saveEnrichmentListDocument,
      input: { category, items: [] }, invalid: { category, content: listContent, items: [] }, args: [category, undefined, []],
    },
  ];

  it.each(mutations)('$method $path forwards parsed inputs and returns the result', async ({ method, path, service, input, args, wrap }) => {
    const result = wrap === 'traits' ? traits : { result: 'example' };
    service.mockResolvedValueOnce(result);
    const response = await request(app)[method](base + path).send(input);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(wrap ? { [wrap]: result } : result);
    expect(service).toHaveBeenCalledExactlyOnceWith(...args);
  });

  it.each(mutations)('$method $path rejects invalid inputs before calling the service', async ({ method, path, service, invalid }) => {
    const response = await request(app)[method](base + path).send(invalid);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(service).not.toHaveBeenCalled();
  });

  it.each([
    { path: '/analyze-writing', service: twin.analyzeWritingSamples, body: { samples: ['x'.repeat(20_001)], ...picker } },
    { path: '/interview/analyze', service: twin.analyzeAssessment, body: { content: 'x'.repeat(100_001), ...picker } },
    { path: '/style/spoken-written', service: twin.compareSpokenWrittenStyle, body: { spokenTranscript: 'x'.repeat(50_001), ...picker } },
    { path: '/style/spoken-written', service: twin.compareSpokenWrittenStyle, body: { ...spokenStyle, writtenSamples: ['x'.repeat(20_001)] } },
  ])('POST $path rejects oversized payloads with HTTP 400 before calling the service', async ({ path, service, body }) => {
    const response = await request(app).post(base + path).send(body);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(service).not.toHaveBeenCalled();
  });

  // Over-limit input is refused with the count and the limit, never trimmed (AI input policy).
  // `text(n)` builds a body whose limited text is exactly n characters as the service would join it.
  const splitInTwo = (join, n) => {
    const content = n - join(['', '']).length;
    return [ 'x'.repeat(Math.ceil(content / 2)), 'x'.repeat(Math.floor(content / 2)) ];
  };
  const overLimitCases = [
    { path: '/analyze-writing', service: () => twin.analyzeWritingSamples, text: (n) => ({ samples: splitInTwo(joinWritingSamples, n), ...picker }) },
    { path: '/interview/analyze', service: () => twin.analyzeAssessment, text: (n) => ({ content: 'x'.repeat(n), ...picker }) },
    { path: '/style/spoken-written', service: () => twin.compareSpokenWrittenStyle, text: (n) => ({ spokenTranscript: 'x'.repeat(n), ...picker }) },
    { path: '/style/spoken-written', service: () => twin.compareSpokenWrittenStyle, text: (n) => ({ ...spokenStyle, writtenSamples: splitInTwo(joinWrittenSamples, n) }) },
  ];

  it.each(overLimitCases)('POST $path refuses text past the analysis limit naming count and limit, and accepts exactly the limit', async ({ path, service, text }) => {
    const over = await request(app).post(base + path).send(text(MAX_ANALYSIS_INPUT_CHARS + 1));
    expect(over.status).toBe(400);
    expect(JSON.stringify(over.body)).toContain(`${MAX_ANALYSIS_INPUT_CHARS + 1} characters, over the ${MAX_ANALYSIS_INPUT_CHARS}-character limit`);
    expect(service()).not.toHaveBeenCalled();

    service().mockResolvedValueOnce({ ok: true });
    const atLimit = await request(app).post(base + path).send(text(MAX_ANALYSIS_INPUT_CHARS));
    expect(atLimit.status).toBe(200);
    expect(service()).toHaveBeenCalledTimes(1);
  });

  it.each([
    { path: '/identity/image/save', service: twin.saveIdentityImageDocument, input: appearance, code: 'VALIDATION_ERROR' },
    { path: '/interview/analyze', service: twin.analyzeAssessment, input: { content: assessment, ...picker }, code: 'ANALYSIS_ERROR' },
  ])('POST $path maps a service error result to $code', async ({ path, service, input, code }) => {
    service.mockResolvedValueOnce({ error: 'Example service rejection.' });
    const response = await request(app).post(base + path).send(input);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code, error: 'Example service rejection.' });
  });
});
