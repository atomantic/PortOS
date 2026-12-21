import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useSearchParams } from '../lib/router/index.js';
import { musicVideoFilingFields } from '../lib/musicVideoFiling.js';
import { filmFilingFields } from '../lib/filmFiling.js';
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

const film = { workId: 'w1', draftId: 'd1', shotId: 's1' };
const setup = (entry, history = []) => {
  window.scrollTo = vi.fn();
  return renderHook(() => {
    const [searchParams, setSearchParams] = useSearchParams();
    const handoff = useVideoGenRemixHandoff({
      searchParams, setSearchParams, models: [], applyRemix: vi.fn(), applyFinish: vi.fn(),
      historyState: { history, historyLoad: 'ready', setHistoryLoad: vi.fn(), historyInFlightRef: { current: 0 }, refreshHistory: vi.fn() },
    });
    return { handoff, searchParams };
  }, { wrapper: ({ children }) => <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter> });
};

describe('useVideoGenRemixHandoff filing (#25007)', () => {
  it('files a cross-page remix of a Film clip or compact music video tile from the record', () => {
    const a = setup('/media/video?remix=v1', [{ id: 'v1', filmShot: film }]);
    expect(filmFilingFields(a.result.current.searchParams)).toEqual({ filmShot: film });
    const b = setup('/media/video?remix=v2', [{ id: 'v2', musicVideo: { projectId: 'mv-a', sceneId: 'shot-1' } }]);
    expect(musicVideoFilingFields(b.result.current.searchParams)).toEqual({ musicVideo: expect.objectContaining({ projectId: 'mv-a', sceneId: 'shot-1' }) });
  });

  it('lets an explicit shot in the URL win over the record', () => {
    const { result } = setup('/media/video?remix=v1&musicVideo=mv-b&musicVideoShot=z', [{ id: 'v1', filmShot: film }]);
    expect(filmFilingFields(result.current.searchParams)).toEqual({});
    expect(musicVideoFilingFields(result.current.searchParams)).toEqual({ musicVideo: expect.objectContaining({ projectId: 'mv-b', sceneId: 'z' }) });
  });

  it('files nothing on the earlier shot when an in-page remix has no shot', () => {
    const { result } = setup('/media/video?film=w1&filmDraft=d1&filmShot=s1');
    act(() => result.current.handoff.handleRemixVideo({ id: 'v3', raw: { id: 'v3' } }));
    expect(filmFilingFields(result.current.searchParams)).toEqual({});
  });
});
