import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useFieldDraft, { REFUSED, refuseFailed } from './useFieldDraft';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const setup = (onCommit, persisted = 'old') => renderHook(
  (props) => useFieldDraft(props.persisted, onCommit),
  { initialProps: { persisted } },
);
const type = (view, text) => act(() => view.result.current.onChange({ target: { value: text } }));
const leave = (view) => act(() => view.result.current.onBlur());
const settle = (finish) => act(async () => { finish(); });

describe('useFieldDraft with a synchronous onCommit', () => {
  it('sends the text on blur and goes back to the saved value', () => {
    const onCommit = vi.fn();
    const view = setup(onCommit);
    type(view, 'new');
    expect(view.result.current).toMatchObject({ value: 'new', isDirty: true });
    leave(view);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith('new');
    expect(view.result.current).toMatchObject({ value: 'old', isDirty: false });
  });

  it('keeps text the caller refuses', () => {
    const view = setup(() => REFUSED);
    type(view, 'bad');
    leave(view);
    expect(view.result.current).toMatchObject({ value: 'bad', isDirty: true });
  });

  it('sends nothing when the text equals the saved value', () => {
    const onCommit = vi.fn();
    const view = setup(onCommit);
    type(view, 'old');
    leave(view);
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe('useFieldDraft with an onCommit that returns a promise', () => {
  const unhandled = vi.fn();
  beforeEach(() => { unhandled.mockReset(); process.on('unhandledRejection', unhandled); });
  afterEach(() => process.off('unhandledRejection', unhandled));

  it('shows the typed text until the save answers, then the saved value', async () => {
    const save = deferred();
    const view = setup(() => save.promise);
    type(view, 'new');
    leave(view);
    expect(view.result.current.value).toBe('new');
    view.rerender({ persisted: 'new (tidied)' });
    await settle(save.resolve);
    expect(view.result.current).toMatchObject({ value: 'new (tidied)', isDirty: false });
  });

  it.each([
    ['resolves REFUSED', (save) => save.resolve(REFUSED)],
    ['rejects', (save) => save.reject(new Error('offline'))],
  ])('keeps the text when the save %s, and sends it again on the next blur', async (_name, fail) => {
    const first = deferred();
    const onCommit = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
    const view = setup(onCommit);
    type(view, 'new');
    leave(view);
    await settle(() => fail(first));
    expect(view.result.current).toMatchObject({ value: 'new', isDirty: true });
    await act(async () => view.result.current.onBlur());
    expect(onCommit.mock.calls).toEqual([['new'], ['new']]);
    expect(view.result.current.isDirty).toBe(false);
    // Node reports an unhandled rejection after the microtask queue drains.
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('keeps text typed while the save was pending', async () => {
    const save = deferred();
    const onCommit = vi.fn().mockReturnValueOnce(save.promise).mockReturnValue(deferred().promise);
    const view = setup(onCommit);
    type(view, 'new');
    leave(view);
    type(view, 'newer');
    view.rerender({ persisted: 'new' });
    await settle(save.resolve);
    expect(view.result.current).toMatchObject({ value: 'newer', isDirty: true });
    leave(view);
    expect(onCommit).toHaveBeenLastCalledWith('newer');
  });

  it('sends one save when the same text leaves the field twice', () => {
    const onCommit = vi.fn(() => deferred().promise);
    const view = setup(onCommit);
    type(view, 'new');
    leave(view);
    leave(view);
    expect(onCommit).toHaveBeenCalledOnce();
  });

  it('sends the original text when it is typed back during a save', () => {
    const onCommit = vi.fn(() => deferred().promise);
    const view = setup(onCommit);
    type(view, 'new');
    leave(view);
    type(view, 'old');
    leave(view);
    expect(onCommit.mock.calls).toEqual([['new'], ['old']]);
  });

  it('follows the newest save when an older one answers late', async () => {
    const first = deferred();
    const second = deferred();
    const view = setup(vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise));
    type(view, 'one');
    leave(view);
    type(view, 'two');
    leave(view);
    await settle(first.resolve);
    expect(view.result.current.value).toBe('two');
    await settle(() => second.resolve(REFUSED));
    expect(view.result.current).toMatchObject({ value: 'two', isDirty: true });
  });

  it('reset drops a pending draft, and its late answer leaves the next record alone', async () => {
    const save = deferred();
    const onCommit = vi.fn().mockReturnValueOnce(save.promise).mockReturnValue(deferred().promise);
    const view = setup(onCommit);
    type(view, 'new');
    leave(view);
    act(() => view.result.current.reset());
    view.rerender({ persisted: 'other record' });
    expect(view.result.current.value).toBe('other record');
    // The same words on the next record are a new edit, not the old save.
    type(view, 'new');
    leave(view);
    expect(onCommit).toHaveBeenCalledTimes(2);
    await settle(save.resolve);
    expect(view.result.current.value).toBe('new');
  });
});

describe('refuseFailed', () => {
  it.each([[false, REFUSED], [null, REFUSED], [undefined, undefined], [true, true]])('turns %s into %s', async (answer, expected) => {
    expect(refuseFailed(answer)).toBe(expected);
    await expect(refuseFailed(Promise.resolve(answer))).resolves.toBe(expected);
  });
});
