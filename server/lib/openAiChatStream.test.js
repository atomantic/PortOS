/**
 * The OpenAI-compatible chat-stream helpers, extracted from
 * `services/localLlmPlayground.js` so a bare loopback daemon (llama.cpp, MTPLX,
 * vLLM) can be measured without a provider record.
 *
 * `streamOpenAiChat` itself is exercised end-to-end through its two callers'
 * suites; what is worth pinning here are the pure decisions inside the read
 * loop — a malformed frame must SKIP rather than abort the stream, and a
 * reasoning-only model must still surface its output.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  __resetUsageSupport,
  buildMessages,
  iterateOpenAiChat,
  normalizeUsage,
  noteUsageOptionRejection,
  usageOptionSupported,
  normalizeRuntimeTiming,
  parseOllamaStreamFrame,
  isTerminalStreamFrame,
  parseStreamFrame,
  resolvePartialOutput,
  streamOpenAiChat,
  streamOllamaChat,
  toOllamaMessages,
} from './openAiChatStream.js';

describe('buildMessages', () => {
  it('omits the system message when blank', () => {
    expect(buildMessages({ systemPrompt: '  ', prompt: 'hi' })).toEqual([
      { role: 'user', content: 'hi' },
    ]);
  });

  it('includes a system message when present', () => {
    expect(buildMessages({ systemPrompt: 'Be terse', prompt: 'hi' })).toEqual([
      { role: 'system', content: 'Be terse' },
      { role: 'user', content: 'hi' },
    ]);
  });
});

describe('toOllamaMessages', () => {
  it('converts OpenAI image parts to Ollama text plus bare base64 images', () => {
    expect(toOllamaMessages([{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc123' } },
        { type: 'text', text: 'Describe this.' },
      ],
    }])).toEqual([{
      role: 'user',
      content: 'Describe this.',
      images: ['abc123'],
    }]);
  });
});

describe('parseStreamFrame — deltas', () => {
  it('parses an OpenAI-style content delta', () => {
    const line = 'data: {"choices":[{"delta":{"content":"Hi"}}]}';
    expect(parseStreamFrame(line)).toEqual({ content: 'Hi', reasoning: '', usage: null, finishReason: null, toolCalls: null });
  });

  it('parses a reasoning delta', () => {
    const line = 'data: {"choices":[{"delta":{"reasoning":"thinking"}}]}';
    expect(parseStreamFrame(line)).toEqual({ content: '', reasoning: 'thinking', usage: null, finishReason: null, toolCalls: null });
  });

  it('normalizes llama.cpp reasoning_content deltas', () => {
    const line = 'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}';
    expect(parseStreamFrame(line)).toEqual({ content: '', reasoning: 'thinking', usage: null, finishReason: null, toolCalls: null });
  });

  it('skips non-data lines and the [DONE]/✅ sentinels', () => {
    expect(parseStreamFrame(': keep-alive')).toBeNull();
    expect(parseStreamFrame('data: [DONE]')).toBeNull();
    expect(parseStreamFrame('data: ✅')).toBeNull();
    expect(parseStreamFrame('')).toBeNull();
  });

  it('skips a malformed frame instead of throwing (one bad frame must not abort the stream)', () => {
    expect(parseStreamFrame('data: {not json')).toBeNull();
  });

  it('tolerates a frame with no delta', () => {
    expect(parseStreamFrame('data: {"choices":[{}]}')).toEqual({ content: '', reasoning: '', usage: null, finishReason: null, toolCalls: null });
  });

  it('preserves llama.cpp timing blocks from the terminal frame', () => {
    expect(parseStreamFrame('data: {"choices":[],"timings":{"prompt_n":20,"predicted_n":10,"prompt_ms":100,"predicted_ms":250}}'))
      .toMatchObject({
        content: '', reasoning: '', usage: null,
        timings: { prompt_n: 20, predicted_n: 10, prompt_ms: 100, predicted_ms: 250 },
      });
  });
});

describe('resolvePartialOutput', () => {
  it('prefers visible content over reasoning', () => {
    expect(resolvePartialOutput({ output: 'hello', reasoning: 'thinking' })).toBe('hello');
  });

  it('falls back to reasoning when no content streamed', () => {
    expect(resolvePartialOutput({ output: '   ', reasoning: 'partial thought' })).toBe('partial thought');
  });

  it('returns empty string when neither content nor reasoning streamed', () => {
    expect(resolvePartialOutput({ output: '', reasoning: '' })).toBe('');
    expect(resolvePartialOutput({})).toBe('');
  });
});

describe('streamOpenAiChat — pre-header retries', () => {
  it('retries an allowlisted gateway response before reading the stream', async () => {
    const cancel = vi.fn(async () => {});
    const chunk = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n');
    let read = false;
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503, body: { cancel } })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: vi.fn(async () => read
              ? { done: true }
              : (read = true, { done: false, value: chunk })),
            cancel: vi.fn(async () => {}),
          }),
        },
      });

    await expect(streamOpenAiChat({
      endpoint: 'http://127.0.0.1:11434/v1', model: 'example-model', messages: [],
    })).resolves.toBe('ok');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
    delete global.fetch;
  });

  it('never replays a response after streamed output has begun', async () => {
    const chunk = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n');
    let reads = 0;
    const reader = {
      read: vi.fn(async () => {
        reads += 1;
        if (reads === 1) return { done: false, value: chunk };
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      }),
      cancel: vi.fn(async () => {}),
    };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true, status: 200, body: { getReader: () => reader },
    });

    const error = await streamOpenAiChat({
      endpoint: 'http://127.0.0.1:11434/v1', model: 'example-model', messages: [],
    }).catch((err) => err);
    expect(error).toMatchObject({ message: 'socket reset', partialOutput: 'partial' });
    expect(global.fetch).toHaveBeenCalledOnce();
    expect(reader.cancel).toHaveBeenCalledOnce();
    delete global.fetch;
  });

  it('preserves the callback adapter AbortError and partial-output contract', async () => {
    const controller = new AbortController();
    const chunk = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n');
    const cancel = vi.fn(async () => {});
    let reads = 0;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: vi.fn(async () => {
            reads += 1;
            if (reads === 1) return { done: false, value: chunk };
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          }),
          cancel,
        }),
      },
    });

    const error = await streamOpenAiChat({
      endpoint: 'https://example.test/v1',
      model: 'example-model',
      messages: [],
      signal: controller.signal,
      onChunk: () => controller.abort(),
    }).catch((err) => err);

    expect(error).toMatchObject({ name: 'AbortError', partialOutput: 'partial' });
    expect(cancel).toHaveBeenCalledOnce();
    delete global.fetch;
  });
});

describe('iterateOpenAiChat', () => {
  it('streams normalized chunks while skipping malformed frames and preserving usage', async () => {
    const stats = vi.fn();
    const payload = [
      'data: {not json',
      'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}',
      'data: {"choices":[{"delta":{"content":"answer"}}]}',
      'data: {"choices":[],"usage":{"completion_tokens":1,"prompt_tokens":2}}',
      'data: [DONE]',
      '',
    ].join('\r\n');
    global.fetch = vi.fn().mockResolvedValue(new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const chunks = [];
    for await (const chunk of iterateOpenAiChat({
      endpoint: 'https://example.test/v1',
      model: 'example-model',
      messages: [],
      onStats: stats,
    })) chunks.push(chunk);

    expect(chunks).toEqual([
      { text: 'think', kind: 'reasoning' },
      { text: 'answer', kind: 'content' },
    ]);
    expect(stats).toHaveBeenCalledWith({
      completionTokens: 1,
      promptTokens: 2,
      estimated: false,
    });
    delete global.fetch;
  });

  it('aborts and cleans up a stalled reader at the whole-stream timeout', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(async () => {});
    global.fetch = vi.fn(async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: () => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
          cancel,
        }),
      },
    }));

    const consume = async () => {
      for await (const _chunk of iterateOpenAiChat({
        endpoint: 'https://example.test/v1',
        model: 'example-model',
        messages: [],
        timeoutMs: 25,
      })) { /* drain */ }
    };
    const pending = consume();
    const rejected = expect(pending).rejects.toMatchObject({ message: 'aborted', partialOutput: '' });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(25);

    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    delete global.fetch;
    vi.useRealTimers();
  });

  it('stops at the terminal marker even when the provider keeps the socket open', async () => {
    const cancel = vi.fn(async () => {});
    const read = vi.fn()
      .mockResolvedValueOnce({
        done: false,
        value: new TextEncoder().encode([
          'data: {"choices":[{"delta":{"content":"done"}}]}',
          'data: [DONE]',
          '',
        ].join('\n')),
      })
      .mockRejectedValue(new Error('reader should not continue after [DONE]'));
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { getReader: () => ({ read, cancel }) },
    });

    const chunks = [];
    for await (const chunk of iterateOpenAiChat({
      endpoint: 'https://example.test/v1',
      model: 'example-model',
      messages: [],
    })) chunks.push(chunk);

    expect(chunks).toEqual([{ text: 'done', kind: 'content' }]);
    expect(read).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    delete global.fetch;
  });
});

