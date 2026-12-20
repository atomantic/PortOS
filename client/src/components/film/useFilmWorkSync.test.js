import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useFilmWorkSync from './useFilmWorkSync.js';

const socketListeners = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, handler) => socketListeners.set(event, [...(socketListeners.get(event) || []), handler]),
    off: (event, handler) => socketListeners.set(event, (socketListeners.get(event) || []).filter((item) => item !== handler)),
    emit: vi.fn(), connected: false,
  },
}));
vi.mock('../../services/apiWritersRoom', () => ({ getWritersRoomWork: vi.fn(async () => null) }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const push = (payload) => act(() => { (socketListeners.get('writers-room:work-changed') || []).forEach((handler) => handler({ workId: 'example', draftId: null, ...payload })); });
const work = { id: 'example', activeDraftVersionId: 'one' };
const draft = { savingRef: { current: false }, draftTransitionRef: { current: false }, savedBodyRef: { current: '' }, bodyRef: { current: '' } };

describe('useFilmWorkSync take-skipped', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toast.mockClear();
    renderHook(() => useFilmWorkSync({ work, onChange: vi.fn(), draft, renaming: false, onTextApplied: vi.fn() }));
  });
  afterEach(() => { vi.useRealTimers(); socketListeners.clear(); });

  it('toasts once for a batch of skipped renders', async () => {
    push({ part: 'take-skipped', shotId: 'pier', reason: 'inactive' });
    push({ part: 'take-skipped', shotId: 'cabin', reason: 'inactive' });
    expect(toast).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toBe('2 renders finished for an earlier version and stayed in Media History.');
  });

  it('ignores another work\'s skips', async () => {
    push({ workId: 'other', part: 'take-skipped', shotId: 'pier', reason: 'inactive' });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(toast).not.toHaveBeenCalled();
  });
});
