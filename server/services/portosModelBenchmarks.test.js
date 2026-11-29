import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('./aiProvider.js', () => ({ callProviderAISimple: vi.fn() }));
vi.mock('./modelComparison.js', () => ({ recordPortosModelBenchmark: vi.fn().mockResolvedValue(undefined) }));

import { callProviderAISimple } from './aiProvider.js';
import { recordPortosModelBenchmark } from './modelComparison.js';
import { runPortosModelBenchmark } from './portosModelBenchmarks.js';

const codexProvider = {
  id: 'codex',
  name: 'Codex CLI',
  type: 'cli',
  command: 'codex',
  textTransport: 'codex-app-server',
  textTransportEnabled: true,
  textTransportReadRiskAcknowledged: true,
  enabled: true,
  effort: 'ultra',
};

const answer = (text, extra = {}) => ({ text, usage: { inputTokens: 20, outputTokens: 2 }, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  recordPortosModelBenchmark.mockResolvedValue(undefined);
});

it('stores the effective Codex effort and scores all five explicit tasks', async () => {
  const answers = ['175', 'PORTOS-USAGE', '2,3', '105.75', '1,4'];
  callProviderAISimple.mockImplementation(async () => answer(answers.shift(), { effort: 'max', model: 'gpt-6-sol' }));

  const result = await runPortosModelBenchmark({ provider: codexProvider, model: 'gpt-6-sol', effort: 'high' });

  expect(result.complete).toBe(true);
  expect(result.observation).toMatchObject({
    provider: 'Codex CLI',
    model: 'gpt-6-sol',
    effort: 'max',
    billing: 'subscription',
    benchmark: 'PortOS Task Bench v1 (deterministic)',
    quality: { value: 100 },
    tokensPerRun: { value: 110 },
    tokenBasis: 'measured',
    completedTasks: 5,
    totalTasks: 5,
  });
  expect(callProviderAISimple).toHaveBeenCalledTimes(5);
  expect(callProviderAISimple.mock.calls[0][0]).toMatchObject({ effort: 'high' });
  expect(result.observation.configuration).toContain('transport=codex-text');
  expect(result.observation.configuration).not.toContain('max_tokens=');
  expect(recordPortosModelBenchmark).toHaveBeenCalledWith(result.observation);
  expect(JSON.stringify(result.observation)).not.toContain('PORTOS-USAGE');
});

it('allows HTTP reasoning before each answer and records the applied budget and effort', async () => {
  const answers = ['175', 'PORTOS-USAGE', '2,3', '105.75', '1,4'];
  callProviderAISimple.mockImplementation(async (_provider, _model, _prompt, { max_tokens }) => (
    max_tokens > 256
      ? answer(answers.shift(), { usage: { inputTokens: 20, outputTokens: 258 } })
      : { error: 'The completion budget was exhausted', finishReason: 'length' }
  ));

  const result = await runPortosModelBenchmark({
    provider: { id: 'ollama', type: 'api', effort: 'low' },
    model: 'reasoning-example',
    effort: 'high',
  });

  expect(result.complete).toBe(true);
  expect(result.observation).toMatchObject({
    effort: 'default',
    configuration: expect.stringContaining('max_tokens=1024'),
    quality: { value: 100 },
    outputTokens: { value: 1290 },
  });
  expect(recordPortosModelBenchmark).toHaveBeenCalledWith(result.observation);
});

it('records default effort when Codex did not send a reasoning setting', async () => {
  callProviderAISimple.mockResolvedValue(answer('175', { effort: null }));

  const result = await runPortosModelBenchmark({ provider: codexProvider, model: 'example-model' });

  expect(result.observation.effort).toBe('default');
});

it('attributes and estimates cost using the model actually served', async () => {
  const answers = ['175', 'PORTOS-USAGE', '2,3', '105.75', '1,4'];
  callProviderAISimple.mockImplementation(async () => answer(answers.shift(), { model: 'gpt-6-sol' }));

  const result = await runPortosModelBenchmark({ provider: codexProvider, model: 'subscription-alias' });

  expect(result.observation).toMatchObject({
    model: 'gpt-6-sol',
    configuration: expect.stringContaining('requestedModel=subscription-alias'),
    apiEquivalentCost: { value: expect.any(Number) },
  });
  expect(result.observation.apiEquivalentCost.value).toBeGreaterThan(0);
});

it('does not score or price a run when the provider changes served models mid-run', async () => {
  callProviderAISimple
    .mockResolvedValueOnce(answer('175', { model: 'gpt-6-sol' }))
    .mockResolvedValueOnce(answer('PORTOS-USAGE', { model: 'gpt-6-luna' }));

  const result = await runPortosModelBenchmark({ provider: codexProvider, model: 'gpt-6-sol' });

  expect(result.complete).toBe(false);
  expect(result.failureReason).toBe('Provider changed the served model during the benchmark run');
  expect(result.observation).toMatchObject({
    model: 'Multiple models',
    quality: null,
    apiEquivalentCost: null,
    completedTasks: 2,
    notes: expect.stringContaining('Provider changed the served model during the benchmark run'),
  });
  expect(result.observation.tokensPerRun.value).toBe(44);
});

it('keeps a safe partial record and identifies the provider status when a later task fails', async () => {
  callProviderAISimple
    .mockResolvedValueOnce(answer('175'))
    .mockResolvedValueOnce(answer('PORTOS-USAGE'))
    .mockResolvedValueOnce({ error: 'Provider returned 429: private response body', status: 429 });

  const result = await runPortosModelBenchmark({ provider: { id: 'openai', name: 'OpenAI', type: 'api' }, model: 'example-model' });

  expect(result.complete).toBe(false);
  expect(result.failureReason).toBe('Provider returned HTTP 429');
  expect(result.observation).toMatchObject({
    quality: null,
    completedTasks: 2,
    totalTasks: 5,
    notes: expect.stringContaining('Provider returned HTTP 429'),
  });
  expect(result.observation.notes).not.toContain('private response body');
  expect(recordPortosModelBenchmark).toHaveBeenCalledWith(result.observation);
});

it('returns an actionable gateway error when the first task cannot be completed', async () => {
  callProviderAISimple.mockResolvedValue({ error: 'Provider returned 401: response body', status: 401 });

  await expect(runPortosModelBenchmark({ provider: { id: 'openai', type: 'api' }, model: 'example-model' }))
    .rejects.toMatchObject({ status: 502, message: expect.stringContaining('Provider returned HTTP 401') });
  expect(recordPortosModelBenchmark).not.toHaveBeenCalled();
});

it('reports budget exhaustion without including the provider response', async () => {
  callProviderAISimple.mockResolvedValue({ error: 'private reasoning', finishReason: 'length' });

  await expect(runPortosModelBenchmark({ provider: { id: 'ollama', type: 'api' }, model: 'reasoning-example' }))
    .rejects.toMatchObject({ status: 502, message: expect.stringMatching(/exhausted the 1024-token budget.*try a model/) });
  expect(recordPortosModelBenchmark).not.toHaveBeenCalled();
});