describe('noteUsageOptionRejection', () => {
  afterEach(() => __resetUsageSupport());

  it.each([
    'unknown field stream_options',
    '{"error":"Unrecognized request argument supplied: stream_options"}',
    '{"error":{"message":"stream_options is not a valid parameter"}}',
    '{"detail":[{"type":"extra_forbidden","loc":["body","stream_options"],"msg":"Extra inputs are not permitted"}]}',
  ])('treats %s as a rejection of the option and remembers it', (body) => {
    expect(noteUsageOptionRejection('http://example.com/v1/chat/completions', 400, body)).toBe(true);
    expect(usageOptionSupported('http://example.com/v1/chat/completions')).toBe(false);
  });

  it.each([
    '{"error":"unknown model","request":{"stream_options":{"include_usage":true}}}',
    '{"request":{"stream_options":{"include_usage":true}},"error":"invalid model"}',
  ])('does not mistake an unrelated error that echoes the request (%s)', (body) => {
    expect(noteUsageOptionRejection('http://example.com/v1/chat/completions', 400, body)).toBe(false);
    expect(usageOptionSupported('http://example.com/v1/chat/completions')).toBe(true);
  });

  it('ignores statuses other than 400/422', () => {
    expect(noteUsageOptionRejection('http://example.com/v1/chat/completions', 500, 'unknown field stream_options')).toBe(false);
  });
});

