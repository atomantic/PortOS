import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useDraftSlotSave from './useDraftSlotSave.js';

vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(() => 'toast-id'), dismiss: vi.fn() }) }));

const work = { id: 'example', drafts: [{ id: 'one', finishing: { revision: 1 } }] };

describe('useDraftSlotSave', () => {
  it('stays pending after a failed save but is no longer in flight, and Retry saves the kept edit', async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValueOnce({ revision: 2 });
    const { result } = renderHook(() => useDraftSlotSave({
      work, draftId: 'one', slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }));

    act(() => result.current.commit(() => ({ a: 1 }), { base: {} }));
    await waitFor(() => expect(result.current.error).toBe('boom'));
    expect(result.current.pending).toEqual({ a: 1 });
    expect(result.current.inFlight).toBe(false);

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.pending).toBeNull());
    expect(result.current.error).toBeNull();
    expect(result.current.inFlight).toBe(false);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('reports a save in flight while the request runs', async () => {
    let finish;
    const save = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useDraftSlotSave({
      work, draftId: 'one', slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }));
    act(() => result.current.commit(() => ({ a: 1 }), { base: {} }));
    expect(result.current.inFlight).toBe(true);
    await act(async () => finish({ revision: 2 }));
    expect(result.current.inFlight).toBe(false);
  });
});
