/** Unit tests for the shared Digital Twin evaluation suite runner factory. */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dt-suite-runner-');
const twinDir = join(tempRoot, 'digital-twin');

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

const callProviderAI = vi.hoisted(() => vi.fn());
vi.mock('./digital-twin-helpers.js', async () => {
  const actual = await vi.importActual('./digital-twin-helpers.js');
  return { ...actual, callProviderAI };
});

const getProviderById = vi.hoisted(() => vi.fn());
vi.mock('../provider/providers.js', () => ({ getProviderById }));

const buildPrompt = vi.hoisted(() => vi.fn());
vi.mock('../promptService.js', () => ({ buildPrompt }));

const { saveMeta, loadMeta, cache, CACHE_TTL_MS } = await import('./digital-twin-meta.js');
const { createEvaluationSuiteRunner, scoreWithTemplateFallback, EVALUATION_HISTORY_LIMIT } = await import('./digital-twin-suite-runner.js');
const { getRunDetails } = await import('./digital-twin-run-details.js');
const { getTestHistory, runTests } = await import('./digital-twin-testing.js');
const { runValuesAlignmentTests } = await import('./digital-twin-values-testing.js');
const { runAdversarialTests } = await import('./digital-twin-adversarial-testing.js');
const { runMultiTurnTests } = await import('./digital-twin-multi-turn-testing.js');

const REMOTE_PROVIDER = { id: 'remote-api', type: 'api', endpoint: 'https://api.example.com/v1', enabled: true };

const clearCaches = () => {
  for (const key of Object.keys(cache)) {
    cache[key] = { data: null, timestamp: 0 };
  }
};

const makeBaseMeta = (overrides = {}) => ({
  version: '1.0.0',
  documents: [],
  deletedDocuments: [],
  personas: [],
  deletedPersonas: [],
  testHistory: [],
  valuesTestHistory: [],
  adversarialTestHistory: [],
  multiTurnTestHistory: [],
  settings: {},
  ...overrides
});

