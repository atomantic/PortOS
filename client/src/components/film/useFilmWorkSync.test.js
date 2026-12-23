import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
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

describe('useFilmWorkSync shot-gone and unfiled takes', () => {
  afterEach(() => { vi.useRealTimers(); socketListeners.clear(); });

  it('names the shot when a render finished after it left the script', async () => {
    vi.useFakeTimers();
    toast.mockClear();
    renderHook(() => useFilmWorkSync({ work, onChange: vi.fn(), draft, renaming: false, onTextApplied: vi.fn() }));
    push({ part: 'take-skipped', shotId: 'pier', reason: 'shot-gone' });
    push({ part: 'take-skipped', shotId: 'cabin', reason: 'shot-gone' });
    push({ part: 'take-skipped', shotId: 'dock', reason: 'inactive' });
    push({ part: 'take-skipped', shotId: 'quay', reason: 'text-pending' });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const messages = toast.mock.calls.map(([text]) => text);
    expect(messages).toContain('2 renders for shots pier, cabin finished after the shot left the script and stayed in Media History.');
    expect(messages).toContain('1 render finished for an earlier version and stayed in Media History.');
    expect(messages).toContain('1 render for shot quay finished before the latest script text arrived: in Media History now, in the script when the text is here.');
  });

  it('toasts instead of dropping a take whose shot the unsaved edit renamed', async () => {
    toast.mockClear();
    const { getWritersRoomWork } = await import('../../services/apiWritersRoom');
    const shot = (id, take = '') => `[[SHOT ${id} 5s]]\n${take}Pier at dusk.\n`;
    const saved = shot('pier');
    const fresh = { id: 'example', activeDraftVersionId: 'one', activeDraftBody: shot('pier', '[[TAKE render-1.mp4]]\n') };
    getWritersRoomWork.mockResolvedValueOnce(fresh);
    const rebase = vi.fn();
    const editor = { ...draft, savedBodyRef: { current: saved }, bodyRef: { current: shot('harbor') }, rebase };
    renderHook(() => useFilmWorkSync({ work, onChange: vi.fn(), draft: editor, renaming: false, onTextApplied: vi.fn() }));
    push({ part: 'body' });
    await waitFor(() => expect(rebase).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain('render-1.mp4 finished for shot pier');
  });
});

describe('useFilmWorkSync metadata merge', () => {
  afterEach(() => socketListeners.clear());

  it('applies releaseUrl and clears optional fields the server no longer has', async () => {
    const { getWritersRoomWork } = await import('../../services/apiWritersRoom');
    getWritersRoomWork.mockResolvedValueOnce({ id: 'example', activeDraftVersionId: 'one', title: 'New', status: 'drafting', kind: 'film' });
    const onChange = vi.fn();
    renderHook(() => useFilmWorkSync({ work, onChange, draft, renaming: false, onTextApplied: vi.fn() }));
    push({ part: 'meta' });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const previous = { id: 'example', title: 'Old', releaseUrl: 'https://example.com/film', folderId: 'f1', imageStyle: 'ink' };
    const next = onChange.mock.calls.reduce((state, [updater]) => updater(state), previous);
    expect(next.title).toBe('New');
    expect(next.releaseUrl).toBeUndefined();
    expect(next.folderId).toBeUndefined();
    expect(next.imageStyle).toBeUndefined();
  });

  it('adopts a link set on another machine and clears one removed there (#25023)', async () => {
    const { getWritersRoomWork } = await import('../../services/apiWritersRoom');
    getWritersRoomWork.mockResolvedValueOnce({ id: 'example', activeDraftVersionId: 'one', moodBoardId: 'mb-2' });
    const onChange = vi.fn();
    renderHook(() => useFilmWorkSync({ work, onChange, draft, renaming: false, onTextApplied: vi.fn() }));
    push({ part: 'meta' });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const next = onChange.mock.calls.reduce((state, [updater]) => updater(state), { id: 'example', moodBoardId: 'mb-1', universeId: 'uni-1' });
    expect(next.moodBoardId).toBe('mb-2');
    expect(next.universeId).toBeUndefined();
  });

  it('adopts a newly set releaseUrl', async () => {
    const { getWritersRoomWork } = await import('../../services/apiWritersRoom');
    getWritersRoomWork.mockResolvedValueOnce({ id: 'example', activeDraftVersionId: 'one', releaseUrl: 'https://example.com/out' });
    const onChange = vi.fn();
    renderHook(() => useFilmWorkSync({ work, onChange, draft, renaming: false, onTextApplied: vi.fn() }));
    push({ part: 'meta' });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const next = onChange.mock.calls.reduce((state, [updater]) => updater(state), { id: 'example' });
    expect(next.releaseUrl).toBe('https://example.com/out');
  });

  it('re-reads the whole work when a peer sync replaces it', async () => {
    const { getWritersRoomWork } = await import('../../services/apiWritersRoom');
    getWritersRoomWork.mockResolvedValueOnce({ id: 'example', activeDraftVersionId: 'one', title: 'Synced', status: 'drafting', kind: 'film', drafts: [] });
    const onChange = vi.fn();
    renderHook(() => useFilmWorkSync({ work, onChange, draft, renaming: false, onTextApplied: vi.fn() }));
    push({ part: 'all' });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const next = onChange.mock.calls.reduce((state, [updater]) => (typeof updater === 'function' ? updater(state) : updater), { id: 'example', title: 'Old', drafts: [] });
    expect(next.title).toBe('Synced');
  });
});
