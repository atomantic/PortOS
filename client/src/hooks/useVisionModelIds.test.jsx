import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const getVisionModels = vi.fn();
vi.mock('../services/apiLocalLlm', () => ({ getVisionModels: (...args) => getVisionModels(...args) }));

import useVisionModelIds from './useVisionModelIds.js';

it('keeps local vision ids scoped to their provider and seeds empty local providers', async () => {
  getVisionModels.mockResolvedValue({
    defaultBackend: 'lmstudio',
    models: [
      { backend: 'ollama', providerId: 'ollama', id: 'vision-model' },
      { backend: 'cli', providerId: 'codex', id: 'cli-model' },
      { backend: 'splash', providerId: 'custom-splash', id: 'local-gguf-opaque' },
    ],
  });

  const { result } = renderHook(() => useVisionModelIds());

  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.defaultBackend).toBe('lmstudio');
  expect(result.current.idsByProvider).toEqual({
    ollama: new Set(['vision-model']),
    lmstudio: new Set(),
    'custom-splash': new Set(['local-gguf-opaque']),
  });
});

it('marks providers whose live runtime disabled vision as false', async () => {
  getVisionModels.mockResolvedValue({
    models: [],
    disabledProviderIds: ['splash', 'claude-splash'],
  });

  const { result } = renderHook(() => useVisionModelIds());

  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.idsByProvider).toEqual({
    ollama: new Set(),
    lmstudio: new Set(),
    splash: false,
    'claude-splash': false,
  });
});
