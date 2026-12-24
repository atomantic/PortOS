import { beforeEach, describe, expect, it, vi } from 'vitest';
import { atomicWrite } from '../../lib/fileUtils.js';
import { ENRICHMENT_CATEGORIES, SCALE_QUESTIONS } from './digital-twin-constants.js';
import { readFile } from 'node:fs/promises';
import { analyzeEnrichmentList, generateEnrichmentQuestion, processEnrichmentAnswer } from './digital-twin-enrichment.js';
import { getDigitalTwinContextWithDocs } from './digital-twin-context.js';
import { callProviderAI } from './digital-twin-helpers.js';
import { loadMeta, saveMeta } from './digital-twin-meta.js';
import { buildPrompt } from '../promptService.js';
import { applyTemplate } from '../../lib/promptTemplate.js';
import { getActiveProvider, getProviderById } from '../provider/providers.js';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn(async () => '# Existing content\n') }));
vi.mock('../../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: run => run() }));
vi.mock('../../lib/fileUtils.js', () => ({ atomicWrite: vi.fn() }));
vi.mock('./digital-twin-analysis.js', async (original) => ({ applyConfidenceDimensions: (await original()).applyConfidenceDimensions, refreshLocalConfidence: vi.fn() }));
vi.mock('./digital-twin-context.js', () => ({ getDigitalTwinContextWithDocs: vi.fn(async () => ({ content: 'Sample context', truncated: false, chars: 14, limit: 8000, documentsUsed: [], documentsOmitted: 0 })) }));
vi.mock('./digital-twin-helpers.js', () => ({
  DIGITAL_TWIN_DIR: '/example/digital-twin',
  generateId: () => 'question-id',
  now: () => '2026-01-01T00:00:00.000Z',
  ensureSoulDir: vi.fn(),
  callProviderAI: vi.fn(),
  ensureDocumentInMeta: vi.fn(),
  UNREADABLE_REPLY: 'The reply could not be read'
}));
vi.mock('./digital-twin-meta.js', () => ({
  loadMeta: vi.fn(),
  saveMeta: vi.fn(),
  withMetaLock: run => run(),
  digitalTwinEvents: { emit: vi.fn() }
}));
vi.mock('../promptService.js', () => ({ buildPrompt: vi.fn() }));
vi.mock('../provider/providers.js', () => ({ getActiveProvider: vi.fn(), getProviderById: vi.fn() }));

const category = 'core_memories';
const { targetDoc, questions } = ENRICHMENT_CATEGORIES[category];
const providerId = 'sample-provider';
const disabledProvider = { id: providerId, enabled: false, defaultModel: 'sample-model' };
const entry = { category, question: 'What did you build?', answer: 'A sample project.' };

beforeEach(() => {
  vi.clearAllMocks();
  loadMeta.mockResolvedValue({
    enrichment: {
      completedCategories: [],
      questionsAnswered: { [category]: questions.length },
      scaleQuestionsAnswered: Object.fromEntries(SCALE_QUESTIONS.map(({ id }) => [id, 3]))
    }
  });
  buildPrompt.mockResolvedValue('Sample prompt');
  callProviderAI.mockResolvedValue({ text: 'Sample generated text' });
  getActiveProvider.mockResolvedValue(disabledProvider);
  getProviderById.mockResolvedValue(disabledProvider);
});

describe('Digital Twin enrichment provider admission', () => {
  it.each([
    [providerId, 'PROVIDER_DISABLED', `Provider ${providerId} is disabled`],
    [undefined, 'NO_PROVIDER', 'No enabled AI provider available']
  ])('refuses to generate a question using a disabled provider (override %s)', async (override, code, message) => {
    await expect(generateEnrichmentQuestion(category, override)).rejects.toMatchObject({ status: 400, code, message });
    expect(callProviderAI).not.toHaveBeenCalled();
  });

  it('refuses an explicit disabled provider before processing or saving an answer', async () => {
    await expect(processEnrichmentAnswer({ ...entry, providerOverride: providerId }))
      .rejects.toMatchObject({ status: 400, code: 'PROVIDER_DISABLED', message: `Provider ${providerId} is disabled` });
    expect(getActiveProvider).not.toHaveBeenCalled();
    expect(callProviderAI).not.toHaveBeenCalled();
    expect(atomicWrite).not.toHaveBeenCalled();
    expect(saveMeta).not.toHaveBeenCalled();
  });

  it('persists raw markdown when the active provider is disabled', async () => {
    const rawMarkdown = '### What did you build?\n\nA sample project.\n\n';

    await expect(processEnrichmentAnswer(entry)).resolves.toMatchObject({ targetDoc, contentAdded: rawMarkdown });
    expect(callProviderAI).not.toHaveBeenCalled();
    expect(atomicWrite).toHaveBeenCalledWith(
      `/example/digital-twin/${targetDoc}`, `# Existing content\n\n${rawMarkdown}`, { mode: 0o600, dirMode: 0o700 }
    );
    expect(saveMeta).toHaveBeenCalledOnce();
  });
});

it.each(['decision_making', 'decision_heuristics'])('raises Decision Making from an answer in %s', async (name) => {
  expect(await processEnrichmentAnswer({ ...entry, category: name })).toMatchObject({ dimension: 'decision_making' });
});

describe('a generated follow-up question', () => {
  const enabled = { ...disabledProvider, enabled: true };
  const withAnswers = async (count) => {
    const meta = await loadMeta();
    meta.enrichment.answeredQuestions = { [category]: questions.map((_, i) => i) };
    meta.enrichment.questionsAnswered[category] = count;
    getActiveProvider.mockResolvedValue(enabled);
  };

  it.each([
    ['before', questions.length],
    ['after', questions.length + 1]
  ])('rejects with the provider error %s the first follow-up answer', async (_name, count) => {
    await withAnswers(count);
    callProviderAI.mockResolvedValue({ error: 'Quota used up' });
    await expect(generateEnrichmentQuestion(category)).rejects.toMatchObject({ status: 502, message: 'Quota used up' });
  });

  it('is written from a context that starts with the document of its category', async () => {
    await withAnswers(questions.length);
    await generateEnrichmentQuestion(category);
    expect(getDigitalTwinContextWithDocs).toHaveBeenCalledWith(expect.objectContaining({ firstDocument: targetDoc }));
  });

  it('is about the named trait, with its suggested questions and without the skipped ones', async () => {
    const { readFile: read } = await vi.importActual('node:fs/promises');
    const template = await read(new URL('../../../data.reference/prompts/stages/soul-enrichment.md', import.meta.url), 'utf8');
    buildPrompt.mockImplementation(async (_name, data) => applyTemplate(template, data));
    const assessments = 'personality_assessments';
    getActiveProvider.mockResolvedValue(enabled);
    const meta = await loadMeta();
    meta.enrichment.answeredQuestions = { [assessments]: [0, 1, 2] };
    meta.confidence = { gaps: [
      { dimension: 'openness', suggestedQuestions: ['What is new?'] },
      { dimension: 'agreeableness', suggestedQuestions: ['When do you give in?', 'Whom do you help?'] },
    ] };
    const promptFor = async (options) => {
      await generateEnrichmentQuestion(assessments, undefined, undefined, [], options);
      return callProviderAI.mock.lastCall[2];
    };

    const plain = await promptFor();
    const named = await promptFor({ dimension: 'agreeableness', skippedQuestions: ['Who upset you last?'] });
    expect(named).toContain('**Agreeableness**');
    expect(named).toContain('- When do you give in?\n- Whom do you help?\n');
    expect(named).toContain('- Who upset you last?\n');
    expect(named).not.toContain('What is new?');
    // An answer here does not count for this dimension, so the prompt does not name it.
    expect(await promptFor({ dimension: 'identity' })).toBe(plain);
    expect(plain).toContain('"""\n\n## Rules');
  });

  it('turns an empty reply into the fixed question once, then into no question', async () => {
    callProviderAI.mockResolvedValue({ text: ' ' });
    await withAnswers(questions.length);
    expect(await generateEnrichmentQuestion(category)).toMatchObject({ question: expect.stringContaining('What else should your digital twin know') });
    await withAnswers(questions.length + 1);
    expect(await generateEnrichmentQuestion(category)).toBeNull();
  });
});

describe('reading the list analysis reply', () => {
  const run = (reply) => {
    getProviderById.mockResolvedValue({ id: providerId, enabled: true });
    callProviderAI.mockResolvedValue(reply);
    return analyzeEnrichmentList('favorite_books', [{ title: 'Example Book' }], providerId, 'sample-model');
  };

  it.each([
    ['plain prose', { text: 'These books suggest curiosity.' }],
    ['an empty reply', { text: '' }],
    ['a reply with every field empty', { text: '{"itemAnalysis":[],"patterns":[],"suggestedDocument":""}' }],
    ['only blank entries', { text: '{"itemAnalysis":[{}],"patterns":[""],"personalityInsights":{"valuesWorldview":" "},"suggestedDocument":" "}' }],
  ])('is an error, with no document, for %s', async (_name, reply) => {
    expect(await run(reply)).toEqual({ error: 'The reply could not be read' });
  });

  it('rejects with the error of a failed call', async () => {
    await expect(run({ error: 'Provider timeout' })).rejects.toThrow('Provider timeout');
  });

  it('reads a reply that holds only patterns, and drops fields of the wrong type', async () => {
    expect(await run({ text: '{"patterns":["Curious"],"itemAnalysis":{},"suggestedDocument":7}' }))
      .toMatchObject({ patterns: ['Curious'], itemAnalysis: [], suggestedDocument: '' });
  });

  it('says when saving replaces a document that exists', async () => {
    const reply = { text: '{"suggestedDocument":"# Books"}' };
    expect(await run(reply)).toMatchObject({ replaces: true });
    readFile.mockRejectedValueOnce(Object.assign(new Error('no file'), { code: 'ENOENT' }));
    expect(await run(reply)).toMatchObject({ replaces: false });
  });
});
