import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmWorkSync from './useFilmWorkSync.js';
import socket from '../../services/socket';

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

describe('useFilmWorkSync saves of this page (#28455)', () => {
  let getWritersRoomWork;
  beforeEach(async () => {
    ({ getWritersRoomWork } = await import('../../services/apiWritersRoom'));
    getWritersRoomWork.mockClear();
    socket.id = 'tab-a';
  });
  afterEach(() => { delete socket.id; socketListeners.clear(); });

  const version = (id, revision) => ({ id, finishing: { revision }, soundtrack: { revision }, previz: { revision }, audioCue: { revision } });
  const two = (one, other) => ({ id: 'example', activeDraftVersionId: 'one', activeDraftBody: '', drafts: [one, other] });
  const omitted = { id: 'two', slotsOmitted: true };
  const settle = () => act(async () => {});
  /** The hook on a page whose state is `page.work`. */
  const mount = (start = two(version('one', 'r0'), omitted)) => {
    const page = { work: start };
    const onChange = (next) => { page.work = typeof next === 'function' ? next(page.work) : next; };
    page.hook = renderHook(() => useFilmWorkSync({ work: page.work, onChange, draft, renaming: false, onTextApplied: vi.fn() })).result;
    return page;
  };
  const saveFinishing = (page, send = async () => ({})) => act(async () => { await page.hook.current.ownSave('finishing', 'one', send).catch(() => {}); });

  it('reads nothing for an event that names this tab, and once for the same event of another tab', async () => {
    const page = mount();
    const send = vi.fn(async () => ({}));
    await saveFinishing(page, send);
    expect(send).toHaveBeenCalledWith({ silent: true, headers: { 'X-PortOS-Origin': 'tab-a' } });
    push({ part: 'finishing', draftId: 'one', origin: 'tab-a' });
    await settle();
    expect(getWritersRoomWork).not.toHaveBeenCalled();
    push({ part: 'finishing', draftId: 'one', origin: 'tab-b' });
    await settle();
    expect(getWritersRoomWork).toHaveBeenCalledTimes(1);
  });

  it('reads for an event without a tab name, as an agent, a filed render and an older server send it', async () => {
    const page = mount();
    await saveFinishing(page);
    push({ part: 'finishing', draftId: 'one' });
    await settle();
    expect(getWritersRoomWork).toHaveBeenCalledTimes(1);
  });

  it('reads for a save that the last page of this tab sent', async () => {
    mount();
    push({ part: 'finishing', draftId: 'one', origin: 'tab-a' });
    await settle();
    expect(getWritersRoomWork).toHaveBeenCalledTimes(1);
  });

  it.each(['before', 'after'])('reads a save whose answer was lost when its event came %s that', async (when) => {
    const event = () => push({ part: 'finishing', draftId: 'one', origin: 'tab-a' });
    const page = mount();
    await saveFinishing(page, async () => {
      if (when === 'before') event();
      throw new Error('Offline');
    });
    if (when === 'after') event();
    await settle();
    expect(getWritersRoomWork).toHaveBeenCalledTimes(1);
  });

  it('asks for the settings of the version on screen, and never takes settings that were not sent for none', async () => {
    const page = mount(two(version('one', 'r0'), version('two', 'r0')));
    getWritersRoomWork.mockResolvedValueOnce(two(version('one', 'r1'), omitted));
    push({ part: 'all' });
    await settle();
    expect(getWritersRoomWork).toHaveBeenCalledWith('example', { silent: true, slotsFor: 'one' });
    expect(page.work.drafts).toEqual([version('one', 'r1'), version('two', 'r0')]);
  });

  it('takes every setting of a version that had none sent once they are', async () => {
    const page = mount();
    getWritersRoomWork.mockResolvedValueOnce(two(version('one', 'r1'), version('two', 'r1')));
    push({ part: 'finishing', draftId: 'two' });
    await settle();
    expect(page.work.drafts).toEqual([version('one', 'r0'), version('two', 'r1')]);
  });

  it('keeps the settings on screen when the reply of a script save has older ones, and takes those of another version', () => {
    const page = mount();
    const reply = { ...two(version('one', 'old'), version('two', 'r1')), title: 'Saved', activeDraftBody: 'Saved text' };
    act(() => { page.hook.current.adopt(reply); });
    expect(page.work).toEqual({ ...reply, drafts: [version('one', 'r0'), version('two', 'r1')] });
    const switched = { ...two({ id: 'one', slotsOmitted: true }, version('two', 'r2')), activeDraftVersionId: 'two' };
    act(() => { page.hook.current.adopt(switched); });
    expect(page.work).toEqual(switched);
  });

  it('keeps the list of missing files through its own saves and takes the one of every read (#28729)', async () => {
    const gone = [{ kind: 'video', filename: 'hands.mp4' }];
    const page = mount({ ...two(version('one', 'r0'), omitted), missingFiles: gone });
    act(() => { page.hook.current.adopt({ ...two(version('one', 'r0'), omitted), activeDraftBody: 'Saved text' }); });
    expect(page.work).toMatchObject({ activeDraftBody: 'Saved text', missingFiles: gone });
    getWritersRoomWork.mockResolvedValueOnce({ ...two(version('one', 'r1'), omitted), missingFiles: [] });
    push({ part: 'finishing', draftId: 'one' });
    await settle();
    expect(page.work).toMatchObject({ missingFiles: [], drafts: [{ finishing: { revision: 'r1' } }, omitted] });
  });

  it('names no tab for a save sent after the page was left, so the page open by then reads it', async () => {
    const view = renderHook(() => useFilmWorkSync({ work: two(version('one', 'r0'), omitted), onChange: vi.fn(), draft, renaming: false, onTextApplied: vi.fn() }));
    const { ownSave } = view.result.current;
    view.unmount();
    const send = vi.fn(async () => ({}));
    await ownSave('finishing', 'one', send);
    expect(send).toHaveBeenCalledWith({ silent: true });
  });

  it('keeps what a failed read was for until the next flush, and does not try again by itself', async () => {
    const page = mount();
    push({ part: 'finishing', draftId: 'one', origin: 'tab-b' });
    await settle();
    expect(getWritersRoomWork).toHaveBeenCalledTimes(1);
    getWritersRoomWork.mockResolvedValueOnce(two(version('one', 'r1'), omitted));
    await act(async () => { page.hook.current.flush(); });
    expect(page.work.drafts[0].finishing).toEqual({ revision: 'r1' });
    await act(async () => { page.hook.current.flush(); });
    expect(getWritersRoomWork).toHaveBeenCalledTimes(2);
  });

  it.each([['fails too', null, 1], ['works', two(version('one', 'r1'), omitted), 0]])('reads what a refused save asked for during a read that failed, and says so only when that one %s', async (_how, second, said) => {
    const page = mount();
    let answer;
    getWritersRoomWork.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; })).mockResolvedValueOnce(second);
    push({ part: 'soundtrack', draftId: 'one' });
    const onUnread = vi.fn();
    act(() => { page.hook.current.syncSlot('finishing', onUnread); });
    await act(async () => { answer(null); });
    expect(getWritersRoomWork).toHaveBeenCalledTimes(2);
    expect(onUnread).toHaveBeenCalledTimes(said);
    expect(page.work.drafts[0].soundtrack).toEqual({ revision: second ? 'r1' : 'r0' });
  });

  it('reads again when a save of the script landed during a read', async () => {
    const page = mount();
    let answer;
    getWritersRoomWork.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }))
      .mockResolvedValueOnce(two(version('one', 'r2'), omitted));
    push({ part: 'finishing', draftId: 'one' });
    act(() => { page.hook.current.adopt(page.work); });
    await act(async () => { answer(two(version('one', 'r1'), omitted)); });
    expect(getWritersRoomWork).toHaveBeenCalledTimes(2);
    expect(page.work.drafts[0].finishing).toEqual({ revision: 'r2' });
  });
});
