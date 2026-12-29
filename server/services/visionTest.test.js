import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testVision, runVisionTestSuite, checkVisionHealth, describeImageDataUrlDetailed } from './visionTest.js';

// Mock the providers module
vi.mock('./provider/providers.js', () => ({
  getProviderById: vi.fn()
}));

// Mock the hub so the CLI-dispatch branch is asserted without spawning a
// real child process.
vi.mock('./promptRunner.js', () => ({
  runPromptThroughProvider: vi.fn(),
  assertVisionRunUsedImages: vi.fn((_result, provider) => provider),
}));

// Mock the shared managed-runtime wake (issue #8104) so this suite's fixtures
// never depend on the real MTPLX/Slotstream/Ollama manager modules (and the
// heavier deps they in turn statically import, e.g. `sleep` from fileUtils.js).
vi.mock('./provider/providerExecutionReadiness.js', () => ({
  ensureManagedRuntimeReady: vi.fn(() => Promise.resolve({ success: true })),
}));

// Mock fs/promises for image loading and directory listing
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  readdir: vi.fn(),
  writeFile: vi.fn(() => Promise.resolve()),
  mkdtemp: vi.fn(() => Promise.resolve('/mock/tmp/portos-vision-x')),
  rm: vi.fn(() => Promise.resolve()),
}));

// Mock the fileUtils path-safety layer. `resolveScreenshot` is the basename
// allowlist that hardens `imagePath` (issue #1820) — stubbing it lets each test
// drive the resolved-or-rejected outcome without touching the real filesystem.
// Its own traversal/absolute-escape guarantees are covered in fileUtils.test.js.
vi.mock('../lib/fileUtils.js', () => ({
  PATHS: { screenshots: '/mock/screenshots' },
  resolveScreenshot: vi.fn(),
}));

// Import mocked modules
import { getProviderById } from './provider/providers.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { readFile, readdir } from 'node:fs/promises';
import { resolveScreenshot } from '../lib/fileUtils.js';
import { ensureManagedRuntimeReady } from './provider/providerExecutionReadiness.js';

