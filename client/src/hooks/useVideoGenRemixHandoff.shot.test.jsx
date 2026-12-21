import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useSearchParams } from '../lib/router/index.js';
import { musicVideoFilingFields } from '../lib/musicVideoFiling.js';
import useVideoGenRemixHandoff from './useVideoGenRemixHandoff';

vi.mock('../services/apiImageVideo.js', () => ({ getVideoHistoryItem: vi.fn() }));
vi.mock('./useMediaPreviewActions', () => ({ default: () => ({ handleContinue: vi.fn() }) }));

// Uniquely catches an in-page Remix of a shot's clip dropping the shot, so its submit files project-only.
describe('useVideoGenRemixHandoff in-page Remix of a music video shot clip', () => {
  it('keeps the shot in the URL so the submit body names it', () => {
    window.scrollTo = vi.fn();
    const applyRemix = vi.fn();
    const { result } = renderHook(() => {
      const [searchParams, setSearchParams] = useSearchParams();
      const handoff = useVideoGenRemixHandoff({
        searchParams, setSearchParams, models: [], applyRemix, applyFinish: vi.fn(),
        historyState: { history: [], historyLoad: 'ready', setHistoryLoad: vi.fn(), historyInFlightRef: { current: 0 }, refreshHistory: vi.fn() },
      });
      return { handoff, searchParams };
    }, { wrapper: ({ children }) => <MemoryRouter initialEntries={['/media/video']}>{children}</MemoryRouter> });
    act(() => result.current.handoff.handleRemixVideo({ id: 'vid-1', raw: { id: 'vid-1', musicVideo: { projectId: 'mv-a', sceneId: 'shot-1' } } }));
    expect(applyRemix).toHaveBeenCalledOnce();
    expect(musicVideoFilingFields(result.current.searchParams)).toEqual({ musicVideo: { projectId: 'mv-a', sceneId: 'shot-1', promptAsTyped: true, candidate: true } });
  });
});
