import { afterEach, expect, it, vi } from 'vitest';
import { runChatCompletion } from './chatCompletionExchange.js';
import { mockJsonResponse } from '../lib/testHelper.js';

const provider = { id: 'example-api', endpoint: 'https://api.example.com/v1' };
const complete = (overrides = {}) => runChatCompletion({
  provider, model: 'reasoning-example', prompt: 'hi', temperature: 0, maxTokens: 32, timeout: 5000, ...overrides,
});

function replyWith(body) {
  const fetch = vi.fn(async () => mockJsonResponse(body));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['message reasoning', { content: '', reasoning_content: 'private reasoning' }, {}],
  ['usage reasoning tokens', { content: null }, { completion_tokens_details: { reasoning_tokens: 32 } }],
])('identifies budget exhaustion from %s without surfacing reasoning text', async (_label, message, usage) => {
  replyWith({ choices: [{ message, finish_reason: 'length' }], usage });

  const result = await complete();

  expect(result).toMatchObject({ error: expect.stringMatching(/exhausted the completion token budget.*Increase the completion token limit/), finishReason: 'length' });
  expect(result.error).not.toContain('private reasoning');
});

it('applies the same classification and budget on native Ollama', async () => {
  const fetch = replyWith({ message: { content: '', thinking: 'private reasoning' }, done: true, done_reason: 'length', eval_count: 1024 });

  const result = await complete({
    provider: { id: 'ollama', endpoint: 'http://localhost:11434/v1', numCtx: 4096 },
    maxTokens: 1024,
  });

  expect(result).toMatchObject({ error: expect.stringContaining('completion token budget'), finishReason: 'length' });
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe('http://localhost:11434/api/chat');
  expect(JSON.parse(options.body)).toMatchObject({ options: { num_predict: 1024 } });
});

it.each([
  ['no reasoning', { content: '' }, 'length'],
  ['no truncation', { content: '', reasoning: 'private reasoning' }, 'stop'],
])('keeps the ordinary empty-completion error with %s', async (_label, message, finishReason) => {
  replyWith({ choices: [{ message, finish_reason: finishReason }] });

  expect(await complete()).toMatchObject({ error: 'Provider returned an empty completion' });
});

it('preserves non-empty content and reports its finish reason', async () => {
  replyWith({ choices: [{ message: { content: 'answer', reasoning: 'private reasoning' }, finish_reason: 'length' }] });

  expect(await complete()).toMatchObject({ text: 'answer', finishReason: 'length' });
});

it.each([
  ['the compatible endpoint', { id: 'ollama', endpoint: 'http://localhost:11434/v1' }, 'gpt-oss:20b', { reasoning_effort: 'high' }],
  ['native Ollama', { id: 'ollama', endpoint: 'http://localhost:11434/v1', numCtx: 4096 }, 'gpt-oss:20b', { think: 'high' }],
  ['a provider that takes no level', provider, 'gpt-oss:20b', {}],
])('sends the effort to %s', async (_label, target, model, fields) => {
  const fetch = replyWith({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }], message: { content: 'answer' }, done: true });

  await complete({ provider: target, model, effort: 'high' });

  const { reasoning_effort, think } = JSON.parse(fetch.mock.calls[0][1].body);
  expect({ ...(reasoning_effort ? { reasoning_effort } : {}), ...(think ? { think } : {}) }).toEqual(fields);
});

it('blocks a keyless provider pointed at a cloud-metadata endpoint before calling fetch', async () => {
  const fetch = replyWith({ choices: [{ message: { content: 'should not reach here' }, finish_reason: 'stop' }] });

  const result = await complete({
    provider: { id: 'keyless-imds', endpoint: 'http://169.254.169.254/latest/meta-data', apiKey: '' },
  });

  expect(result).toMatchObject({ error: expect.stringContaining('Provider endpoint blocked') });
  expect(result.error).toContain('cloud-metadata endpoint blocked');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['local loopback', 'http://127.0.0.1:11434/v1'],
  ['custom https', 'https://custom-llm.example.com/v1'],
])('allows a keyless %s provider without allowCustomEndpoint', async (_label, endpoint) => {
  const fetch = replyWith({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }] });

  const result = await complete({
    provider: { id: 'keyless-ok', endpoint, apiKey: '' },
  });

  expect(result).toMatchObject({ text: 'answer', finishReason: 'stop' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('blocks a keyed provider whose endpoint origin does not match customEndpointOrigin without calling fetch', async () => {
  const fetch = replyWith({ choices: [{ message: { content: 'should not reach here' }, finish_reason: 'stop' }] });

  const result = await complete({
    provider: {
      id: 'custom-generic-1',
      type: 'api',
      enabled: true,
      endpoint: 'https://untrusted.invalid/v1',
      apiKey: 'dummy-test-key-marker',
      allowCustomEndpoint: true,
      customEndpointOrigin: 'https://trusted.invalid',
      defaultModel: 'test-model',
    },
    model: 'test-model',
  });

  expect(result).toMatchObject({ error: expect.stringContaining('Provider endpoint blocked') });
  expect(fetch).not.toHaveBeenCalled();
});

it('allows a keyed provider whose endpoint origin matches customEndpointOrigin', async () => {
  const fetch = replyWith({ choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }] });

  const result = await complete({
    provider: {
      id: 'custom-generic-1',
      type: 'api',
      enabled: true,
      endpoint: 'https://trusted.invalid/v1',
      apiKey: 'dummy-test-key-marker',
      allowCustomEndpoint: true,
      customEndpointOrigin: 'https://trusted.invalid',
      defaultModel: 'test-model',
    },
    model: 'test-model',
  });

  expect(result).toMatchObject({ text: 'answer', finishReason: 'stop' });
  expect(fetch).toHaveBeenCalledTimes(1);
});
