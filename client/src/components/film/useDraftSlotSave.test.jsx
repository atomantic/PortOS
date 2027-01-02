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

  it('keeps a failed edit and its Retry while another draft is edited, and shows it in its own draft only (#28448)', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ revision: 2 });
    const { result, rerender } = renderHook(({ draftId }) => useDraftSlotSave({
      work, draftId, slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }), { initialProps: { draftId: 'one' } });
    await act(async () => result.current.commit(() => ({ a: 1 }), { base: {} }));
    rerender({ draftId: 'two' });
    await act(async () => result.current.commit(() => ({ b: 2 }), { base: {} }));
    expect(result.current).toMatchObject({ pending: null, error: null });
    rerender({ draftId: 'one' });
    expect(result.current).toMatchObject({ pending: { a: 1 }, error: 'boom' });
    await act(async () => result.current.commit((body) => ({ ...body, c: 3 }), { base: {} }));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ draftId: 'one', body: { a: 1, c: 3 } }));
    expect(result.current).toMatchObject({ pending: null, error: null });
  });

  it('sends the edits of both drafts when Retry of one is pressed while the other saves', async () => {
    let finish;
    const save = vi.fn().mockRejectedValueOnce(new Error('boom'))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue({ revision: 3 });
    const { result, rerender } = renderHook(({ draftId }) => useDraftSlotSave({
      work, draftId, slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }), { initialProps: { draftId: 'one' } });
    await act(async () => result.current.commit(() => ({ a: 1 }), { base: {} }));
    rerender({ draftId: 'two' });
    act(() => result.current.commit(() => ({ b: 1 }), { base: {} }));
    act(() => result.current.commit(() => ({ b: 2 }), { base: {} }));
    act(() => result.current.retry());
    await act(async () => { finish({ revision: 2 }); });
    expect(save.mock.calls.slice(2).map(([{ draftId, body }]) => [draftId, body])).toEqual([['two', { b: 2 }], ['one', { a: 1 }]]);
    expect(await result.current.whenStored()).toBe('saved');
  });

  it('makes a waiting edit of another draft on what was changed there meanwhile', async () => {
    let finish;
    const save = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue({ revision: 3 });
    const { result, rerender } = renderHook(({ draftId }) => useDraftSlotSave({
      work, draftId, slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }), { initialProps: { draftId: 'two' } });
    act(() => result.current.commit(() => ({ b: 1 }), { base: {} }));
    let stored;
    act(() => { stored = result.current.saveStored({ id: 'one' }, (body) => ({ ...body, clean: true }), {}); });
    rerender({ draftId: 'one' });
    act(() => result.current.commit(() => ({ a: 1 }), { base: {} }));
    await act(async () => { finish({ revision: 2 }); await stored; });
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ draftId: 'one', body: { a: 1, clean: true }, baseRevision: 3 }));
  });

  it('saves another version although the edit on screen fails, and keeps that edit for Retry', async () => {
    let fail;
    const save = vi.fn(async ({ draftId }) => ({ revision: `${draftId}-2` }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(Object.assign(new Error('boom'), { status: 500 })); }));
    const { result } = renderHook(() => useDraftSlotSave({
      work, draftId: 'one', slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }));
    act(() => result.current.commit(() => ({ a: 1 }), { base: {} }));
    let stored;
    await act(async () => {
      stored = result.current.saveStored({ id: 'two', finishing: { revision: 7 } }, (body) => ({ ...body, b: 2 }), { c: 3 });
      fail();
      await stored;
    });
    expect(await stored).toEqual({ id: 'two', finishing: { revision: 'two-2' } });
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ draftId: 'two', body: { b: 2, c: 3 }, baseRevision: 7 }));
    expect(await result.current.whenStored()).toBe('failed');
    expect(result.current.pending).toEqual({ a: 1 });
    await act(async () => result.current.retry());
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ draftId: 'one', body: { a: 1 } }));
    expect(await result.current.whenStored()).toBe('saved');
    expect(result.current.pending).toBeNull();
  });

  it('takes a failed edit along when its version is saved from another one, and keeps its Retry until then', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('boom')).mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ revision: 2 });
    const { result, rerender } = renderHook(({ draftId }) => useDraftSlotSave({
      work, draftId, slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), label: 'Finishing',
    }), { initialProps: { draftId: 'one' } });
    await act(async () => result.current.commit((body) => ({ ...body, a: 1 }), { base: {} }));
    rerender({ draftId: 'two' });
    const clean = () => act(async () => { await result.current.saveStored({ id: 'one' }, (body) => ({ ...body, b: 2 }), {}); });
    await clean();
    expect(await result.current.whenStored()).toBe('failed');
    await clean();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ draftId: 'one', body: { a: 1, b: 2 } }));
    expect(await result.current.whenStored()).toBe('saved');
    rerender({ draftId: 'one' });
    expect(result.current).toMatchObject({ pending: null, error: null });
  });

  it('answers that another version is not stored when its save fails, with no edit left pending', async () => {
    const save = vi.fn().mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409 }));
    const onConflict = vi.fn();
    const { result } = renderHook(() => useDraftSlotSave({
      work, draftId: 'one', slot: 'finishing', baseRevision: 1, save, onChange: vi.fn(), onConflict, label: 'Finishing',
    }));
    await act(async () => {
      expect(await result.current.saveStored({ id: 'two' }, () => ({ b: 2 }), {})).toBeNull();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.pending).toBeNull();
    expect(result.current.inFlight).toBe(false);
    expect(onConflict).not.toHaveBeenCalled();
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
