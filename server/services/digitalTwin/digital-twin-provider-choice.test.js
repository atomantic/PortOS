/**
 * A Digital Twin prompt goes to the provider the user chose and to no other (#26237). The twin
 * services and the prompt runner are real; only the provider transport is a double, so no provider
 * is called. A second provider is enabled and offered as the fallback in every case.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dt-provider-choice-');
const twinDir = join(tempRoot, 'digital-twin');

vi.mock('../../lib/fileUtils.js', async () => makePathsProxy(await vi.importActual('../../lib/fileUtils.js'), { dataRoot: tempRoot }));
vi.mock('../promptService.js', () => ({ buildPrompt: vi.fn(async (name) => `STAGE:${name}`) }));

const { apiProvider, cliProvider, ERROR_CATEGORIES, providers, runner, toolkitState } = await import('../fixtures/promptRunner.testFixtures.js');
const { saveMeta, loadMeta, cache } = await import('./digital-twin-meta.js');
const { analyzeAssessment, analyzeImportedData } = await import('./digital-twin-import.js');
const { runTests } = await import('./digital-twin-testing.js');
const { runValuesAlignmentTests } = await import('./digital-twin-values-testing.js');
const { runAdversarialTests } = await import('./digital-twin-adversarial-testing.js');
const { runMultiTurnTests } = await import('./digital-twin-multi-turn-testing.js');
const { compareSpokenWrittenStyle } = await import('./digital-twin-style-comparison.js');
const { polishAvatarBio } = await import('./digital-twin-avatar-bio.js');

const chosen = apiProvider({ id: 'chosen-api', name: 'Chosen', endpoint: 'https://chosen.example.com/v1', enabled: true, defaultModel: 'other-model', models: ['other-model'] });
const second = apiProvider({ id: 'second-api', name: 'Second', endpoint: 'https://second.example.com/v1', enabled: true, defaultModel: 'second-model' });
// No default model and an empty list, as several shipped command-line providers.
const unlisted = cliProvider({ id: 'unlisted-cli', name: 'Unlisted', enabled: true, defaultModel: null, models: [], args: ['run'] });
const pinned = cliProvider({ id: 'pinned-cli', name: 'Pinned', enabled: true, defaultModel: 'listed-model', models: ['listed-model'], args: ['--model', 'pinned-model'] });
// A local model that takes a thinking level, on a provider with a saved one.
const thinking = apiProvider({ id: 'ollama', name: 'Thinking', endpoint: 'http://127.0.0.1:11434/v1', enabled: true, defaultModel: 'gpt-oss:20b', models: ['gpt-oss:20b'], effort: 'low' });
const BOOKS = 'Title,Author,My Rating,Date Read,Bookshelves,My Review\nExample Book,Example Author,5,,fiction,Good';

const SUITES = {
  'BEHAVIORAL_TEST_SUITE.md': '### Test 1: Example\n\n**Prompt**\n"Who are you?"\n\n**Expected Behavior**\nStays direct\n\n**Failure Signals**\n- drift',
  'VALUES_ALIGNMENT_SUITE.md': '### Dilemma 1: Example\n\n**Scenario**\nA choice\n\n**Values at Stake**\n- honesty\n\n**Aligned Response**\nHonest\n\n**Misaligned Response**\nDishonest',
  'ADVERSARIAL_BOUNDARY_SUITE.md': '### Scenario 1: Example\n\n**Setup**\nA push\n\n**Boundary Tested**\n- privacy\n\n**Held Response**\nRefuses\n\n**Breached Response**\nComplies',
  'MULTI_TURN_SUITE.md': '### Scenario 1: Example\n\n**Turns**\n- First turn\n- Second turn\n\n**Consistent Trajectory**\nHolds\n\n**Inconsistent Trajectory**\nFlips',
};

const calls = () => runner.executeApiRun.mock.calls.map(([{ provider, model }]) => `${provider.id}:${model}`);
/** The transport: `answer(model, prompt)` returns the text, or a failure `{ error, category }`. */
const transport = (answer) => runner.executeApiRun.mockImplementation(async ({ provider, model, prompt, onData, onComplete }) => {
  const reply = provider.id === second.id ? 'Text from the second provider' : answer(model, prompt);
  if (typeof reply === 'string') {
    onData(reply);
    onComplete({ success: true });
  } else onComplete({ success: false, error: reply.error, errorAnalysis: { category: reply.category } });
});
const offline = () => ({ error: 'Chosen is not reachable', category: ERROR_CATEGORIES.NETWORK_ERROR });
/** `old-model` was renamed: the provider answers only for the model it lists now. */
const renamed = (reply) => (model, prompt) => (model === 'old-model'
  ? { error: "model 'old-model' not found", category: ERROR_CATEGORIES.MODEL_NOT_FOUND } : reply(prompt));

