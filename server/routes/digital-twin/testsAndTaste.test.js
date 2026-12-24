import express from '../../lib/http/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMiddleware, ServerError } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import * as twin from '../../services/digitalTwin/digital-twin.js';
import * as taste from '../../services/taste-questionnaire.js';
import { readTasteReactions } from '../../services/digitalTwin/tasteReactions.js';
import * as tasteMemory from '../../services/digitalTwin/tasteMemory.js';
import tasteRoutes from './taste.js';
import testRoutes from './tests.js';

vi.mock('../../services/socketIo.js', () => ({ emitToOperatorsOn: vi.fn() }));
vi.mock('../../services/digitalTwin/digital-twin.js', () => ({
  refreshLocalConfidence: async () => ({}),
  runTests: vi.fn(),
  addTestsToSuite: vi.fn(),
  getPersonaById: vi.fn(),
  getTestHistory: vi.fn(),
  getRunDetails: vi.fn(),
  generateDynamicTests: vi.fn(),
  parseValuesAlignmentSuite: vi.fn(),
  runValuesAlignmentTests: vi.fn(),
  getValuesAlignmentHistory: vi.fn(),
  parseAdversarialSuite: vi.fn(),
  runAdversarialTests: vi.fn(),
  getAdversarialTestHistory: vi.fn(),
  parseMultiTurnSuite: vi.fn(),
  runMultiTurnTests: vi.fn(),
  getMultiTurnTestHistory: vi.fn(),
}));
vi.mock('../../services/taste-questionnaire.js', () => ({
  getTasteProfile: vi.fn(),
  getNextQuestion: vi.fn(),
  skipFollowUp: vi.fn(),
  submitAnswer: vi.fn(),
  getSectionResponses: vi.fn(),
  generateSectionSummary: vi.fn(),
  generatePersonalizedTasteQuestion: vi.fn(),
  resetSection: vi.fn(),
}));

vi.mock('../../services/digitalTwin/tasteReactions.js', () => ({ readTasteReactions: vi.fn() }));
vi.mock('../../services/digitalTwin/tasteMemory.js', () => ({
  getTasteMemory: vi.fn(), startLearning: vi.fn(), addTasteEntry: vi.fn(), updateTasteEntry: vi.fn(), deleteTasteEntry: vi.fn(),
}));

const base = '/api/digital-twin';
const app = express();
app.use(express.json());
app.use(base, testRoutes, tasteRoutes);
app.use(errorMiddleware);

beforeEach(() => vi.resetAllMocks());

const picker = { providerId: 'example-provider', model: 'example-model' };
const pickerArgs = [picker.providerId, picker.model];
const personaId = '00000000-0000-4000-8000-000000000001';

