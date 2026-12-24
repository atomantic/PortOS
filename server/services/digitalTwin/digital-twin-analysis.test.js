import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { MAX_TWIN_CONTENT_CHARS, MAX_ANALYSIS_INPUT_CHARS } from './digital-twin-constants.js';
import { joinWritingSamples } from '../../lib/digitalTwin/inputLimits.js';
import { addTestsInputSchema } from '../../lib/digitalTwinValidation.js';

const tempRoot = createTempDataRoot('portos-dt-analysis-budget-');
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

const { saveMeta, cache } = await import('./digital-twin-meta.js');
const cacheModule = await import('./digital-twin-cache.js');
const {
  getAllTwinContent,
  getTwinContext,
  analyzeTraits,
  calculateConfidence,
  analyzeWritingSamples,
  detectContradictions,
  generateDynamicTests,
  validateCompleteness,
} = await import('./digital-twin-analysis.js');

function resetCache() {
  cacheModule.invalidateDigitalTwinCaches();
}

async function seedDocs(docs) {
  mkdirSync(twinDir, { recursive: true });
  const metaDocs = docs.map((doc, idx) => {
    writeFileSync(join(twinDir, doc.filename), doc.content, 'utf-8');
    return {
      id: `doc-${idx + 1}`,
      filename: doc.filename,
      title: doc.title,
      category: doc.category ?? 'core',
      enabled: doc.enabled ?? true,
      weight: doc.weight ?? 5,
      priority: doc.priority ?? idx,
    };
  });
  await saveMeta({
    version: '1.0.0',
    documents: metaDocs,
    deletedDocuments: [],
    personas: [],
    deletedPersonas: [],
    settings: {},
  });
  resetCache();
}