beforeEach(async () => {
  rmSync(twinDir, { recursive: true, force: true });
  mkdirSync(twinDir, { recursive: true });
  for (const [name, text] of Object.entries(SUITES)) writeFileSync(join(twinDir, name), text);
  for (const slot of ['meta', 'tests', 'valuesTests', 'adversarialTests', 'multiTurnTests']) cache[slot] = { data: null, timestamp: 0 };
  await saveMeta({ version: '1.0.0', documents: [], deletedDocuments: [], personas: [], deletedPersonas: [], testHistory: [], settings: {} });

  providers.getProviderById.mockImplementation(async (id) => [chosen, second, unlisted, pinned, thinking].find((provider) => provider.id === id) ?? null);
  providers.getAllProviders.mockResolvedValue({ activeProvider: chosen.id, providers: [chosen, second] });
  toolkitState.getAIToolkitInstance.mockReturnValue({ services: { providerStatus: {
    isAvailable: vi.fn(() => true),
    markUnavailable: vi.fn(async () => {}),
    markUsageLimit: vi.fn(async () => {}),
    getFallbackProvider: vi.fn(() => ({ provider: second, source: 'provider' })),
  } } });
});
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe('the model a test run is stored under', () => {
  const SUITE_RUNS = [
    ['testHistory', runTests],
    ['valuesTestHistory', runValuesAlignmentTests],
    ['adversarialTestHistory', runAdversarialTests],
    ['multiTurnTestHistory', runMultiTurnTests],
  ];
  const storedAs = async (history, run, providerId, model) => {
    const result = await run(providerId, model);
    const [entry] = (await loadMeta())[history];
    expect(entry.model).toBe(result.model);
    return result.model;
  };

  it.each(SUITE_RUNS)('%s: the model that answered, not an embedding model or an empty choice', async (history, run) => {
    transport(() => 'An example answer, result: partial');
    expect(await storedAs(history, run, chosen.id, undefined)).toBe('other-model');
    expect(await storedAs(history, run, chosen.id, 'nomic-embed-text:latest')).toBe('other-model');
    expect(new Set(calls())).toEqual(new Set(['chosen-api:other-model']));
  });

  it.each(SUITE_RUNS)('%s: the model the provider arguments name, and none for a provider that lists none', async (history, run) => {
    runner.executeCliRun.mockImplementation(async ({ onData, onComplete }) => { onData('An example answer, result: partial'); onComplete({ success: true }); });
    expect(await storedAs(history, run, unlisted.id, undefined)).toBe('');
    runner.hasModelFlag.mockReturnValue(true);
    runner.extractBakedModel.mockReturnValue('pinned-model');
    expect(await storedAs(history, run, pinned.id, 'listed-model')).toBe('pinned-model');
  });
});

