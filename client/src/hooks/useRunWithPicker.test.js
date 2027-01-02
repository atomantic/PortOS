import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  providers: [],
  loading: false,
  error: null,
}));

vi.mock('./useProviderModels.js', () => ({
  default: () => ({
    providers: mockState.providers,
    selectedProviderId: '',
    selectedModel: '',
    availableModels: [],
    setSelectedProviderId: vi.fn(),
    setSelectedModel: vi.fn(),
    loading: mockState.loading,
    error: mockState.error,
    retry: vi.fn(),
  }),
}));

import useRunWithPicker from './useRunWithPicker.js';

describe('useRunWithPicker', () => {
  beforeEach(() => {
    mockState.providers = [];
    mockState.loading = false;
    mockState.error = null;
  });

  it('uses an explicit empty-provider label when zero process providers are enabled', () => {
    const { result } = renderHook(() => useRunWithPicker());
    expect(result.current.selectorProps.emptyProviderOption).toBe('No enabled process providers');
  });

  it('keeps Auto (default) when enabled process providers are available or while loading', () => {
    mockState.providers = [{ id: 'codex', name: 'Codex', enabled: true, type: 'cli' }];
    const { result } = renderHook(() => useRunWithPicker());
    expect(result.current.selectorProps.emptyProviderOption).toBe('Auto (default)');

    mockState.providers = [];
    mockState.loading = true;
    const { result: loadingResult } = renderHook(() => useRunWithPicker());
    expect(loadingResult.current.selectorProps.emptyProviderOption).toBe('Auto (default)');
  });
});
