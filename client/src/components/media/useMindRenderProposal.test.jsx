import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useMindRenderProposal } from './useMindRenderProposal';
import { request } from '../../services/apiCore.js';

vi.mock('../../services/apiCore.js', () => ({ request: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

describe('a Mind render proposal handoff', () => {
  it.each(['image', 'video'])('loads an editable %s prompt but never submits it', async (kind) => {
    request.mockClear();
    request.mockResolvedValue({ kind, backend: 'grok', prompt: 'An original moonlit greenhouse' });
    const setters = {
      setSearchParams: vi.fn(), setPrompt: vi.fn(), setNegativePrompt: vi.fn(),
      setStylePreset: vi.fn(), setSelectedUniverse: vi.fn(),
    };
    renderHook(() => useMindRenderProposal({ id: 'opaque-id', kind, ...setters }));
    await waitFor(() => expect(setters.setPrompt).toHaveBeenCalledWith('An original moonlit greenhouse'));
    expect(request).toHaveBeenCalledExactlyOnceWith('/notifications/render-proposal/opaque-id', {
      signal: expect.any(AbortSignal), silent: true,
    });
    expect(setters.setSearchParams.mock.calls[0][0](new URLSearchParams('mindRenderProposal=opaque-id')).toString()).toBe('');
  });
});