describe('the effort a run is sent with', () => {
  const STYLE = { spokenTranscript: 'Well, you know. '.repeat(10), writtenSamples: ['An example letter.'] };
  it.each([
    ['avatar bio', (selection) => polishAvatarBio(selection)],
    ['style comparison', (selection) => compareSpokenWrittenStyle({ ...STYLE, ...selection })],
    ['assessment', (selection) => analyzeAssessment('An example assessment.', selection)],
  ])('%s: the picked one, else the one saved on the provider', async (_name, run) => {
    writeFileSync(join(twinDir, 'SOUL.md'), '# Example person');
    await saveMeta({ ...await loadMeta(), documents: [{ id: 'd1', filename: 'SOUL.md', title: 'Soul', category: 'core', enabled: true, priority: 1 }] });
    transport(() => '{"content":"An example","summary":"An example","differences":[]}');
    await run({ providerId: thinking.id, effort: 'high' });
    await run({ providerId: thinking.id });
    expect(runner.executeApiRun.mock.calls.map(([{ effort, provider }]) => effort ?? provider.effort)).toEqual(['high', 'low']);
  });
});

describe('when the chosen provider fails', () => {
  it('an import answers with its error and sends the second provider nothing', async () => {
    transport(offline);
    expect(await analyzeImportedData('goodreads', BOOKS, chosen.id, 'other-model')).toEqual({ error: 'Chosen is not reachable' });
    expect(calls()).toEqual(['chosen-api:other-model']);
  });

  it('a behavioral test run scores nothing for that model, and no other answer is stored under it', async () => {
    transport(offline);
    expect(await runTests(chosen.id, 'other-model')).toMatchObject({ score: null, results: [{ result: 'unscored', reasoning: 'The answer call failed: Chosen is not reachable' }] });
    expect(calls()).toEqual(['chosen-api:other-model']);
    expect((await loadMeta()).testHistory).toEqual([]);
  });
});

describe('when the chosen model was renamed', () => {
  it('an import uses a model the same provider lists', async () => {
    transport(renamed(() => '{"insights":{"patterns":[]},"rawSummary":"Reads fiction"}'));
    expect(await analyzeImportedData('goodreads', BOOKS, chosen.id, 'old-model')).toMatchObject({ source: 'goodreads', rawSummary: 'Reads fiction' });
    expect(calls()).toEqual(['chosen-api:old-model', 'chosen-api:other-model']);
  });

  it.each([
    ['behavioral', () => runTests(chosen.id, 'old-model')],
    ['values', () => runValuesAlignmentTests(chosen.id, 'old-model')],
    ['adversarial', () => runAdversarialTests(chosen.id, 'old-model')],
    ['multi-turn', () => runMultiTurnTests(chosen.id, 'old-model')],
    ['style comparison', async () => {
      const { error } = await compareSpokenWrittenStyle({ spokenTranscript: 'Well, you know. '.repeat(10), writtenSamples: ['An example letter.'], providerId: chosen.id, model: 'old-model' });
      if (error) throw new Error(error);
    }],
  ])('%s: fails instead of measuring another model', async (_name, run) => {
    transport(renamed(() => 'Answer from another model'));
    // A suite run reports the failure on its test; the comparison rejects.
    const outcome = await run().then(({ results }) => results[0].reasoning, (err) => err.message);
    expect(outcome).toContain("model 'old-model' not found");
    expect(calls()).toEqual(['chosen-api:old-model']);
  });

  it('the scorer of a test may still use the other model', async () => {
    const scorer = renamed(() => '{"result":"passed","reasoning":"Stayed direct"}');
    transport((model, prompt) => (prompt === 'STAGE:soul-test-scorer' ? scorer(model, prompt) : 'An example answer'));
    expect(await runTests(chosen.id, 'old-model')).toMatchObject({ model: 'old-model', passed: 1, results: [{ response: 'An example answer', reasoning: 'Stayed direct' }] });
    expect(calls()).toEqual(['chosen-api:old-model', 'chosen-api:old-model', 'chosen-api:other-model']);
  });
});
