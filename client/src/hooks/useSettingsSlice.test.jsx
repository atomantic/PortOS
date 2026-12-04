import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../components/ui/Toast');

import toast from '../components/ui/Toast';
import { getSettings, patchSettingsSlice, updateSettings } from '../services/apiSystem.js';
import useSettingsSlice from './useSettingsSlice.js';

const wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;
const read = (settings) => ({ name: settings.widget?.name ?? '' });
const write = (values) => ({ widget: { name: values.name } });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const render = (options = {}) => renderHook(() => useSettingsSlice({ read, write, ...options }), { wrapper });

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.clearAllMocks(); });

describe('useSettingsSlice', () => {
  it('drops a slow first load that resolves after a retry', async () => {
    const slow = deferred();
    getSettings.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ widget: { name: 'fresh' } });
    const { result } = render();
    expect(result.current.state).toBe('loading');
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.values.name).toBe('fresh');
    // The abandoned first request answers late with older data.
    await act(async () => { slow.resolve({ widget: { name: 'stale' } }); });
    expect(result.current.values.name).toBe('fresh');
    expect(result.current.isDirty).toBe(false);
  });

  it('drops a slow first failure that lands after a successful retry', async () => {
    const slow = deferred();
    getSettings.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ widget: { name: 'fresh' } });
    const { result } = render();
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.state).toBe('ready'));
    await act(async () => { slow.reject(new Error('late failure')); });
    expect(result.current.state).toBe('ready');
    expect(result.current.loadError).toBeNull();
  });

  it('does not reload a ready form, so edits survive a stray retry', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const { result } = render();
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'edited'));
    act(() => result.current.retry());
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(result.current.values.name).toBe('edited');
  });

  it('refuses save after a failed load and never writes the defaults', async () => {
    getSettings.mockRejectedValue(new Error('offline'));
    const { result } = render({ initial: { name: 'default' } });
    await waitFor(() => expect(result.current.state).toBe('load-failed'));
    let outcome;
    await act(async () => { outcome = await result.current.save(); });
    expect(outcome).toBe(false);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(patchSettingsSlice).not.toHaveBeenCalled();
    expect(result.current.loadError.message).toBe('offline');
  });

  it('keeps the form dirty and reports the error when a save fails', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockRejectedValue(new Error('disk full'));
    const { result } = render();
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    expect(result.current.isDirty).toBe(true);
    let outcome;
    await act(async () => { outcome = await result.current.save(); });
    expect(outcome).toBe(false);
    expect(result.current.isDirty).toBe(true);
    expect(result.current.saveError).toBe('disk full');
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('clears dirty and toasts after a successful save, sending the written patch', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockResolvedValue({});
    const { result } = render({ successMessage: 'Widget saved' });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save(); });
    expect(updateSettings).toHaveBeenCalledWith({ widget: { name: 'b' } }, { silent: true });
    expect(result.current.isDirty).toBe(false);
    expect(result.current.saveError).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Widget saved');
  });

  it('saves through the slice PATCH when a slicePath is given', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    patchSettingsSlice.mockResolvedValue({});
    const { result } = render({ slicePath: 'widget', write: (values) => ({ name: values.name }) });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save(); });
    expect(patchSettingsSlice).toHaveBeenCalledWith('widget', { name: 'b' }, { silent: true });
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('lets one save choose the slice PATCH while another save in the same tab stays on PUT', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    patchSettingsSlice.mockResolvedValue({});
    updateSettings.mockResolvedValue({});
    const { result } = render();
    await waitFor(() => expect(result.current.state).toBe('ready'));
    await act(async () => { await result.current.save({ scope: 'slice', slicePath: 'widget', patch: { name: 'b' } }); });
    expect(patchSettingsSlice).toHaveBeenCalledWith('widget', { name: 'b' }, { silent: true });
    await act(async () => { await result.current.save({ scope: 'scalar', patch: { timezone: 'UTC' } }); });
    expect(updateSettings).toHaveBeenCalledWith({ timezone: 'UTC' }, { silent: true });
  });

  it('treats a write that throws as a refused save: dirty, scoped error, no request', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const { result } = render({ write: () => { throw new Error('Name is required.'); } });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', ''));
    await act(async () => { await result.current.save({ scope: 'widget' }); });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(result.current.saveErrorFor('widget')).toBe('Name is required.');
    expect(result.current.saveError).toBeNull();
    expect(result.current.isDirty).toBe(true);
    expect(toast.error).toHaveBeenCalledWith('Name is required.');
  });

  it('adopts normalized values only for fields untouched since submit and supports section saves', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockResolvedValue({});
    const normalize = (values) => ({ ...values, name: values.name.trim() });
    const { result } = render({ normalize });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', ' padded '));
    await act(async () => { await result.current.save({ fields: ['name'] }); });
    expect(result.current.values.name).toBe('padded');
    expect(result.current.isDirty).toBe(false);
  });

  it('serves one save at a time', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const pending = deferred();
    updateSettings.mockReturnValue(pending.promise);
    const { result } = render();
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    let first;
    let second;
    await act(async () => {
      first = result.current.save();
      second = await result.current.save();
    });
    expect(second).toBe(false);
    await act(async () => { pending.resolve({}); await first; });
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it('discards edits back to the saved snapshot', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const { result } = render();
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    act(() => result.current.discard());
    expect(result.current.values.name).toBe('a');
    expect(result.current.isDirty).toBe(false);
  });

  it('lets saves in different scopes overlap but not two in the same scope', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const first = deferred();
    updateSettings.mockReturnValueOnce(first.promise).mockResolvedValue({});
    const { result } = render({ read: () => ({ one: '1', two: '2' }), write: undefined });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => { result.current.set('one', 'x'); result.current.set('two', 'y'); });
    let pendingOne;
    let secondOne;
    let two;
    await act(async () => {
      pendingOne = result.current.save({ scope: 'one', fields: ['one'], patch: { one: 'x' } });
      secondOne = await result.current.save({ scope: 'one', fields: ['one'], patch: { one: 'x' } });
      two = await result.current.save({ scope: 'two', fields: ['two'], patch: { two: 'y' } });
    });
    expect(secondOne).toBe(false);
    expect(two).toBe(true);
    expect(result.current.isSaving('one')).toBe(true);
    expect(result.current.isSaving('two')).toBe(false);
    await act(async () => { first.resolve({}); await pendingOne; });
    expect(result.current.saving).toBe(false);
    // Each section's save moved only its own field into the saved snapshot.
    expect(result.current.isDirty).toBe(false);
  });

  it('discards only the named fields', async () => {
    getSettings.mockResolvedValue({});
    const { result } = render({ read: () => ({ one: '1', two: '2' }) });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => { result.current.set('one', 'x'); result.current.set('two', 'y'); });
    act(() => result.current.discard(['one']));
    expect(result.current.values).toEqual({ one: '1', two: 'y' });
  });

  it('keeps each scope\'s failure apart and lets an edit retire only its own', async () => {
    getSettings.mockResolvedValue({});
    updateSettings.mockRejectedValue(new Error('rejected'));
    const { result } = render({ read: () => ({ one: '1', two: '2' }) });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    await act(async () => {
      await result.current.save({ scope: 'one', patch: { one: 1 } });
      await result.current.save({ scope: 'two', patch: { two: 2 } });
    });
    expect(result.current.saveErrorFor('one')).toBe('rejected');
    expect(result.current.saveErrorFor('two')).toBe('rejected');
    act(() => result.current.clearSaveError('one'));
    expect(result.current.saveErrorFor('one')).toBeNull();
    expect(result.current.saveErrorFor('two')).toBe('rejected');
    // A retry clears its own scope's stale failure before the request settles.
    updateSettings.mockResolvedValue({});
    await act(async () => { await result.current.save({ scope: 'two', patch: { two: 2 } }); });
    expect(result.current.saveErrorFor('two')).toBeNull();
  });

  it('hands write the saved snapshot so a patch can carry only what changed', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockResolvedValue({});
    const diffWrite = vi.fn((values, saved) => (values.name === saved.name ? {} : { widget: { name: values.name } }));
    const { result } = render({ write: diffWrite });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save(); });
    expect(diffWrite).toHaveBeenCalledWith({ name: 'b' }, { name: 'a' });
  });

  it('refuses a save whose fields overlap one already in flight', async () => {
    getSettings.mockResolvedValue({});
    const pending = deferred();
    updateSettings.mockReturnValueOnce(pending.promise).mockResolvedValue({});
    const { result } = render({ read: () => ({ one: '1', two: '2' }) });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    let first;
    let overlapping;
    let whole;
    await act(async () => {
      first = result.current.save({ scope: 'a', fields: ['one', 'two'], patch: { x: 1 } });
      overlapping = await result.current.save({ scope: 'b', fields: ['two'], patch: { x: 2 } });
      whole = await result.current.save({ scope: 'c', patch: { x: 3 } });
    });
    expect(overlapping).toBe(false);
    expect(whole).toBe(false);
    await act(async () => { pending.resolve({}); await first; });
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when normalize throws, leaving the form dirty', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const { result } = render({ normalize: () => { throw new Error('cannot normalize'); } });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save(); });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(result.current.isDirty).toBe(true);
    expect(result.current.saveError).toBe('cannot normalize');
  });

  it('keeps a committed write successful when a post-save step throws', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockResolvedValue({});
    const onFailed = vi.fn();
    const { result } = render({
      normalizeResult: () => { throw new Error('bad response'); },
      successMessage: () => { throw new Error('bad message'); },
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    let outcome;
    await act(async () => { outcome = await result.current.save({ onFailed, onSaved: () => { throw new Error('bad callback'); } }); });
    expect(outcome).toBe(true);
    expect(onFailed).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(result.current.isDirty).toBe(false);
    expect(result.current.saveError).toBeNull();
    expect(result.current.saving).toBe(false);
  });

  it('routes the write through send and hands its result to normalizeResult, the message and onSaved', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    const send = vi.fn().mockResolvedValue({ config: { name: 'server-b' } });
    const onSaved = vi.fn();
    const onLoaded = vi.fn();
    const { result } = render({
      send,
      onLoaded,
      normalizeResult: (normalized, response) => ({ ...normalized, name: response.config.name }),
      successMessage: (_body, _values, response) => `Saved ${response.config.name}`,
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(onLoaded).toHaveBeenCalledWith({ widget: { name: 'a' } });
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save({ onSaved }); });
    expect(send).toHaveBeenCalledWith({ widget: { name: 'b' } });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(result.current.values.name).toBe('server-b');
    expect(result.current.isDirty).toBe(false);
    expect(toast.success).toHaveBeenCalledWith('Saved server-b');
    expect(onSaved).toHaveBeenCalledWith({ config: { name: 'server-b' } }, { body: { widget: { name: 'b' } }, submitted: { name: 'b' } });
  });

  it('skips the failure toast for failureLabel null, also for a refusal, but still records and reports the error', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockRejectedValueOnce(new Error('nope'));
    const onFailed = vi.fn();
    const { result } = render();
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save({ scope: 'setup', failureLabel: null, onFailed }); });
    await act(async () => { await result.current.save({ scope: 'refused', failureLabel: null, patch: () => { throw new Error('invalid'); } }); });
    expect(toast.error).not.toHaveBeenCalled();
    expect(result.current.saveErrorFor('setup')).toBe('nope');
    expect(result.current.saveErrorFor('refused')).toBe('invalid');
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ message: 'nope' }));
  });

  it('toasts nothing on success when successMessage is null', async () => {
    getSettings.mockResolvedValue({ widget: { name: 'a' } });
    updateSettings.mockResolvedValue({});
    const { result } = render({ successMessage: null });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.set('name', 'b'));
    await act(async () => { await result.current.save(); });
    expect(toast.success).not.toHaveBeenCalled();
    expect(result.current.isDirty).toBe(false);
  });
});