describe('Digital Twin behavioral test routes', () => {
  const suites = [
    { path: '/values-tests', parse: twin.parseValuesAlignmentSuite, run: twin.runValuesAlignmentTests, history: twin.getValuesAlignmentHistory },
    { path: '/adversarial-tests', parse: twin.parseAdversarialSuite, run: twin.runAdversarialTests, history: twin.getAdversarialTestHistory },
    { path: '/multi-turn-tests', parse: twin.parseMultiTurnSuite, run: twin.runMultiTurnTests, history: twin.getMultiTurnTestHistory },
  ];

  it.each(suites)('GET $path returns the parsed suite', async ({ path, parse }) => {
    const scenarios = [{ id: 1, title: 'Example scenario' }];
    parse.mockResolvedValueOnce(scenarios);
    const response = await request(app).get(base + path);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(scenarios);
  });

  const historyEndpoints = [
    { path: '/tests', history: twin.getTestHistory },
    ...suites,
  ];

  it.each(historyEndpoints)('GET $path/history passes the parsed limit and returns history', async ({ path, history }) => {
    const entries = [{ id: 'example-run' }];
    history.mockResolvedValueOnce(entries);
    const response = await request(app).get(base + path + '/history?limit=3');
    expect(response.status).toBe(200);
    expect(response.body).toEqual(entries);
    expect(history).toHaveBeenCalledExactlyOnceWith(3);
  });

  it.each(historyEndpoints)('GET $path/history rejects an out-of-range limit before reading history', async ({ path, history }) => {
    const response = await request(app).get(base + path + '/history?limit=101');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(history).not.toHaveBeenCalled();
  });

  it('GET /test-runs/:runId returns what each test got, or null when none was kept', async () => {
    const tests = [{ testId: 1, testName: 'Example', result: 'failed', reasoning: 'Too cold' }];
    twin.getRunDetails.mockResolvedValueOnce(tests).mockResolvedValueOnce(null);
    expect((await request(app).get(`${base}/test-runs/run-1`)).body).toEqual({ tests });
    expect(twin.getRunDetails).toHaveBeenCalledExactlyOnceWith('run-1');
    expect((await request(app).get(`${base}/test-runs/run-2`)).body).toEqual({ tests: null });
  });

  it.each(suites)('POST $path/run forwards selected tests and a verified persona', async ({ path, run }) => {
    const results = { runId: 'example-run', results: [] };
    twin.getPersonaById.mockResolvedValueOnce({ id: personaId });
    run.mockResolvedValueOnce(results);
    const response = await request(app).post(base + path + '/run').send({ ...picker, testIds: [2], personaId });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(results);
    expect(twin.getPersonaById).toHaveBeenCalledExactlyOnceWith(personaId);
    expect(run).toHaveBeenCalledExactlyOnceWith(...pickerArgs, [2], personaId);
    expect(run).toHaveBeenCalledAfter(twin.getPersonaById);
  });

  it.each(suites)('POST $path/run rejects invalid test IDs before any lookup or run', async ({ path, run }) => {
    const response = await request(app).post(base + path + '/run').send({ ...picker, testIds: [0], personaId });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(twin.getPersonaById).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ...suites.map(({ path, run }) => ({ path: path + '/run', run, input: picker })),
    { path: '/tests/run-multi', run: twin.runTests, input: { providers: [picker] } },
  ])('POST $path returns NOT_FOUND before running against an unknown persona', async ({ path, run, input }) => {
    twin.getPersonaById.mockResolvedValueOnce(null);
    const response = await request(app).post(base + path).send({ ...input, personaId });
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('NOT_FOUND');
    expect(twin.getPersonaById).toHaveBeenCalledExactlyOnceWith(personaId);
    expect(run).not.toHaveBeenCalled();
  });

  it('generates tests with the requested provider and model', async () => {
    const generated = { tests: [{ id: 1, prompt: 'Example prompt' }] };
    twin.generateDynamicTests.mockResolvedValueOnce(generated);
    const response = await request(app).post(base + '/tests/generate').send(picker);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(generated);
    expect(twin.generateDynamicTests).toHaveBeenCalledExactlyOnceWith(...pickerArgs);
  });

  it('adds tests to the suite with only the four fields it holds', async () => {
    const fields = { testName: 'Example', prompt: 'Example prompt', expectedBehavior: 'Stays direct', failureSignals: 'Drifts' };
    twin.addTestsToSuite.mockResolvedValueOnce([{ testId: 3, ...fields }]);
    const response = await request(app).post(base + '/tests').send({ tests: [{ ...fields, category: 'values', rationale: 'Example' }] });
    expect(response.status).toBe(201);
    expect(response.body).toEqual([{ testId: 3, ...fields }]);
    expect(twin.addTestsToSuite).toHaveBeenCalledExactlyOnceWith([fields]);
    expect((await request(app).post(base + '/tests').send({ tests: [{ ...fields, failureSignals: ' ' }] })).status).toBe(400);
  });

  it.each([
    { path: '/tests/run', run: twin.runTests },
    ...suites.map(({ path, run }) => ({ path: `${path}/run`, run })),
    { path: '/tests/generate', run: twin.generateDynamicTests },
  ])('POST $path runs on the provider default when the page names no model', async ({ path, run }) => {
    run.mockResolvedValueOnce({ model: 'answering-model' });
    const response = await request(app).post(base + path).send({ providerId: picker.providerId, model: null });
    expect(response.status).toBe(200);
    expect(run.mock.calls[0].slice(0, 2)).toEqual([picker.providerId, undefined]);
  });

  it('POST /tests/run-multi reports the model that answered and refuses an eleventh model', async () => {
    twin.runTests.mockResolvedValue({ model: 'answering-model', score: 1 });
    const response = await request(app).post(base + '/tests/run-multi').send({ providers: [{ providerId: 'one', model: null }, { providerId: 'two' }] });
    expect(response.body).toEqual([
      { providerId: 'one', model: 'answering-model', score: 1 },
      { providerId: 'two', model: 'answering-model', score: 1 },
    ]);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ providerId: 'one', model: `m${i}` }));
    expect((await request(app).post(base + '/tests/run-multi').send({ providers: eleven })).status).toBe(400);
  });
});