describe('parseStreamFrame', () => {
  it('carries the usage block off the terminal frame (which has no choices)', () => {
    const line = 'data: {"choices":[],"usage":{"completion_tokens":42,"prompt_tokens":900}}';
    expect(parseStreamFrame(line)).toEqual({
      content: '', reasoning: '', usage: { completion_tokens: 42, prompt_tokens: 900 }, finishReason: null, toolCalls: null,
    });
  });

  it('carries the finish reason and raw tool-call fragments', () => {
    const toolCalls = [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"q":' } }];
    expect(parseStreamFrame(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls } }] })}`))
      .toMatchObject({ content: '', toolCalls, finishReason: null });
    expect(parseStreamFrame('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}'))
      .toMatchObject({ finishReason: 'tool_calls', toolCalls: null });
  });

  it('accepts a data line without the optional space and recognizes both end sentinels', () => {
    expect(parseStreamFrame('data:{"choices":[{"delta":{"content":"tight"}}]}')).toMatchObject({ content: 'tight' });
    expect(isTerminalStreamFrame('data: [DONE]\r')).toBe(true);
    expect(isTerminalStreamFrame('data:[DONE]')).toBe(true);
    expect(isTerminalStreamFrame('data: ✅')).toBe(true);
    expect(isTerminalStreamFrame('data: {"choices":[]}')).toBe(false);
  });

  it('reports a malformed frame to an onMalformed listener and still skips it', () => {
    const onMalformed = vi.fn();
    expect(parseStreamFrame('data: {not json\r', { onMalformed })).toBeNull();
    expect(onMalformed).toHaveBeenCalledWith('{not json');
  });

  it('reports usage null on an ordinary delta frame', () => {
    const line = 'data: {"choices":[{"delta":{"content":"Hi"}}]}';
    expect(parseStreamFrame(line)).toEqual({ content: 'Hi', reasoning: '', usage: null, finishReason: null, toolCalls: null });
  });
});

describe('normalizeUsage', () => {
  it('reads the OpenAI snake_case keys', () => {
    expect(normalizeUsage({ completion_tokens: 12, prompt_tokens: 500 }))
      .toEqual({ completionTokens: 12, promptTokens: 500 });
  });

  it('accepts camelCase and Ollama eval counts', () => {
    expect(normalizeUsage({ completionTokens: 7, promptTokens: 8 }))
      .toEqual({ completionTokens: 7, promptTokens: 8 });
    expect(normalizeUsage({ eval_count: 30, prompt_eval_count: 1200 }))
      .toEqual({ completionTokens: 30, promptTokens: 1200 });
  });

  // The sentinel contract: an absent count must stay distinguishable from a
  // reported zero, or a daemon that reports nothing looks like one that
  // generated nothing.
  it('reports null for an absent count and keeps a reported zero', () => {
    expect(normalizeUsage(null)).toEqual({ completionTokens: null, promptTokens: null });
    expect(normalizeUsage({ completion_tokens: 0 }).completionTokens).toBe(0);
  });

  it('ignores non-numeric and negative values rather than recording them', () => {
    expect(normalizeUsage({ completion_tokens: 'lots', prompt_tokens: -3 }))
      .toEqual({ completionTokens: null, promptTokens: null });
  });
});

describe('normalizeRuntimeTiming', () => {
  it('converts llama.cpp millisecond timings', () => {
    expect(normalizeRuntimeTiming({ prompt_n: 20, predicted_n: 10, prompt_ms: 100, predicted_ms: 250 }))
      .toEqual({ promptTokens: 20, completionTokens: 10, promptMs: 100, completionMs: 250 });
  });

  it('converts MTPLX seconds without falling back to TTFT subtraction', () => {
    expect(normalizeRuntimeTiming(null, { prompt_tokens: 20, generated_tokens: 10, prompt_eval_time_s: 0.1, decode_elapsed_s: 0.25 }))
      .toEqual({ promptTokens: 20, completionTokens: 10, promptMs: 100, completionMs: 250 });
  });
});

describe('parseOllamaStreamFrame', () => {
  it('reads native content and thinking deltas', () => {
    expect(parseOllamaStreamFrame(JSON.stringify({ message: { content: 'answer', thinking: 'hmm' } })))
      .toEqual({ content: 'answer', reasoning: 'hmm', usage: { message: { content: 'answer', thinking: 'hmm' } }, done: false, error: null });
  });

  it('skips malformed native lines and preserves terminal usage', () => {
    expect(parseOllamaStreamFrame('{nope')).toBeNull();
    expect(parseOllamaStreamFrame(JSON.stringify({
      done: true,
      eval_count: 42,
      prompt_eval_count: 900,
      eval_duration: 250000000,
      prompt_eval_duration: 50000000,
    }))).toMatchObject({ content: '', reasoning: '', done: true, usage: { eval_count: 42 } });
  });
});

describe('streamOllamaChat', () => {
  it('uses native options and reports exact counts plus durations', async () => {
    const lines = [
      JSON.stringify({ message: { content: 'Done.' }, done: false }),
      JSON.stringify({ done: true, eval_count: 42, prompt_eval_count: 900, eval_duration: 250000000, prompt_eval_duration: 50000000 }),
    ];
    let index = 0;
    const reader = {
      read: vi.fn(async () => index < lines.length
        ? { done: false, value: new TextEncoder().encode(`${lines[index++]}\n`) }
        : { done: true, value: undefined }),
      cancel: vi.fn(async () => {}),
    };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } });
    const stats = [];
    const result = await streamOllamaChat({
      endpoint: 'http://localhost:11434/v1',
      model: 'qwen3.8:27b-mlx',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0,
      maxTokens: 96,
      extraBody: { num_ctx: 4096 },
      onStats: (value) => stats.push(value),
    });

    expect(result).toBe('Done.');
    expect(global.fetch).toHaveBeenCalledWith('http://localhost:11434/api/chat', expect.objectContaining({
      body: expect.stringContaining('"num_ctx":4096'),
    }));
    expect(stats).toEqual([{
      completionTokens: 42,
      promptTokens: 900,
      completionMs: 250,
      promptMs: 50,
      estimated: false,
    }]);
    delete global.fetch;
  });
  it('rejects on an NDJSON error frame before any content, with no partial output', async () => {
    const lines = [JSON.stringify({ error: 'model requires more system memory (12 GiB)' })];
    let index = 0;
    const reader = {
      read: vi.fn(async () => index < lines.length
        ? { done: false, value: new TextEncoder().encode(`${lines[index++]}\n`) }
        : { done: true, value: undefined }),
      cancel: vi.fn(async () => {}),
    };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } });
    const error = await streamOllamaChat({
      endpoint: 'http://localhost:11434/v1', model: 'm', messages: [],
    }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Ollama stream error: model requires more system memory (12 GiB)');
    expect(error.partialOutput).toBe('');
    delete global.fetch;
  });

  it('rejects an error frame after partial content and keeps that content as partialOutput', async () => {
    const lines = [
      JSON.stringify({ message: { content: 'Partial ' }, done: false }),
      JSON.stringify({ error: 'runner crashed' }),
    ];
    let index = 0;
    const reader = {
      read: vi.fn(async () => index < lines.length
        ? { done: false, value: new TextEncoder().encode(`${lines[index++]}\n`) }
        : { done: true, value: undefined }),
      cancel: vi.fn(async () => {}),
    };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } });
    const error = await streamOllamaChat({
      endpoint: 'http://localhost:11434/v1', model: 'm', messages: [],
    }).catch((err) => err);
    expect(error.message).toBe('Ollama stream error: runner crashed');
    expect(error.partialOutput).toBe('Partial ');
    delete global.fetch;
  });

  it('forwards a string think level to the native request', async () => {
    const reader = {
      read: vi.fn(async () => ({ done: true, value: undefined })),
      cancel: vi.fn(async () => {}),
    };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } });
    await streamOllamaChat({
      endpoint: 'http://localhost:11434/v1', model: 'm', messages: [], extraBody: { think: 'low' },
    });
    expect(global.fetch).toHaveBeenCalledWith('http://localhost:11434/api/chat', expect.objectContaining({
      body: expect.stringContaining('"think":"low"'),
    }));
    delete global.fetch;
  });

  it('decodes a multibyte character split across chunks in an unterminated final line', async () => {
    const bytes = new TextEncoder().encode(`${JSON.stringify({ message: { content: 'é' }, done: false })}`);
    // Split inside the two-byte "é" and send no trailing newline.
    const cut = bytes.indexOf(0xc3) + 1;
    const parts = [bytes.slice(0, cut), bytes.slice(cut)];
    const reader = {
      read: vi.fn(async () => (parts.length ? { done: false, value: parts.shift() } : { done: true })),
      cancel: vi.fn(async () => {}),
    };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, body: { getReader: () => reader } });
    await expect(streamOllamaChat({
      endpoint: 'http://localhost:11434/v1', model: 'm', messages: [],
    })).resolves.toBe('é');
    expect(reader.cancel).toHaveBeenCalledOnce();
    delete global.fetch;
  });

  it('reports the underlying transport cause instead of an opaque fetch failure', async () => {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    global.fetch = vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause }));
    const error = await streamOllamaChat({
      endpoint: 'https://example.test/v1', model: 'm', messages: [],
    }).catch((err) => err);
    expect(error.message).toContain('ECONNRESET');
    delete global.fetch;
  });
});

describe('iterateOpenAiChat — EOF flush and credential rotation', () => {
  afterEach(() => {
    __resetUsageSupport();
    delete global.fetch;
  });

  it('decodes a multibyte character split across chunks in an unterminated final line', async () => {
    const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"é"}}]}');
    const cut = bytes.indexOf(0xc3) + 1;
    const parts = [bytes.slice(0, cut), bytes.slice(cut)];
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { getReader: () => ({
        read: async () => (parts.length ? { done: false, value: parts.shift() } : { done: true }),
        cancel: async () => {},
      }) },
    });
    const chunks = [];
    for await (const chunk of iterateOpenAiChat({ endpoint: 'https://example.test/v1', model: 'm', messages: [] })) chunks.push(chunk);
    expect(chunks).toEqual([{ text: 'é', kind: 'content' }]);
  });

  it('falls back from stream_options when a rotated key hits an endpoint that rejects it', async () => {
    const okBody = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n');
    const bodies = [];
    const responses = [
      new Response('rate limited', { status: 429 }),
      new Response('{"error":"unknown field stream_options"}', { status: 400 }),
    ];
    global.fetch = vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      if (responses.length) return responses.shift();
      return new Response(okBody, { status: 200 });
    });
    const credentialSession = {
      apiKey: 'key-1',
      onSuccess: vi.fn(),
      onFailure: vi.fn(async ({ status }) => {
        if (status !== 429) return false;
        credentialSession.apiKey = 'key-2';
        return true;
      }),
    };
    const chunks = [];
    for await (const chunk of iterateOpenAiChat({
      endpoint: 'https://example.test/v1', model: 'm', messages: [], onStats: () => {}, credentialSession,
    })) chunks.push(chunk);

    expect(chunks).toEqual([{ text: 'ok', kind: 'content' }]);
    expect(bodies).toHaveLength(3);
    expect(bodies[1].stream_options).toBeDefined();
    expect(bodies[2].stream_options).toBeUndefined();
    // The usage rejection is not the credential's fault.
    expect(credentialSession.onFailure).toHaveBeenCalledOnce();
    expect(credentialSession.onSuccess).toHaveBeenCalledOnce();
  });
});
