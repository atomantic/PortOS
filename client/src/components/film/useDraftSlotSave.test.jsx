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

  it('builds an edit made before a finished save renders on the saved body and revision', async () => {
    let finish;
    const save = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ revision: 3 });
    const { result } = renderHook(() => useDraftSlotSave({
      work, draftId: 'one', slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }));
    act(() => result.current.commit((body) => ({ ...body, a: 1 }), { base: {} }));
    // act holds renders until it returns, so the second edit still sees the old slot.
    await act(async () => {
      finish({ revision: 2 });
      await Promise.resolve();
      await Promise.resolve();
      result.current.commit((body) => ({ ...body, b: 2 }), { base: {} });
    });
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ body: { a: 1, b: 2 }, baseRevision: 2 }));
  });

  it('does not carry a failed edit into another draft version', async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValueOnce({ revision: 2 });
    const { result, rerender } = renderHook(({ draftId }) => useDraftSlotSave({
      work, draftId, slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }), { initialProps: { draftId: 'one' } });
    act(() => result.current.commit(() => ({ a: 1 }), { base: {} }));
    await waitFor(() => expect(result.current.error).toBe('boom'));

    rerender({ draftId: 'two' });
    expect(result.current.pending).toBeNull();
    await act(async () => result.current.commit((body) => ({ ...body, b: 2 }), { base: {} }));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ draftId: 'two', body: { b: 2 } }));
  });

  it('renders with no draft version and nothing pending', () => {
    const { result } = renderHook(() => useDraftSlotSave({
      work, draftId: undefined, slot: 'finishing', baseRevision: null, save: vi.fn(), onChange: vi.fn(), label: 'Finishing',
    }));
    expect(result.current.pending).toBeNull();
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