describe('Digital Twin taste routes', () => {
  it('reads the aesthetic memory and starts a learning run without waiting for it', async () => {
    tasteMemory.getTasteMemory.mockResolvedValue({ entries: [], learning: false });
    tasteMemory.startLearning.mockResolvedValue({ learning: true });
    expect((await request(app).get(`${base}/taste/memory`)).body).toEqual({ entries: [], learning: false });
    const started = await request(app).post(`${base}/taste/memory/learn`).send(picker);
    expect(started.status).toBe(202);
    expect(tasteMemory.startLearning).toHaveBeenCalledWith(picker);
  });

  it('adds, edits, pins and deletes an entry, and refuses a change it does not know', async () => {
    const entry = { kind: 'like', domain: 'video', text: 'Long takes.' };
    tasteMemory.addTasteEntry.mockResolvedValue({ id: 'e-1', ...entry });
    tasteMemory.updateTasteEntry.mockResolvedValue({ id: 'e-1', ...entry, pinned: true });
    expect((await request(app).post(`${base}/taste/memory/entries`).send({ ...entry, text: '  Long\n takes. ' })).status).toBe(201);
    expect(tasteMemory.addTasteEntry).toHaveBeenCalledWith(entry);
    expect((await request(app).post(`${base}/taste/memory/entries`).send({ ...entry, kind: 'question' })).status).toBe(400);
    await request(app).patch(`${base}/taste/memory/entries/e-1`).send({ pinned: true });
    expect(tasteMemory.updateTasteEntry).toHaveBeenCalledWith('e-1', { pinned: true });
    for (const body of [{}, { source: 'owner' }, { text: '' }]) {
      expect((await request(app).patch(`${base}/taste/memory/entries/e-1`).send(body)).status).toBe(400);
    }
    expect((await request(app).delete(`${base}/taste/memory/entries/e-1`)).status).toBe(204);
    expect(tasteMemory.deleteTasteEntry).toHaveBeenCalledWith('e-1');
  });

  it('GET /taste/reactions returns the reactions and refuses a wrong limit', async () => {
    const result = { reactions: [{ key: 'image:a.png' }], sources: [{ source: 'annotation', state: 'ready', count: 1 }] };
    readTasteReactions.mockResolvedValue(result);
    const response = await request(app).get(`${base}/taste/reactions?limit=5`);
    expect(response.body).toEqual(result);
    expect(readTasteReactions).toHaveBeenCalledWith({ limit: 5 });
    expect((await request(app).get(`${base}/taste/reactions?limit=0`)).status).toBe(400);
  });

  const section = 'music';
  const questionId = 'example-question';
  const answer = 'Example acoustic tracks.';
  const provenance = {
    source: 'personalized',
    generatedQuestion: 'What kind of music do you enjoy?',
  };
  const sectionRoutes = [
    { method: 'get', suffix: '/next', service: taste.getNextQuestion },
    { method: 'post', suffix: '/skip', service: taste.skipFollowUp },
    { method: 'get', suffix: '/responses', service: taste.getSectionResponses },
    { method: 'post', suffix: '/personalized-question', service: taste.generatePersonalizedTasteQuestion },
    { method: 'delete', suffix: '', service: taste.resetSection },
  ];

  it('returns the taste profile', async () => {
    const profile = { sections: { music: { status: 'pending' } } };
    taste.getTasteProfile.mockResolvedValueOnce(profile);
    const response = await request(app).get(base + '/taste');
    expect(response.status).toBe(200);
    expect(response.body).toEqual(profile);
  });

  it.each([
    { suffix: '/next', service: taste.getNextQuestion, result: { questionId, section, text: 'Example question?' } },
    { suffix: '/responses', service: taste.getSectionResponses, result: [{ questionId, answer }] },
  ])('GET /taste/music$suffix returns data for the requested section', async ({ suffix, service, result }) => {
    service.mockResolvedValueOnce(result);
    const response = await request(app).get(base + '/taste/music' + suffix);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(service).toHaveBeenCalledExactlyOnceWith(section);
  });

  it.each(sectionRoutes)('$method /taste/unsupported$suffix rejects an unknown section before calling the service', async ({ method, suffix, service }) => {
    const response = await request(app)[method](base + '/taste/unsupported' + suffix);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'VALIDATION_ERROR', error: 'Invalid taste section: unsupported' });
    expect(service).not.toHaveBeenCalled();
  });

  it.each([
    { identityContextUsed: ['EXAMPLE.md'] },
    { identityContextUsed: [{ name: 'EXAMPLE.md', chars: 8000, sentChars: 3000 }] },
  ])('forwards personalized provenance with the answer %j', async (context) => {
    const metadata = { ...provenance, ...context };
    const saved = { section, questionId };
    taste.submitAnswer.mockResolvedValueOnce(saved);
    const response = await request(app).post(base + '/taste/answer').send({ section, questionId, answer, ...metadata });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(saved);
    expect(taste.submitAnswer).toHaveBeenCalledExactlyOnceWith(section, questionId, answer, metadata);
  });

  it.each([{ questionId: 'music-fu-energy' }, null])('POST /taste/music/skip returns the next question %j', async (nextQuestion) => {
    taste.skipFollowUp.mockResolvedValueOnce({ nextQuestion });
    const response = await request(app).post(base + '/taste/music/skip').send({ questionId: 'music-fu-focus' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ nextQuestion });
    expect(taste.skipFollowUp).toHaveBeenCalledExactlyOnceWith(section, 'music-fu-focus');
  });

  it('returns the section summary using the selected provider', async () => {
    const summary = { summary: 'Example listening preferences.' };
    taste.generateSectionSummary.mockResolvedValueOnce(summary);
    const response = await request(app).post(base + '/taste/summary').send({ ...picker, section });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(summary);
    expect(taste.generateSectionSummary).toHaveBeenCalledExactlyOnceWith(section, ...pickerArgs);
  });

  it('forwards the selected provider for a personalized question', async () => {
    const question = { question: { id: questionId, text: 'Example follow-up?' } };
    taste.generatePersonalizedTasteQuestion.mockResolvedValueOnce(question);
    const response = await request(app).post(base + '/taste/music/personalized-question').send(picker);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(question);
    expect(taste.generatePersonalizedTasteQuestion).toHaveBeenCalledExactlyOnceWith(section, ...pickerArgs);
  });

  it('returns 502 for a personalized-question provider failure', async () => {
    taste.generatePersonalizedTasteQuestion.mockRejectedValueOnce(
      new ServerError('Example provider unavailable.', { status: 502, code: 'AI_PROVIDER_ERROR' }),
    );
    const response = await request(app).post(base + '/taste/music/personalized-question').send(picker);
    expect(response.status).toBe(502);
    expect(response.body.code).toBe('AI_PROVIDER_ERROR');
  });

  it.each([
    { path: '/taste/answer', input: { section, questionId, answer: '' }, services: [taste.submitAnswer] },
    { path: '/taste/music/skip', input: { questionId: ' ' }, services: [taste.skipFollowUp] },
    { path: '/taste/summary', input: { ...picker, section: 'unsupported' }, services: [taste.generateSectionSummary] },
    { path: '/taste/summary', input: picker, services: [taste.generateSectionSummary] },
    { path: '/taste/music/personalized-question', input: { ...picker, model: 1 }, services: [taste.generatePersonalizedTasteQuestion] },
  ])('POST $path rejects an invalid body before calling the service', async ({ path, input, services }) => {
    const response = await request(app).post(base + path).send(input);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    for (const service of services) {
      expect(service).not.toHaveBeenCalled();
    }
  });

  it('resets the requested section', async () => {
    const result = { section, status: 'reset' };
    taste.resetSection.mockResolvedValueOnce(result);
    const response = await request(app).delete(base + '/taste/music');
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(taste.resetSection).toHaveBeenCalledExactlyOnceWith(section);
  });
});