beforeEach(() => {
  rmSync(twinDir, { recursive: true, force: true });
  vi.clearAllMocks();
  mocks.getProviderById.mockResolvedValue({ id: 'example-provider', enabled: true });
  mocks.buildPrompt.mockImplementation(async (_stage, vars) => JSON.stringify(vars));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('getAllTwinContent', () => {
  it('orders enabled non-behavioral documents by weight desc then priority asc and respects maxChars', async () => {
    await seedDocs([
      { filename: 'LOW.md', title: 'Low', weight: 2, priority: 0, content: 'LOW_MARKER\n'.repeat(20) },
      { filename: 'HIGH_SECOND.md', title: 'High Second', weight: 9, priority: 2, content: 'HIGH_SECOND_MARKER\n'.repeat(20) },
      { filename: 'HIGH_FIRST.md', title: 'High First', weight: 9, priority: 1, content: 'HIGH_FIRST_MARKER\n'.repeat(20) },
      { filename: 'DISABLED.md', title: 'Disabled', weight: 10, priority: 0, enabled: false, content: 'DISABLED_MARKER' },
      { filename: 'TESTS.md', title: 'Tests', category: 'behavioral', weight: 10, priority: 0, content: 'BEHAVIORAL_MARKER' },
    ]);

    const full = await getAllTwinContent();
    expect(full).not.toContain('DISABLED_MARKER');
    expect(full).not.toContain('BEHAVIORAL_MARKER');
    expect(full.indexOf('HIGH_FIRST_MARKER')).toBeLessThan(full.indexOf('HIGH_SECOND_MARKER'));
    expect(full.indexOf('HIGH_SECOND_MARKER')).toBeLessThan(full.indexOf('LOW_MARKER'));

    const bounded = await getAllTwinContent({ maxChars: 450 });
    expect(bounded.length).toBeLessThanOrEqual(450);
    expect(bounded).toContain('HIGH_FIRST_MARKER');
    expect(bounded).not.toContain('LOW_MARKER');
    expect(bounded).toContain('[context trimmed to fit the model window]');

    expect(await getAllTwinContent({ maxChars: 0 })).toBe('');

    const fullCtx = await getTwinContext();
    expect(fullCtx).toEqual({ text: full, truncated: false, chars: full.length, limit: null, documentsUsed: ['HIGH_FIRST.md', 'HIGH_SECOND.md', 'LOW.md'], documentsOmitted: 0 });
    const cutCtx = await getTwinContext({ maxChars: 450 });
    expect(cutCtx).toEqual({ text: bounded, truncated: true, chars: bounded.length, limit: 450, documentsUsed: ['HIGH_FIRST.md', 'HIGH_SECOND.md'], documentsOmitted: 1 });
    const roomyCtx = await getTwinContext({ maxChars: 100_000 });
    expect(roomyCtx).toMatchObject({ truncated: false, limit: 100_000 });
  });

  it('skips documents listed in meta.json that are missing on disk (ENOENT)', async () => {
    await seedDocs([
      { filename: 'PRESENT.md', title: 'Present', weight: 5, priority: 0, content: 'Present body' },
    ]);
    const meta = JSON.parse(JSON.stringify(cache.meta.data || await (await import('./digital-twin-meta.js')).loadMeta()));
    meta.documents.push({ id: 'missing-doc', filename: 'MISSING.md', title: 'Missing', category: 'core', enabled: true, weight: 8, priority: 0 });
    await saveMeta(meta);
    resetCache();

    const content = await getAllTwinContent();
    expect(content).toContain('Present body');
    expect(content).not.toContain('Missing');
  });
});

describe('detectContradictions and validateCompleteness (#21401)', () => {
  it('stops reading documents once combined content reaches 15,000 chars', async () => {
    await seedDocs([
      { filename: 'FIRST.md', title: 'First', weight: 10, priority: 0, content: 'First doc line.\n'.repeat(600) },
      { filename: 'SECOND.md', title: 'Second', weight: 9, priority: 1, content: 'Second doc line.\n'.repeat(600) },
      { filename: 'THIRD.md', title: 'Third', weight: 8, priority: 2, content: 'THIRD_DOC_MARKER should not be read' },
    ]);
    mocks.callProviderAI.mockResolvedValue({
      text: JSON.stringify({ issues: [], summary: 'No contradictions' }),
    });

    const result = await detectContradictions('example-provider', 'example-model');
    expect(result.issues).toEqual([]);

    const [, promptVars] = mocks.buildPrompt.mock.calls.find(([stage]) => stage === 'soul-contradiction-detector');
    expect(promptVars.soulContent.length).toBeLessThanOrEqual(15000);
    expect(promptVars.soulContent).toContain('FIRST.md');
    expect(promptVars.soulContent).not.toContain('THIRD_DOC_MARKER');
    expect(cacheModule.docContentCache.has(join(twinDir, 'FIRST.md'))).toBe(true);
    expect(cacheModule.docContentCache.has(join(twinDir, 'SECOND.md'))).toBe(true);
    expect(cacheModule.docContentCache.has(join(twinDir, 'THIRD.md'))).toBe(false);
  });

  it('reports how many documents were left out of the comparison', async () => {
    await seedDocs([
      { filename: 'FIRST.md', title: 'First', weight: 10, priority: 0, content: 'First doc line.\n'.repeat(600) },
      { filename: 'SECOND.md', title: 'Second', weight: 9, priority: 1, content: 'Second doc line.\n'.repeat(600) },
      { filename: 'THIRD.md', title: 'Third', weight: 8, priority: 2, content: 'Third doc line.' },
      { filename: 'FOURTH.md', title: 'Fourth', weight: 7, priority: 3, content: 'Fourth doc line.' },
    ]);
    mocks.callProviderAI.mockResolvedValue({ text: JSON.stringify({ issues: [], summary: 'None' }) });

    const result = await detectContradictions('example-provider', 'example-model');
    expect(result.context).toMatchObject({ truncated: true, limit: 15000, documentsOmitted: 2 });
    expect(result.message).toMatch(/^2 of 4 documents .* were not compared$/);
  });

  it('reports no shortening when every document fits', async () => {
    await seedDocs([
      { filename: 'FIRST.md', title: 'First', content: 'First doc line.' },
      { filename: 'SECOND.md', title: 'Second', content: 'Second doc line.' },
    ]);
    mocks.callProviderAI.mockResolvedValue({ text: JSON.stringify({ issues: [], summary: 'None' }) });

    const result = await detectContradictions('example-provider', 'example-model');
    expect(result.context).toMatchObject({ truncated: false, documentsOmitted: 0 });
    expect(result.message).toBeUndefined();
  });

  it('returns no issues list when there are not two documents to compare', async () => {
    await seedDocs([{ filename: 'FIRST.md', title: 'First', content: 'First doc line.' }]);

    expect(await detectContradictions('example-provider', 'example-model'))
      .toEqual({ message: 'Need at least 2 documents to detect contradictions' });
    expect(mocks.callProviderAI).not.toHaveBeenCalled();
  });

  describe('reading the reply', () => {
    const run = async (reply) => {
      await seedDocs([
        { filename: 'FIRST.md', title: 'First', content: 'First doc line.' },
        { filename: 'SECOND.md', title: 'Second', content: 'Second doc line.' },
      ]);
      mocks.callProviderAI.mockResolvedValue({ text: typeof reply === 'string' ? reply : JSON.stringify(reply) });
      return detectContradictions('example-provider', 'example-model');
    };

    it.each([
      ['plain prose', 'The two documents mostly agree, but one says always and the other never.'],
      ['an object as the list', { issues: { explanation: 'Always against never.' }, summary: 'One conflict.' }],
      ['a finding with no explanation', { issues: ['Always against never.'], summary: 'One conflict.' }],
    ])('is an error, not an empty list, for %s', async (_name, reply) => {
      const result = await run(reply);
      expect(result.error).toMatch(/could not be read/);
      expect(result).not.toHaveProperty('issues');
    });

    it('takes a summary with no list as no findings', async () => {
      expect(await run({ summary: 'The documents are consistent.' }))
        .toMatchObject({ issues: [], summary: 'The documents are consistent.' });
    });

    it('keeps a finding that names one document as text', async () => {
      const { issues } = await run({ issues: [{ severity: 'low', docs: 'FIRST.md', explanation: 'Always against never.' }] });
      expect(issues).toEqual([{ severity: 'low', docs: ['FIRST.md'], explanation: 'Always against never.' }]);
    });
  });

  it('skips missing files in validateCompleteness and uses cached reads', async () => {
    await seedDocs([
      { filename: 'SOUL.md', title: 'Identity Basics', weight: 10, priority: 0, content: 'My name is Example and my role is builder.' },
    ]);
    const { loadMeta } = await import('./digital-twin-meta.js');
    const meta = structuredClone(await loadMeta());
    meta.documents.push({ id: 'missing-doc', filename: 'VALUES.md', title: 'Core Values', category: 'core', enabled: true, weight: 5, priority: 1 });
    await saveMeta(meta);
    resetCache();

    const completeness = await validateCompleteness();
    expect(completeness.found).toBe(1);
    expect(cacheModule.docContentCache.has(join(twinDir, 'SOUL.md'))).toBe(true);
  });
});

describe('analyzeWritingSamples reading the reply', () => {
  const run = (reply) => {
    mocks.callProviderAI.mockResolvedValue({ text: typeof reply === 'string' ? reply : JSON.stringify(reply) });
    return analyzeWritingSamples(['An example sample.'], 'example-provider', 'example-model');
  };

  it.each([
    ['plain prose', 'You write in a warm and direct way.'],
    ['empty fields', { analysis: {}, suggestedContent: '' }],
    ['no usable field', { analysis: 'Warm and direct.' }],
  ])('is an error for %s', async (_name, reply) => {
    expect(await run(reply)).toEqual({ error: expect.stringMatching(/could not be read/) });
  });

  it.each([
    ['fields beside the document', { formality: 'casual', suggestedContent: '# Writing Style' }, { analysis: { formality: 'casual' }, suggestedContent: '# Writing Style' }],
    ['only a markdown document', 'Here it is:\n```markdown\n# Writing Style\n```', { analysis: {}, suggestedContent: '# Writing Style' }],
  ])('reads %s', async (_name, reply, expected) => {
    expect(await run(reply)).toEqual(expected);
  });
});

describe('generateDynamicTests reading the reply (#26665)', () => {
  const good = { testName: 'Says no', category: 'values', prompt: 'Can you do it today?', expectedBehavior: 'Declines', failureSignals: 'Agrees', rationale: 'Values' };
  const generate = async (tests) => {
    await seedDocs([{ filename: 'SOUL.md', title: 'Soul', content: 'An example line about values.\n'.repeat(10) }]);
    mocks.callProviderAI.mockResolvedValue({ text: JSON.stringify({ tests }) });
    return generateDynamicTests('example-provider', 'example-model');
  };

  it('joins a list of texts into lines that the suite takes', async () => {
    const { tests, error } = await generate([{ ...good, expectedBehavior: ['Declines', 'Says why'], failureSignals: ['Agrees', 'Invents a story'] }]);
    expect(error).toBeUndefined();
    expect(tests).toEqual([{ ...good, expectedBehavior: 'Declines\nSays why', failureSignals: 'Agrees\nInvents a story' }]);
    expect(addTestsInputSchema.safeParse({ tests }).success).toBe(true);
  });

  it('leaves out unusable tests, and a category or rationale that is not text', async () => {
    const { tests } = await generate([
      { ...good, prompt: '' }, { ...good, expectedBehavior: [{ text: 'Declines' }] }, { ...good, failureSignals: [] }, 'Says no', null,
      { ...good, category: ['values'], rationale: { from: 'Values' } },
    ]);
    const { category: _category, rationale: _rationale, ...fields } = good;
    expect(tests).toEqual([fields]);
    expect(addTestsInputSchema.safeParse({ tests }).success).toBe(true);
  });

  it.each([['no usable test', [{ ...good, testName: ' ' }]], ['an empty list', []]])('is an error for %s', async (_name, reply) => {
    expect(await generate(reply)).toMatchObject({ tests: [], error: expect.stringMatching(/could not be read/) });
  });
});

describe('LLM payload budgets (#21399)', () => {
  const largeDocs = [
    { filename: 'PRIMARY.md', title: 'Primary', weight: 10, priority: 0, content: 'Primary identity line.\n'.repeat(1_000) },
    { filename: 'SECONDARY.md', title: 'Secondary', weight: 6, priority: 1, content: 'Secondary detail line.\n'.repeat(1_000) },
    // Placed beyond 32,000 chars with openness keywords to verify local heuristic remains unbounded
    { filename: 'TAIL.md', title: 'Tail', weight: 1, priority: 2, content: 'TAIL_ONLY_MARKER curious creative explore novel experiment learn\n' },
  ];

  it('bounds twinContent in analyzeTraits before invoking callProviderAI', async () => {
    await seedDocs(largeDocs);
    mocks.callProviderAI.mockResolvedValue({
      text: JSON.stringify({ bigFive: { O: 0.7 }, valuesHierarchy: [], communicationProfile: {} }),
    });

    await analyzeTraits('example-provider', 'example-model', true);

    const [, promptVars] = mocks.buildPrompt.mock.calls.find(([stage]) => stage === 'twin-trait-extractor');
    expect(promptVars.twinContent.length).toBeLessThanOrEqual(MAX_TWIN_CONTENT_CHARS);
    expect(promptVars.twinContent).toContain('Primary identity line.');
    expect(promptVars.twinContent).not.toContain('TAIL_ONLY_MARKER');
    expect(promptVars.twinContent).toContain('[context trimmed to fit the model window]');
  });

  it('bounds twinContent in LLM calculateConfidence while keeping local heuristic confidence unbounded', async () => {
    await seedDocs(largeDocs);
    mocks.callProviderAI.mockResolvedValue({
      text: JSON.stringify({ overall: 0.8, dimensions: { openness: 0.8 }, gaps: [] }),
    });

    await calculateConfidence('example-provider', 'example-model');

    const [, promptVars] = mocks.buildPrompt.mock.calls.find(([stage]) => stage === 'twin-confidence-analyzer');
    expect(promptVars.twinContent.length).toBeLessThanOrEqual(MAX_TWIN_CONTENT_CHARS);
    expect(promptVars.twinContent).not.toContain('TAIL_ONLY_MARKER');
    expect(promptVars.twinContent).toContain('[context trimmed to fit the model window]');

    // Local heuristic path sees the tail document beyond MAX_TWIN_CONTENT_CHARS
    const localResult = await calculateConfidence();
    expect(localResult.method).toBe('local');
    expect(localResult.confidence.dimensions.openness).toBe(0.5);
  });

  it('refuses over-limit writing samples with no provider call, and sends an at-limit set in full', async () => {
    mocks.callProviderAI.mockResolvedValue({
      text: JSON.stringify({ analysis: { formality: 'casual' }, suggestedContent: '# Writing Style' }),
    });

    const headers = joinWritingSamples(['', '']).length;
    const split = (total) => ['x'.repeat(Math.ceil((total - headers) / 2)), 'x'.repeat(Math.floor((total - headers) / 2))];

    await expect(analyzeWritingSamples(split(MAX_ANALYSIS_INPUT_CHARS + 1), 'example-provider', 'example-model'))
      .rejects.toThrow(`${MAX_ANALYSIS_INPUT_CHARS + 1} characters, over the ${MAX_ANALYSIS_INPUT_CHARS}-character`);
    expect(mocks.callProviderAI).not.toHaveBeenCalled();

    const atLimit = split(MAX_ANALYSIS_INPUT_CHARS);
    await analyzeWritingSamples(atLimit, 'example-provider', 'example-model');

    const [, promptVars] = mocks.buildPrompt.mock.calls.find(([stage]) => stage === 'soul-writing-analyzer');
    expect(promptVars.samples).toBe(joinWritingSamples(atLimit));
  });
});
