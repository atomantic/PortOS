import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { IMAGE_GEN_MODE } from '../../lib/imageGenBackends';

vi.mock('../../services/apiImageVideo.js', () => ({
  listImageModels: vi.fn(() => Promise.resolve({ models: [] })),
  listLorasFull: vi.fn(() => Promise.resolve({ loras: [] })),
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(() => Promise.resolve({ imageGen: { agy: { enabled: true } } })),
}));
vi.mock('./useImageGenHandoffs', () => ({
  useImageGenHandoffs: () => ({
    loraTest: { pending: false, error: null, dismiss: vi.fn() },
    remix: { pending: false, state: null, retry: vi.fn(), dismiss: vi.fn() },
  }),
}));

import { useImageGenForm } from './useImageGenForm';

function makeBackend(overrides = {}) {
  return {
    status: { connected: false, mode: IMAGE_GEN_MODE.AGY, reason: 'Agy is not installed on this machine.' },
    effectiveMode: IMAGE_GEN_MODE.AGY,
    isLocalMode: false,
    isCloudMode: true,
    cloudModeLabel: 'Gemini via Agy',
    availableBackends: [{ id: IMAGE_GEN_MODE.AGY, label: 'Gemini via Agy' }],
    remoteTarget: { acceptsInput: () => true, blockedReason: null },
    remoteTargetActive: false,
    localBackendPending: false,
    setSelectedMode: vi.fn(),
    configureBackends: vi.fn(() => IMAGE_GEN_MODE.AGY),
    agy: { models: [], defaultModel: null },
    runwayImageModels: [],
    falCatalog: null,
    ...overrides,
  };
}

describe('useImageGenForm submit gate ordering', () => {
  it('prioritizes unavailable provider state over empty prompt and exposes providerUnavailable', async () => {
    const searchParams = new URLSearchParams();
    const { result } = renderHook(() => useImageGenForm({
      searchParams,
      setSearchParams: vi.fn(),
      backend: makeBackend(),
      initialPrompt: '',
    }));

    await waitFor(() => expect(result.current.derived.providerUnavailable).toBe(true));
    expect(result.current.derived.needsPrompt).toBe(true);
    expect(result.current.derived.submitBlock).toEqual({
      disabled: true,
      reason: 'Agy is not installed on this machine.',
    });
  });

  it('shows the prompt hint gate once the provider is connected', async () => {
    const searchParams = new URLSearchParams();
    const { result } = renderHook(() => useImageGenForm({
      searchParams,
      setSearchParams: vi.fn(),
      backend: makeBackend({
        status: { connected: true, mode: IMAGE_GEN_MODE.AGY, model: 'agy 1.0.0' },
      }),
      initialPrompt: '',
    }));

    await waitFor(() => expect(result.current.derived.providerUnavailable).toBe(false));
    expect(result.current.derived.needsPrompt).toBe(true);
    expect(result.current.derived.submitBlock).toEqual({
      disabled: true,
      reason: 'Gemini via Agy text-to-image needs a prompt',
    });
  });
});
