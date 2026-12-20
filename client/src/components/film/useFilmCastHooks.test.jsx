import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import socket from '../../services/socket.js';
import { listCatalogIngredientsForRef } from '../../services/apiCatalog.js';
import { getWorkCast } from '../../services/apiWritersRoom.js';
import useFilmPromptCast from './useFilmPromptCast.js';
import useFilmPrevizCatalog from './useFilmPrevizCatalog.js';

vi.mock('../../services/socket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../services/apiWritersRoom.js', () => ({ getWorkCast: vi.fn() }));
vi.mock('../../services/apiCatalog.js', () => ({ listCatalogIngredientsForRef: vi.fn() }));
vi.mock('../../hooks/useCatalogPlaces.js', () => ({ default: () => ({}) }));

const refsChanged = () => socket.on.mock.calls.findLast(([name]) => name === 'catalog:refs-changed')[1];
const row = (id, name, type = 'character') => ({ role: type, ingredient: { id, name, type, payload: {} } });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('useFilmPromptCast', () => {
  it('reads the merged work cast route, the same cast the Stills and Clips batches compose from', async () => {
    getWorkCast.mockResolvedValue({ characters: [{ id: 'wr-char-1', name: 'Mara' }], places: [{ id: 'cat-2', name: 'Pier' }] });
    const { result } = renderHook(() => useFilmPromptCast('work-1', true));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(getWorkCast).toHaveBeenCalledWith('work-1', { silent: true });
    expect(result.current.characters.map((item) => item.name)).toEqual(['Mara']);
    expect(result.current.places.map((item) => item.name)).toEqual(['Pier']);
  });

  it('refetches when this work\'s Cast changes, ignores another record, and reads nothing while disabled', async () => {
    getWorkCast.mockResolvedValueOnce({ characters: [], places: [] }).mockResolvedValueOnce({ characters: [{ id: 'cat-1', name: 'Iris' }], places: [] });
    const { result } = renderHook(() => useFilmPromptCast('work-1', true));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => refsChanged()({ refKind: 'work', refId: 'work-2' }));
    await act(async () => refsChanged()({ refKind: 'series', refId: 'work-1' }));
    expect(getWorkCast).toHaveBeenCalledTimes(1);
    await act(async () => refsChanged()({ refKind: 'work', refId: 'work-1' }));
    await waitFor(() => expect(result.current.characters.map((item) => item.name)).toEqual(['Iris']));

    getWorkCast.mockClear();
    renderHook(() => useFilmPromptCast('work-1', false));
    expect(getWorkCast).not.toHaveBeenCalled();
  });

  it('refetches on an own-edit revision bump and drops the cast a refetch removed', async () => {
    getWorkCast.mockResolvedValueOnce({ characters: [{ id: 'cat-1', name: 'Iris' }], places: [] }).mockResolvedValueOnce({ characters: [], places: [] });
    const { result, rerender } = renderHook(({ revision }) => useFilmPromptCast('work-1', true, revision), { initialProps: { revision: 0 } });
    await waitFor(() => expect(result.current.characters).toHaveLength(1));
    rerender({ revision: 1 });
    await waitFor(() => expect(result.current.characters).toHaveLength(0));
    expect(getWorkCast).toHaveBeenCalledTimes(2);
  });
});

describe('useFilmPrevizCatalog', () => {
  it('refetches the linked cast when this work\'s Cast changes or an own edit bumps the revision', async () => {
    listCatalogIngredientsForRef.mockResolvedValueOnce([row('cat-1', 'Iris')])
      .mockResolvedValueOnce([row('cat-1', 'Iris'), row('cat-2', 'Mara')])
      .mockResolvedValueOnce([row('cat-2', 'Mara')]);
    const { result, rerender } = renderHook(({ revision }) => useFilmPrevizCatalog('work-1', true, revision), { initialProps: { revision: 0 } });
    await waitFor(() => expect(result.current.characters.map((item) => item.name)).toEqual(['Iris']));
    await act(async () => refsChanged()({ refKind: 'work', refId: 'work-1' }));
    await waitFor(() => expect(result.current.characters.map((item) => item.name)).toEqual(['Iris', 'Mara']));
    rerender({ revision: 1 });
    await waitFor(() => expect(result.current.characters.map((item) => item.name)).toEqual(['Mara']));
  });
});