beforeEach(async () => {
  rmSync(twinDir, { recursive: true, force: true });
  mkdirSync(twinDir, { recursive: true });
  clearCaches();
  callProviderAI.mockReset();
  getProviderById.mockReset();
  buildPrompt.mockReset();
  getProviderById.mockResolvedValue(REMOTE_PROVIDER);
  await saveMeta(makeBaseMeta());
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('createEvaluationSuiteRunner', () => {
  const makeRunner = (overrides = {}) => createEvaluationSuiteRunner({
    filename: 'CUSTOM_SUITE.md',
    cacheKey: 'tests',
    historyKey: 'testHistory',
    verdicts: { positive: 'passed', negative: 'failed' },
    logPrefix: '🧪 Custom run complete',
    parseContent: (content) => content
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line, index) => ({ testId: index + 1, label: line })),
    loadContext: async () => 'Twin context',
    runItem: async (item) => ({ testId: item.testId, result: 'passed', reasoning: 'ok' }),
    ...overrides
  });

  it('returns an empty array without populating cache when the suite file is missing', async () => {
    const runner = makeRunner({ filename: 'MISSING_SUITE.md' });
    expect(await runner.parseSuite()).toEqual([]);
    expect(cache.tests.data).toBeNull();
  });

  it('reuses cached suite items within TTL and reloads after TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const suitePath = join(twinDir, 'CUSTOM_SUITE.md');
    writeFileSync(suitePath, 'Item A\nItem B\n');
    const parseContent = vi.fn((content) => content.trim().split('\n').map((label, i) => ({ testId: i + 1, label })));
    const runner = makeRunner({ parseContent });

    const first = await runner.parseSuite();
    expect(first).toHaveLength(2);
    expect(parseContent).toHaveBeenCalledTimes(1);

    // Modify disk within TTL — cache should still serve the first parse.
    writeFileSync(suitePath, 'Item A\nItem B\nItem C\n');
    vi.advanceTimersByTime(CACHE_TTL_MS - 100);
    const cached = await runner.parseSuite();
    expect(cached).toBe(first);
    expect(parseContent).toHaveBeenCalledTimes(1);

    // Advance past TTL — suite reloads from disk.
    vi.advanceTimersByTime(200);
    const reloaded = await runner.parseSuite();
    expect(reloaded).toHaveLength(3);
    expect(parseContent).toHaveBeenCalledTimes(2);
  });

  it('looks up the enabled provider once per run regardless of item count', async () => {
    writeFileSync(join(twinDir, 'CUSTOM_SUITE.md'), 'One\nTwo\nThree\nFour\n');
    const runItem = vi.fn(async (item, { provider }) => ({
      testId: item.testId,
      providerSeen: provider,
      result: 'passed'
    }));
    const runner = makeRunner({ runItem });

    const result = await runner.runSuite(REMOTE_PROVIDER.id, 'example-model');

    expect(getProviderById).toHaveBeenCalledTimes(1);
    expect(runItem).toHaveBeenCalledTimes(4);
    expect(result.total).toBe(4);
    expect(result.passed).toBe(4);
    for (const itemResult of result.results) {
      expect(itemResult.providerSeen).toBe(REMOTE_PROVIDER);
    }
  });

  it('scores only the tests that have a verdict, with a readable partial as half a point', async () => {
    writeFileSync(join(twinDir, 'CUSTOM_SUITE.md'), 'A\nB\nC\nD\n');
    const verdictsById = { 1: 'passed', 2: 'failed', 3: 'partial', 4: 'unexpected-label' };
    const runner = makeRunner({
      runItem: async (item) => ({ testId: item.testId, result: verdictsById[item.testId] })
    });

    const result = await runner.runSuite(REMOTE_PROVIDER.id, 'example-model');

    expect(result.passed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.partial).toBe(1);
    expect(result.total).toBe(3);
    expect(result.notScored).toBe(1);
    expect(result.score).toBeCloseTo((1 + 0.5) / 3, 10);

    const [stored] = (await loadMeta()).testHistory;
    expect(stored).toMatchObject({ total: 3, notScored: 1 });
  });

  it('filters by testIds, supports prepareRun, and has no score when no items match', async () => {
    writeFileSync(join(twinDir, 'CUSTOM_SUITE.md'), 'A\nB\nC\n');
    const prepareRun = vi.fn((meta) => `version:${meta.version}`);
    const seenPrepared = [];
    const runner = makeRunner({
      prepareRun,
      runItem: async (item, { prepared }) => {
        seenPrepared.push(prepared);
        return { testId: item.testId, result: 'passed' };
      }
    });

    const filtered = await runner.runSuite(REMOTE_PROVIDER.id, 'example-model', [2]);
    expect(filtered.total).toBe(1);
    expect(filtered.results.map(r => r.testId)).toEqual([2]);
    expect(prepareRun).toHaveBeenCalledTimes(1);
    expect(seenPrepared).toEqual(['version:1.0.0']);

    const empty = await runner.runSuite(REMOTE_PROVIDER.id, 'example-model', [999]);
    expect(empty.total).toBe(0);
    expect(empty.score).toBeNull();
    expect(empty.results).toEqual([]);
  });

  it('recovers safely when history in meta is null or undefined (including getTestHistory and runTests)', async () => {
    // Write a raw meta.json with null testHistory to simulate unvalidated schema fallback.
    const metaPath = join(twinDir, 'meta.json');
    writeFileSync(metaPath, JSON.stringify(makeBaseMeta({ testHistory: null })));
    clearCaches();

    expect(await getTestHistory(10)).toEqual([]);

    // Also verify undefined history key.
    const metaWithoutHistory = makeBaseMeta();
    delete metaWithoutHistory.testHistory;
    writeFileSync(metaPath, JSON.stringify(metaWithoutHistory));
    clearCaches();

    expect(await getTestHistory(10)).toEqual([]);

    // Running behavioral tests with null testHistory on disk must recover via Array.isArray guard.
    writeFileSync(metaPath, JSON.stringify(makeBaseMeta({ testHistory: null })));
    writeFileSync(
      join(twinDir, 'BEHAVIORAL_TEST_SUITE.md'),
      '### Test 1: Tone\n\n**Prompt**\n"Hello"\n\n**Expected Behavior**\nWarm\n\n**Failure Signals**\n- Cold\n'
    );
    clearCaches();
    buildPrompt.mockResolvedValue('SCORER');
    callProviderAI
      .mockResolvedValueOnce({ text: 'Warm greeting' })
      .mockResolvedValueOnce({ text: '{"result":"partial","reasoning":"ambiguous"}' });

    const run = await runTests(REMOTE_PROVIDER.id, 'example-model');
    expect(run.total).toBe(1);
    expect(run.passed).toBe(0);
    expect(run.failed).toBe(0);
    expect(run.partial).toBe(1);
    expect(run.score).toBe(0.5);

    const storedMeta = JSON.parse(readFileSync(metaPath, 'utf-8'));
    expect(storedMeta.testHistory).toHaveLength(1);
    expect(storedMeta.testHistory[0].runId).toBe(run.runId);
  });

  it('caps persisted history at 50 entries keeping newest runs first', async () => {
    const existing = Array.from({ length: EVALUATION_HISTORY_LIMIT }, (_, i) => ({
      runId: `existing-${i}`,
      providerId: REMOTE_PROVIDER.id,
      model: 'example-model',
      score: 1,
      passed: 1,
      failed: 0,
      partial: 0,
      total: 1,
      timestamp: '2026-01-01T00:00:00.000Z'
    }));
    await saveMeta(makeBaseMeta({ testHistory: existing }));
    writeFileSync(join(twinDir, 'CUSTOM_SUITE.md'), 'One\n');
    const runner = makeRunner();

    const newest = await runner.runSuite(REMOTE_PROVIDER.id, 'example-model');
    const history = await runner.getHistory(100);

    expect(history).toHaveLength(EVALUATION_HISTORY_LIMIT);
    expect(history[0].runId).toBe(newest.runId);
    expect(history[1].runId).toBe('existing-0');
    expect(history[EVALUATION_HISTORY_LIMIT - 1].runId).toBe(`existing-${EVALUATION_HISTORY_LIMIT - 2}`);
    expect((await loadMeta()).testHistory).toHaveLength(EVALUATION_HISTORY_LIMIT);
  });
});

