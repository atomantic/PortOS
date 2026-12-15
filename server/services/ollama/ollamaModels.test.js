import { describe, expect, it, vi } from 'vitest';

const { ollamaRequest } = vi.hoisted(() => ({ ollamaRequest: vi.fn() }));
vi.mock('./ollamaDaemon.js', () => ({
  checkOllamaAvailable: vi.fn(async () => true),
  getAppliedContextLength: vi.fn(() => null),
  getAvailabilityErrors: vi.fn(() => ({})),
  getBaseUrl: vi.fn(() => 'http://127.0.0.1:11434'),
  getServiceStatus: vi.fn(() => 'running'),
  getVersion: vi.fn(async () => null),
  ollamaRequest,
  ollamaRequestAt: vi.fn(),
}));

import { getModelCapabilities } from './ollamaModels.js';

describe('Ollama model details', () => {
  it('coalesces concurrent cold /api/show requests for a model', async () => {
    ollamaRequest.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { model_info: { 'test.context_length': 4096 }, capabilities: ['completion', 'vision'] };
    });

    const capabilities = await Promise.all([
      getModelCapabilities('single-flight-regression-model'),
      getModelCapabilities('single-flight-regression-model'),
    ]);

    expect(capabilities).toEqual([['completion', 'vision'], ['completion', 'vision']]);
    expect(ollamaRequest).toHaveBeenCalledTimes(1);
    expect(ollamaRequest).toHaveBeenCalledWith('/api/show', expect.objectContaining({ method: 'POST' }));
  });
});
