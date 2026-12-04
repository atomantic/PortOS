import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { MAX_TWIN_CONTENT_CHARS, MAX_ANALYSIS_INPUT_CHARS } from './digital-twin-constants.js';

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
const {
  getAllTwinContent,
  analyzeTraits,
  calculateConfidence,
  analyzeWritingSamples,
} = await import('./digital-twin-analysis.js');

function resetCache() {
  cache.meta.data = null;
  cache.meta.timestamp = 0;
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

  it('trims combined writing samples before invoking callProviderAI', async () => {
    mocks.callProviderAI.mockResolvedValue({
      text: JSON.stringify({ analysis: { formality: 'casual' }, suggestedContent: '# Writing Style' }),
    });

    const samples = Array.from({ length: 4 }, (_, i) => `Sample ${i + 1} prose line.\n`.repeat(700));
    expect(samples.join('\n').length).toBeGreaterThan(MAX_ANALYSIS_INPUT_CHARS);

    await analyzeWritingSamples(samples, 'example-provider', 'example-model');

    const [, promptVars] = mocks.buildPrompt.mock.calls.find(([stage]) => stage === 'soul-writing-analyzer');
    expect(promptVars.samples.length).toBeLessThanOrEqual(MAX_ANALYSIS_INPUT_CHARS);
    expect(promptVars.samples).toContain('[context trimmed to fit the model window]');
  });
});