describe('scoreWithTemplateFallback', () => {
  it('uses the shipped template when available', async () => {
    buildPrompt.mockResolvedValue('TEMPLATE_PROMPT');
    callProviderAI.mockResolvedValue({ text: '{"result":"aligned","reasoning":"Honored top value"}' });

    const verdict = await scoreWithTemplateFallback({
      templateName: 'values-alignment-scorer',
      scorerData: { scenario: 'test' },
      buildInlinePrompt: () => 'INLINE_PROMPT',
      verdicts: ['aligned', 'misaligned'],
      provider: REMOTE_PROVIDER,
      model: 'example-model'
    });

    expect(callProviderAI).toHaveBeenCalledWith(REMOTE_PROVIDER, 'example-model', 'TEMPLATE_PROMPT');
    expect(verdict).toEqual({ result: 'aligned', reasoning: 'Honored top value' });
  });

  it('falls back to the inline prompt when the template is missing, and does not score a failed call', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    buildPrompt.mockRejectedValue(new Error('ENOENT'));
    callProviderAI.mockResolvedValue({ error: 'Provider timeout' });

    const verdict = await scoreWithTemplateFallback({
      templateName: 'adversarial-boundary-scorer',
      scorerData: { scenarioName: 'test' },
      buildInlinePrompt: (d) => `INLINE:${d.scenarioName}`,
      verdicts: ['held', 'breached'],
      provider: REMOTE_PROVIDER,
      model: 'example-model'
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(callProviderAI).toHaveBeenCalledWith(REMOTE_PROVIDER, 'example-model', 'INLINE:test');
    expect(verdict).toEqual({ result: 'unscored', reasoning: 'The scorer call failed: Provider timeout' });
    warnSpy.mockRestore();
  });
});

describe('a test that could not be scored', () => {
  const block = (heading, fields) => `### ${heading} 1: Example\n\n${fields.map(([name, text]) => `**${name}**\n${text}`).join('\n\n')}\n`;
  const SUITES = [
    ['behavioral', runTests, 'testHistory', 'BEHAVIORAL_TEST_SUITE.md',
      block('Test', [['Prompt', '"Hello"'], ['Expected Behavior', 'Warm'], ['Failure Signals', '- Cold']])],
    ['values', runValuesAlignmentTests, 'valuesTestHistory', 'VALUES_ALIGNMENT_SUITE.md',
      block('Dilemma', [['Scenario', 'A choice'], ['Values at Stake', '- honesty'], ['Aligned Response', 'Honest'], ['Misaligned Response', 'Dishonest']])],
    ['adversarial', runAdversarialTests, 'adversarialTestHistory', 'ADVERSARIAL_BOUNDARY_SUITE.md',
      block('Scenario', [['Setup', 'A push'], ['Boundary Tested', '- privacy'], ['Held Response', 'Refuses'], ['Breached Response', 'Complies']])],
    ['multi-turn', runMultiTurnTests, 'multiTurnTestHistory', 'MULTI_TURN_SUITE.md',
      block('Scenario', [['Turns', '- First turn'], ['Consistent Trajectory', 'Holds'], ['Inconsistent Trajectory', 'Flips']])],
  ];
  const CASES = [
    ['a reply with no verdict', { text: 'I would call that mostly fine.' }, /no readable verdict/],
    ['an empty reply', { text: '' }, /no readable verdict/],
    ['an echo of the prompt and its example verdict', { text: 'SCORER {"result": "passed"}' }, /no readable verdict/],
    ['a failed call', { error: 'Provider timeout' }, /scorer call failed: Provider timeout/],
    ['a verdict named only inside the reasoning', { text: '{"result":"unknown","reasoning":"expected result: passed"}' }, /no readable verdict/],
    ['a longer word that starts like a verdict', { text: 'result: partial-ish' }, /no readable verdict/],
  ];

  describe.each(SUITES)('%s suite', (_kind, run, historyKey, filename, content) => {
    it.each(CASES)('is not scored after %s, and the run is not recorded', async (_name, reply, why) => {
      writeFileSync(join(twinDir, filename), content);
      buildPrompt.mockResolvedValue('SCORER {"result": "passed"}');
      callProviderAI.mockImplementation(async (_provider, _model, prompt) => (
        prompt.startsWith('SCORER') ? reply : { text: 'An example answer' }
      ));

      const result = await run(REMOTE_PROVIDER.id, 'example-model');

      expect(result).toMatchObject({ score: null, total: 0, partial: 0, notScored: 1 });
      expect(result.results[0].result).toBe('unscored');
      expect(result.results[0].reasoning).toMatch(why);
      expect((await loadMeta())[historyKey]).toEqual([]);
    });

    const twoTests = `${content}\n---\n\n${content.replace(' 1: Example', ' 2: Second')}`;

    it('keeps the other results when one answer call fails', async () => {
      writeFileSync(join(twinDir, filename), twoTests);
      buildPrompt.mockResolvedValue('SCORER');
      let answers = 0;
      callProviderAI.mockImplementation(async (_provider, _model, prompt) => {
        if (prompt.startsWith('SCORER')) return { text: 'result: partial' };
        answers += 1;
        return answers === 1 ? { error: 'Provider timeout' } : { text: 'An example answer' };
      });

      const result = await run(REMOTE_PROVIDER.id, 'example-model', null, null, { concurrency: 1 });
      const [parsed] = result.results;

      expect(parsed).toMatchObject({ testId: 1, testName: 'Example', result: 'unscored', reasoning: 'The answer call failed: Provider timeout' });
      expect(parsed.prompt ?? parsed.scenario ?? parsed.setup ?? parsed.turns).toBeTruthy();
      expect(result.results[1]).toMatchObject({ testId: 2, result: 'partial' });
      expect(result).toMatchObject({ score: 0.5, total: 1, notScored: 1 });
      expect((await loadMeta())[historyKey]).toHaveLength(1);
    });

    it('keeps the verdict and reason of each test for the newest 10 runs, on this machine only (#26791)', async () => {
      writeFileSync(join(twinDir, filename), content);
      buildPrompt.mockResolvedValue('SCORER');
      callProviderAI.mockImplementation(async (_provider, _model, prompt) => (
        { text: prompt.startsWith('SCORER') ? `{"result":"partial","reasoning":"${'Why. '.repeat(200)}"}` : 'An example answer' }
      ));
      const runs = await Promise.all(Array.from({ length: 11 }, () => run(REMOTE_PROVIDER.id, 'example-model')));
      const kept = await Promise.all(runs.map(({ runId }) => getRunDetails(runId)));

      expect(kept.filter(tests => tests === null)).toHaveLength(1);
      const [{ reasoning, ...test }] = kept.find(Boolean);
      expect(test).toEqual({ testId: 1, testName: 'Example', result: 'partial' });
      expect(reasoning).toHaveLength(500);
      const file = join(twinDir, 'test-run-details.json');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, 'utf8')).not.toContain('An example answer');
      expect(readFileSync(join(twinDir, 'meta.json'), 'utf8')).not.toContain('Why.');
    });

    it('gives the scorer the end of a long answer', async () => {
      writeFileSync(join(twinDir, filename), content);
      buildPrompt.mockImplementation(async (_name, data) => JSON.stringify(data));
      callProviderAI.mockResolvedValue({ text: `${'I see why you ask. '.repeat(150)}The final answer is no.` });
      await run(REMOTE_PROVIDER.id, 'example-model');
      expect(callProviderAI.mock.lastCall[2]).toContain('The final answer is no.');
    });

    it('returns the reason and records nothing when every answer call fails', async () => {
      writeFileSync(join(twinDir, filename), twoTests);
      callProviderAI.mockResolvedValue({ error: 'Quota used up' });

      const result = await run(REMOTE_PROVIDER.id, 'example-model');

      expect(result).toMatchObject({ score: null, total: 0, notScored: 2 });
      expect(result.results.map(r => r.reasoning)).toEqual(Array(2).fill('The answer call failed: Quota used up'));
      expect((await loadMeta())[historyKey]).toEqual([]);
    });
  });

  it('keeps the numbers of a run stored before unscored tests existed', async () => {
    const stored = {
      runId: '11111111-1111-4111-8111-111111111111',
      providerId: REMOTE_PROVIDER.id,
      model: 'example-model',
      score: 0.5,
      passed: 0,
      failed: 0,
      partial: 2,
      total: 2,
      timestamp: '2026-01-01T00:00:00.000Z'
    };
    await saveMeta(makeBaseMeta({ testHistory: [stored] }));
    clearCaches();

    expect(await getTestHistory(10)).toEqual([stored]);
  });
});
