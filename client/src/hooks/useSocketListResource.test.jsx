import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));

import useSocketListResource from './useSocketListResource';

const EVENTS = ['fableloom:changed'];

describe('useSocketListResource', () => {
  it('keeps a failed read an error when a local update arrives, and applies one once rows exist', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    const { result } = renderHook(() => useSocketListResource(fetcher, { events: EVENTS }));
    await waitFor(() => expect(result.current.state).toBe('error'));

    act(() => result.current.setItems((rows) => rows.filter((row) => row.id !== 'a')));
    expect(result.current.state).toBe('error');

    await act(async () => { await result.current.retry(); });
    act(() => result.current.setItems((rows) => rows.filter((row) => row.id !== 'a')));
    expect(result.current.items).toEqual([{ id: 'b' }]);
  });
});