describe('Vision Test Service', () => {
  const mockProvider = {
    id: 'lmstudio',
    name: 'LM Studio',
    type: 'api',
    endpoint: 'http://localhost:1234/v1',
    apiKey: 'lm-studio',
    models: ['test-vision-model'],
    defaultModel: 'test-vision-model',
    timeout: 60000,
    enabled: true
  };

  const mockImageBuffer = Buffer.from('fake-image-data');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('testVision', () => {
    it('should return error when provider not found', async () => {
      getProviderById.mockResolvedValue(null);

      const result = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test'],
        providerId: 'nonexistent'
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('should return error when provider is not API type', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        type: 'cli'
      });

      const result = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test'],
        providerId: 'lmstudio'
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('not an API provider');
    });

    it('should return error when no model specified and no default', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        defaultModel: null
      });

      const result = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test']
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('No model specified');
    });

    it('blocks a keyed provider pointed at a non-allowlisted endpoint and never calls fetch', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        endpoint: 'https://not-an-allowlisted-host.example',
      });
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      await expect(testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test'],
      })).rejects.toThrow('Blocked outbound API-key request');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('should successfully test vision when API returns expected content', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      const mockResponse = {
        choices: [{
          message: {
            content: 'This is a screenshot of an application showing a button and text.'
          }
        }],
        usage: { prompt_tokens: 100, completion_tokens: 50 }
      };

      globalThis.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      });

      const result = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['button', 'text']
      });

      expect(result.success).toBe(true);
      expect(result.model).toBe('test-vision-model');
      expect(result.foundTerms).toContain('button');
      expect(result.foundTerms).toContain('text');
      expect(result.missingTerms).toHaveLength(0);
    });

    it('should return success false when expected content not found', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      const mockResponse = {
        choices: [{
          message: {
            content: 'This is a blank image.'
          }
        }]
      };

      globalThis.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      });

      const result = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['button', 'navigation']
      });

      expect(result.success).toBe(false);
      expect(result.missingTerms).toContain('button');
      expect(result.missingTerms).toContain('navigation');
    });

    it('should handle API errors gracefully', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      globalThis.fetch.mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.resolve('Internal Server Error')
      });

      await expect(testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test']
      })).rejects.toThrow('Vision API error 500');
    });

    it('maps upstream HTTP errors to a typed 502 with bounded error text', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      globalThis.fetch.mockResolvedValue({
        ok: false,
        status: 503,
        text: () => Promise.resolve('x'.repeat(2000))
      });

      const err = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test']
      }).catch(e => e);

      expect(err.status).toBe(502);
      expect(err.code).toBe('VISION_API_ERROR');
      expect(err.context).toEqual({ upstreamStatus: 503 });
      expect(err.message.length).toBeLessThan(600);
    });

    it('maps network refusals to a typed 502 but keeps timeouts as TimeoutError', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      globalThis.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
      const refused = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test']
      }).catch(e => e);
      expect(refused.status).toBe(502);
      expect(refused.code).toBe('VISION_API_UNREACHABLE');

      // A stalled upstream: the deadline is the real fetchWithTimeout one.
      getProviderById.mockResolvedValue({ ...mockProvider, timeout: 10 });
      globalThis.fetch.mockImplementationOnce((url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      const timedOut = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test']
      }).catch(e => e);
      expect(timedOut.name).toBe('TimeoutError');
      expect(timedOut.status).toBeUndefined();
    });

    it('reports a failed managed-runtime wake as a typed 503', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);
      ensureManagedRuntimeReady.mockResolvedValueOnce({ success: false, error: 'runtime did not start' });

      const err = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe this image',
        expectedContent: ['test']
      }).catch(e => e);

      expect(err.status).toBe(503);
      expect(err.code).toBe('MANAGED_RUNTIME_UNAVAILABLE');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('should use custom model when specified', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      const mockResponse = {
        choices: [{
          message: { content: 'Test response' }
        }]
      };

      globalThis.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      });

      const result = await testVision({
        imagePath: '/test/image.png',
        prompt: 'Describe',
        expectedContent: [],
        model: 'custom-model'
      });

      expect(result.model).toBe('custom-model');

      // Verify the API was called with custom model
      const fetchCall = globalThis.fetch.mock.calls[0];
      const body = JSON.parse(fetchCall[1].body);
      expect(body.model).toBe('custom-model');
    });

    it('should handle image not found error', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue(null);

      await expect(testVision({
        imagePath: '/nonexistent/image.png',
        prompt: 'Describe',
        expectedContent: []
      })).rejects.toMatchObject({ message: expect.stringContaining('Failed to load image'), status: 404, code: 'SCREENSHOT_NOT_FOUND' });
    });

    it('SECURITY: refuses a traversal/absolute imagePath without reading the file or calling the provider (#1820)', async () => {
      getProviderById.mockResolvedValue(mockProvider);
      // resolveScreenshot rejects anything that escapes the screenshots root.
      resolveScreenshot.mockReturnValue(null);

      await expect(testVision({
        imagePath: '../../../../etc/passwd',
        prompt: 'Describe',
        expectedContent: []
      })).rejects.toThrow('Failed to load image');

      // The unsanitized path must never reach readFile or the external API —
      // otherwise arbitrary file contents would be base64-encoded and forwarded.
      expect(resolveScreenshot).toHaveBeenCalledWith('../../../../etc/passwd');
      expect(readFile).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  describe('runVisionTestSuite', () => {
    it('should return error when no screenshots available', async () => {
      readdir.mockResolvedValue([]);

      const result = await runVisionTestSuite('lmstudio');

      expect(result.success).toBe(false);
      expect(result.error).toContain('No screenshots available');
    });

    it('should run multiple tests on available screenshots', async () => {
      readdir.mockResolvedValue(['test1.png', 'test2.jpg']);
      getProviderById.mockResolvedValue(mockProvider);
      resolveScreenshot.mockReturnValue('/mock/screenshots/image.png');
      readFile.mockResolvedValue(mockImageBuffer);

      const mockResponse = {
        choices: [{
          message: { content: 'This is a detailed description of what I see in the image.' }
        }]
      };

      globalThis.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      });

      const result = await runVisionTestSuite('lmstudio');

      expect(result.totalTests).toBe(2);
      expect(result.results).toHaveLength(2);
      expect(result.results[0].testName).toBe('basic-description');
      expect(result.results[1].testName).toBe('ui-identification');
    });
  });

  describe('describeImageDataUrlDetailed', () => {
    const DATA_URL = 'data:image/png;base64,Zm9v';
    const callWith = async (message, extra = {}) => {
      getProviderById.mockResolvedValue(mockProvider);
      globalThis.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ choices: [{ message, ...extra }], usage: extra.usage }),
      });
      return describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'caption this' });
    };

    it.each([
      { dataUrl: 'invalid', provider: mockProvider, status: 400, code: 'VALIDATION_ERROR' },
      { dataUrl: DATA_URL, provider: null, status: 404, code: 'PROVIDER_NOT_FOUND' },
      { dataUrl: DATA_URL, provider: { ...mockProvider, type: 'tui' }, status: 400, code: 'NOT_VISION_CAPABLE' },
      { dataUrl: DATA_URL, provider: { ...mockProvider, defaultModel: undefined }, status: 400, code: 'MODEL_REQUIRED' },
    ])('rejects invalid caption requests with $code', async ({ dataUrl, provider, status, code }) => {
      getProviderById.mockResolvedValue(provider);
      await expect(describeImageDataUrlDetailed({ dataUrl })).rejects.toMatchObject({ status, code });
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(runPromptThroughProvider).not.toHaveBeenCalled();
    });

    it('surfaces finish_reason and usage alongside the text', async () => {
      const out = await callWith(
        { content: 'a calm portrait, soft light' },
        { finish_reason: 'stop', usage: { completion_tokens: 12 } },
      );
      expect(out.text).toBe('a calm portrait, soft light');
      expect(out.finishReason).toBe('stop');
      expect(out.usage).toEqual({ completion_tokens: 12 });
      expect(out.reasoning).toBe('');
    });

    it('maps a length cutoff to finishReason for the empty-caption diagnosis', async () => {
      const out = await callWith({ content: '' }, { finish_reason: 'length', usage: { completion_tokens: 600 } });
      expect(out.text).toBe('');
      expect(out.finishReason).toBe('length');
      expect(out.usage.completion_tokens).toBe(600);
    });

    it('extracts reasoning from each backend field shape (Ollama / LM Studio / native)', async () => {
      expect((await callWith({ content: '', reasoning: 'ollama thoughts' })).reasoning).toBe('ollama thoughts');
      expect((await callWith({ content: '', reasoning_content: 'lmstudio thoughts' })).reasoning).toBe('lmstudio thoughts');
      expect((await callWith({ content: '', thinking: 'native thoughts' })).reasoning).toBe('native thoughts');
    });

    it('pulls reasoning out of an inline <think> block and strips it from the caption text', async () => {
      const out = await callWith({ content: '<think>she is facing left</think>bust shot, looking left' });
      expect(out.reasoning).toBe('she is facing left');
      // the leaked reasoning must NOT pollute the persisted caption
      expect(out.text).toBe('bust shot, looking left');
    });

    it('returns empty text (not a stray tag) when the reply is only a think block', async () => {
      const out = await callWith({ content: '<think>I should refuse</think>' }, { finish_reason: 'stop' });
      expect(out.text).toBe('');
      expect(out.reasoning).toBe('I should refuse');
    });

    it('delegates a CLI provider to the CLI vision path (not the API call)', async () => {
      getProviderById.mockResolvedValue({ id: 'codex', type: 'cli', command: 'codex', defaultModel: 'gpt-5' });
      runPromptThroughProvider.mockResolvedValue({ text: 'a portrait' });
      const out = await describeImageDataUrlDetailed({
        dataUrl: DATA_URL, prompt: 'caption', providerId: 'codex', hasHostControl: async () => true,
      });
      expect(out.text).toBe('a portrait');
      // Through the hub: tool-free image read, a recorded source, no provider fallback.
      expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
        provider: expect.objectContaining({ id: 'codex' }), prompt: 'caption', toolFree: true, allowFallback: false,
        source: 'vision-describe', screenshots: [expect.stringContaining('vision-input.png')],
      }));
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it.each([undefined, true, async () => 1])('refuses CLI vision without verified host control (%s)', async (hasHostControl) => {
      getProviderById.mockResolvedValue({ id: 'codex', type: 'cli', command: 'codex' });
      await expect(describeImageDataUrlDetailed({
        dataUrl: DATA_URL, prompt: 'caption', providerId: 'codex', hasHostControl,
      })).rejects.toMatchObject({ status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
      expect(runPromptThroughProvider).not.toHaveBeenCalled();
    });

    it('routes an agy CLI through the tool-free hub with verified host control', async () => {
      const agy = { id: 'antigravity-cli', type: 'cli', command: 'agy', args: ['--print', '--dangerously-skip-permissions'] };
      getProviderById.mockResolvedValue(agy);
      runPromptThroughProvider.mockResolvedValue({ text: 'A blue square' });
      const res = await describeImageDataUrlDetailed({
        dataUrl: DATA_URL, prompt: 'caption', providerId: 'antigravity-cli', hasHostControl: async () => true,
      });
      expect(res.text).toBe('A blue square');
      expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({
        provider: agy, toolFree: true, allowFallback: false,
        source: 'vision-describe', screenshots: [expect.stringContaining('vision-input.png')],
      }));
    });

    it('refuses a CLI with no tool-free image-read mode without running it', async () => {
      getProviderById.mockResolvedValue({ id: 'opencode', type: 'cli', command: 'opencode', args: ['run'] });
      await expect(describeImageDataUrlDetailed({
        dataUrl: DATA_URL, prompt: 'caption', providerId: 'opencode', hasHostControl: async () => true,
      })).rejects.toMatchObject({ status: 400, code: 'NOT_VISION_CAPABLE' });
      expect(runPromptThroughProvider).not.toHaveBeenCalled();
    });

    it('still rejects a non-api / non-cli provider (e.g. tui)', async () => {
      getProviderById.mockResolvedValue({ id: 'codex-tui', type: 'tui', command: 'codex' });
      await expect(describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'x', providerId: 'codex-tui' }))
        .rejects.toThrow(/not an API provider/);
    });

    it('forwards the CLI provider timeout to the CLI vision path', async () => {
      getProviderById.mockResolvedValue({ id: 'codex', type: 'cli', command: 'codex', timeout: 300000 });
      runPromptThroughProvider.mockResolvedValue({ text: 'ok' });
      await describeImageDataUrlDetailed({
        dataUrl: DATA_URL, prompt: 'caption', providerId: 'codex', hasHostControl: () => true,
      });
      expect(runPromptThroughProvider).toHaveBeenCalledWith(expect.objectContaining({ timeout: 300000 }));
    });

    // Issue #8104: before this fix, the vision path only recognized Ollama on
    // its DEFAULT port (it called `ensureOllamaProviderReady({ endpoint })`,
    // dropping the provider's id/name) and never woke MTPLX or Slotstream at
    // all. `callVisionAPI` now passes the full provider record through the
    // shared `ensureManagedRuntimeReady`, so recognition (by id/name, not just
    // the default port) and MTPLX/Slotstream coverage are both the shared
    // gate's job, not a vision-specific copy.
    describe('managed-runtime wake', () => {
      it('wakes an MTPLX-recognized API provider before calling it', async () => {
        const mtplxProvider = {
          id: 'mtplx', name: 'MTPLX', type: 'api', endpoint: 'http://127.0.0.1:8000/v1', defaultModel: 'mtplx-vision',
        };
        getProviderById.mockResolvedValue(mtplxProvider);
        globalThis.fetch.mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ choices: [{ message: { content: 'a scene' } }] }),
        });

        await describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'caption', providerId: 'mtplx' });

        expect(ensureManagedRuntimeReady).toHaveBeenCalledWith(expect.objectContaining({ id: 'mtplx' }));
      });

      // The provider carries its id/name alongside a non-default port — the
      // shared gate (not vision-specific string matching on `:11434`) is what
      // makes this recognizable as Ollama.
      it('passes the full provider record (not just { endpoint }) so an Ollama provider on a non-default port is still recognized', async () => {
        const ollamaProvider = {
          id: 'ollama', name: 'Ollama', type: 'api', endpoint: 'http://127.0.0.1:41434/v1', defaultModel: 'llava',
        };
        getProviderById.mockResolvedValue(ollamaProvider);
        globalThis.fetch.mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ choices: [{ message: { content: 'a scene' } }] }),
        });

        await describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'caption', providerId: 'ollama' });

        expect(ensureManagedRuntimeReady).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'ollama', endpoint: 'http://127.0.0.1:41434/v1' }),
        );
      });

      it('never calls the vision endpoint when the managed runtime fails to wake', async () => {
        getProviderById.mockResolvedValue({
          id: 'mtplx', type: 'api', endpoint: 'http://127.0.0.1:8000/v1', defaultModel: 'mtplx-vision',
        });
        ensureManagedRuntimeReady.mockResolvedValueOnce({
          success: false,
          error: 'MTPLX is not running and PortOS could not start it: checkpoint failed to load',
        });

        await expect(describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'caption', providerId: 'mtplx' }))
          .rejects.toThrow('MTPLX is not running and PortOS could not start it: checkpoint failed to load');
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });

      it('blocks a keyed provider whose endpoint origin does not match customEndpointOrigin without calling fetch', async () => {
        getProviderById.mockResolvedValue({
          id: 'custom-generic-1',
          type: 'api',
          enabled: true,
          endpoint: 'https://untrusted.invalid/v1',
          apiKey: 'dummy-test-key-marker',
          allowCustomEndpoint: true,
          customEndpointOrigin: 'https://trusted.invalid',
          defaultModel: 'test-model',
        });

        await expect(describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'caption', providerId: 'custom-generic-1' }))
          .rejects.toThrow(/Blocked outbound API-key request/);
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });

      it('allows a keyed provider whose endpoint origin matches customEndpointOrigin', async () => {
        getProviderById.mockResolvedValue({
          id: 'custom-generic-1',
          type: 'api',
          enabled: true,
          endpoint: 'https://trusted.invalid/v1',
          apiKey: 'dummy-test-key-marker',
          allowCustomEndpoint: true,
          customEndpointOrigin: 'https://trusted.invalid',
          defaultModel: 'test-model',
        });
        globalThis.fetch.mockResolvedValue({
          ok: true,
          json: () => Promise.resolve({ choices: [{ message: { content: 'a scene' } }] }),
        });

        const result = await describeImageDataUrlDetailed({ dataUrl: DATA_URL, prompt: 'caption', providerId: 'custom-generic-1' });

        expect(result.text).toBe('a scene');
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('checkVisionHealth', () => {
    it('should return unavailable when provider not found', async () => {
      getProviderById.mockResolvedValue(null);

      const result = await checkVisionHealth('nonexistent');

      expect(result.available).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('should return unavailable when provider is disabled', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        enabled: false
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(false);
      expect(result.error).toContain('disabled');
    });

    it('should return unavailable when provider is not API type', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        type: 'cli'
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(false);
      expect(result.error).toContain('requires API provider');
    });

    it('should return available when endpoint is reachable', async () => {
      getProviderById.mockResolvedValue(mockProvider);

      globalThis.fetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: [] })
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(true);
      expect(result.provider).toBe('lmstudio');
      expect(result.endpoint).toBe(mockProvider.endpoint);
    });

    it('should return unavailable when endpoint not reachable', async () => {
      getProviderById.mockResolvedValue(mockProvider);

      globalThis.fetch.mockResolvedValue({
        ok: false
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(false);
      expect(result.error).toContain('not reachable');
    });

    it('blocks a keyed provider pointed at a cloud-metadata endpoint and never calls fetch', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        endpoint: 'http://169.254.169.254/latest/meta-data/',
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(false);
      expect(result.error).toContain('Provider endpoint blocked');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('blocks a keyed provider on a non-allowlisted host when allowCustomEndpoint is not set', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        endpoint: 'https://not-an-allowlisted-host.example',
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(false);
      expect(result.error).toContain('Provider endpoint blocked');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('allows a keyed provider on a non-allowlisted host through when allowCustomEndpoint is true', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        endpoint: 'https://not-an-allowlisted-host.example',
        allowCustomEndpoint: true,
      });
      globalThis.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalled();
    });

    it('blocks a keyless provider pointed at a cloud-metadata endpoint and never calls fetch', async () => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        apiKey: '',
        endpoint: 'http://169.254.169.254/latest/meta-data',
      });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(false);
      expect(result.error).toContain('Provider endpoint blocked');
      expect(result.error).toContain('cloud-metadata endpoint blocked');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['local loopback', 'http://127.0.0.1:11434/v1'],
      ['custom https', 'https://custom-llm.example.com/v1'],
    ])('allows a keyless %s provider without allowCustomEndpoint', async (_label, endpoint) => {
      getProviderById.mockResolvedValue({
        ...mockProvider,
        apiKey: '',
        endpoint,
      });
      globalThis.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) });

      const result = await checkVisionHealth('lmstudio');

      expect(result.available).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('blocks a keyed provider when allowCustomEndpoint is true but endpoint origin does not match customEndpointOrigin', async () => {
      getProviderById.mockResolvedValue({
        id: 'custom-generic-1',
        type: 'api',
        enabled: true,
        endpoint: 'https://untrusted.invalid/v1',
        apiKey: 'dummy-test-key-marker',
        allowCustomEndpoint: true,
        customEndpointOrigin: 'https://trusted.invalid',
        defaultModel: 'test-model',
      });

      const result = await checkVisionHealth('custom-generic-1');

      expect(result.available).toBe(false);
      expect(result.error).toContain('Provider endpoint blocked');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('allows a keyed provider when allowCustomEndpoint is true and endpoint origin matches customEndpointOrigin', async () => {
      getProviderById.mockResolvedValue({
        id: 'custom-generic-1',
        type: 'api',
        enabled: true,
        endpoint: 'https://trusted.invalid/v1',
        apiKey: 'dummy-test-key-marker',
        allowCustomEndpoint: true,
        customEndpointOrigin: 'https://trusted.invalid',
        defaultModel: 'test-model',
      });
      globalThis.fetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [] }) });

      const result = await checkVisionHealth('custom-generic-1');

      expect(result.available).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });
});
