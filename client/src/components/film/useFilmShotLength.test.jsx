import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { filmScript, stableFilmShotIds } from '../../lib/filmScript.js';

const toastError = vi.hoisted(() => vi.fn());
const toastDismiss = vi.hoisted(() => vi.fn());
vi.mock('../ui/Toast', () => ({ default: { error: toastError, dismiss: toastDismiss } }));
const { default: useFilmShotLength } = await import('./useFilmShotLength.js');

const body = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.\n\n[[SHOT c 5s]]\nThree.';

function mount(text, sceneId, extra = {}) {
  const onReplaceBody = vi.fn();
  const preview = vi.fn();
  const plan = filmScript(text);
  const { result } = renderHook(() => useFilmShotLength({
    bodyRef: { current: text }, plan, shot: plan.scenes.find((item) => item.sceneId === sceneId),
    stableIds: stableFilmShotIds(plan.scenes), disabled: false, preview, onReplaceBody, ...extra,
  }));
  return { result, onReplaceBody, preview };
}

describe('useFilmShotLength', () => {
  beforeEach(() => { toastError.mockClear(); toastDismiss.mockClear(); });

  it('changes the film length by default and leaves every other shot its length', () => {
    const { result, onReplaceBody, preview } = mount(body, 'b');
    result.current.onChange(7.5);
    expect(onReplaceBody).toHaveBeenCalledWith(body.replace('b 6s', 'b 7.5s'), 'Change shot length', { save: true });
    expect(preview).toHaveBeenCalledWith(4);
  });

  it('keeps the film length by giving or taking the difference from the next shot', () => {
    const { result, onReplaceBody } = mount(body, 'b');
    act(() => result.current.onScope('next'));
    expect(result.current.maxSec).toBeCloseTo(10.9, 6);
    result.current.onChange(8);
    expect(onReplaceBody).toHaveBeenLastCalledWith(body.replace('b 6s', 'b 8s').replace('c 5s', 'c 3s'), 'Change shot length', { save: true });
    result.current.onChange(4);
    expect(onReplaceBody).toHaveBeenLastCalledWith(body.replace('b 6s', 'b 4s').replace('c 5s', 'c 7s'), 'Change shot length', { save: true });
    result.current.onChange(result.current.maxSec);
    expect(filmScript(onReplaceBody.mock.lastCall[0]).duration).toBeCloseTo(15, 6);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('rolls the next shot with the script edit only when the film keeps its length', () => {
    const settings = { finishing: { c: { before: {}, after: { clipStartSec: 2 } } } };
    const onRollCut = vi.fn(() => settings);
    const { result, onReplaceBody } = mount(body, 'b', { onRollCut });
    result.current.onChange(8);
    expect(onRollCut).not.toHaveBeenCalled();
    act(() => result.current.onScope('next'));
    result.current.onChange(8);
    const kept = body.replace('b 6s', 'b 8s').replace('c 5s', 'c 3s');
    expect(onRollCut).toHaveBeenCalledWith(body, kept, 'c');
    expect(onReplaceBody).toHaveBeenLastCalledWith(kept, 'Change shot length', { save: true, settings });
  });

  it('changes the film length on the last shot, whatever was picked', () => {
    const { result } = mount(body, 'c');
    act(() => result.current.onScope('next'));
    expect(result.current.scope).toBe('film');
    expect(result.current.keepBlocked).toMatch(/last shot/);
  });

  it('explains a provisional shot in plain language with one-click promotion and falls back when disabled', () => {
    const onPromoteShot = vi.fn();
    const onOpenScript = vi.fn();
    const { result } = mount('INT. LAB\n\nHe waits.', 'auto-1', { onPromoteShot, onOpenScript });
    expect(result.current.blocked).toBe('Name this shot first to change its length here.');
    expect(result.current.blocked).not.toMatch(/\[\[SHOT|SHOT note|TAKE note/);
    expect(result.current.blockedAction.label).toBe('Name this shot');
    result.current.blockedAction.onClick();
    expect(onPromoteShot).toHaveBeenCalledWith('auto-1');

    const fallback = mount('INT. LAB\n\nHe waits.', 'auto-1', { onOpenScript }).result.current;
    expect(fallback.blockedAction.label).toBe('Open in Script');
    fallback.blockedAction.onClick();
    expect(onOpenScript).toHaveBeenCalledWith('auto-1');

    expect(mount(body, 'a', { disabled: true }).result.current).toBeNull();
  });

  it('raises a plain-language recovery toast when changing a provisional shot length fails', () => {
    const onPromoteShot = vi.fn();
    const { result } = mount('INT. LAB\n\nHe waits.', 'auto-1', { onPromoteShot });
    result.current.onChange(5);
    expect(toastError).toHaveBeenCalledTimes(1);
    const [renderContent, opts] = toastError.mock.calls[0];
    expect(opts.copyText).toBe('Name shot auto-1 before changing its length.');
    expect(opts.label).toBe(opts.copyText);
    expect(opts.copyText).not.toMatch(/\[\[SHOT|SHOT note|TAKE note/);
    render(renderContent({ id: 't-1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    expect(onPromoteShot).toHaveBeenCalledWith('auto-1');
    expect(toastDismiss).toHaveBeenCalledWith('t-1');
  });

  it('fences stale length-error recovery toasts on exact body, draft identity, disabled/saving state, and unmount', () => {
    const original = 'INT. FIRST\n\nFirst.\n\nINT. SECOND\n\nOriginal target.';
    const bodyRef = { current: original };
    const onPromoteShot = vi.fn();
    const onOpenScript = vi.fn();
    const onReplaceBody = vi.fn();
    const preview = vi.fn();
    toastError.mockReturnValue('len-toast-1');

    const { result, rerender, unmount } = renderHook(
      (props) => {
        const plan = filmScript(props.text);
        return useFilmShotLength({
          bodyRef,
          plan,
          shot: plan.scenes.find((item) => item.sceneId === 'auto-2'),
          stableIds: stableFilmShotIds(plan.scenes),
          disabled: props.disabled,
          saving: props.saving,
          draftKey: props.draftKey,
          preview,
          onReplaceBody,
          onPromoteShot,
          onOpenScript,
        });
      },
      { initialProps: { text: original, disabled: false, saving: false, draftKey: 'w1:d1' } },
    );

    result.current.onChange(5);
    const [renderToast] = toastError.mock.calls[0];
    const toastView = render(renderToast({ id: 'len-toast-1' }));

    // Inserting a preceding scene shifts auto-2 onto "First."; stale click must not promote.
    bodyRef.current = `INT. ZERO\n\nZero.\n\n${original}`;
    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    expect(onPromoteShot).not.toHaveBeenCalled();

    // Restore original text, then switch draftKey -> dismisses tracked toast and blocks click.
    bodyRef.current = original;
    rerender({ text: original, disabled: false, saving: false, draftKey: 'w1:d2' });
    expect(toastDismiss).toHaveBeenCalledWith('len-toast-1');
    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    expect(onPromoteShot).not.toHaveBeenCalled();

    // Return to w1:d1 while disabled or saving -> blocks click.
    rerender({ text: original, disabled: true, saving: false, draftKey: 'w1:d1' });
    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    rerender({ text: original, disabled: false, saving: true, draftKey: 'w1:d1' });
    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    expect(onPromoteShot).not.toHaveBeenCalled();

    // Unmount -> blocks click.
    rerender({ text: original, disabled: false, saving: false, draftKey: 'w1:d1' });
    unmount();
    fireEvent.click(screen.getByRole('button', { name: 'Name this shot' }));
    expect(onPromoteShot).not.toHaveBeenCalled();
    toastView.unmount();
    toastError.mockReset();
  });

  it('fences Open in Script recovery toasts for shifted positional targets and missing named targets', async () => {
    const { filmOpenScriptRecoveryAction } = await import('./filmRecoveryToast.jsx');
    const original = 'INT. FIRST\n\nFirst.\n\nINT. SECOND\n\nOriginal target.';
    const bodyRef = { current: original };
    const onOpenScript = vi.fn();

    const { result, rerender } = renderHook(
      (props) => {
        const plan = filmScript(props.text);
        return useFilmShotLength({
          bodyRef,
          plan,
          shot: plan.scenes.find((item) => item.sceneId === props.sceneId),
          stableIds: stableFilmShotIds(plan.scenes),
          disabled: false,
          saving: props.saving,
          draftKey: 'w1:d1',
          preview: vi.fn(),
          onReplaceBody: vi.fn(),
          onPromoteShot: vi.fn(),
          onOpenScript,
        });
      },
      { initialProps: { text: original, sceneId: 'auto-2', saving: true } },
    );

    // saving=true forces Open in Script fallback for provisional auto-2.
    result.current.onChange(5);
    const [renderPositionalToast] = toastError.mock.calls[0];
    const positionalView = render(renderPositionalToast({ id: 'len-open-pos' }));

    // Inserting a preceding scene shifts auto-2 onto "First."; old toast must NOT navigate to unrelated auto-2.
    bodyRef.current = `INT. ZERO\n\nZero.\n\n${original}`;
    fireEvent.click(screen.getByRole('button', { name: 'Open in Script' }));
    expect(onOpenScript).not.toHaveBeenCalled();

    // Unchanged body allows navigating to auto-2.
    bodyRef.current = original;
    fireEvent.click(screen.getByRole('button', { name: 'Open in Script' }));
    expect(onOpenScript).toHaveBeenCalledWith('auto-2');
    positionalView.unmount();

    // Named target: safe iff still present in live body.
    onOpenScript.mockClear();
    toastError.mockClear();
    bodyRef.current = body;
    rerender({ text: body, sceneId: 'a', saving: false });
    result.current.onChange(9999);
    const [renderNamedToast] = toastError.mock.calls[0];
    const namedView = render(renderNamedToast({ id: 'len-open-named' }));

    bodyRef.current = `[[SHOT intro 3s]]\nZero.\n\n${body}`;
    fireEvent.click(screen.getByRole('button', { name: 'Open in Script' }));
    expect(onOpenScript).toHaveBeenCalledWith('a');

    onOpenScript.mockClear();
    bodyRef.current = '[[SHOT b 6s]]\nTwo.';
    fireEvent.click(screen.getByRole('button', { name: 'Open in Script' }));
    expect(onOpenScript).not.toHaveBeenCalled();
    namedView.unmount();

    // Stale async body with positional target falls back to generic Open Script (undefined target).
    onOpenScript.mockClear();
    const staleAsyncAction = filmOpenScriptRecoveryAction({
      targetId: 'auto-2',
      snapshotBody: `INT. ZERO\n\nZero.\n\n${original}`,
      expectedBody: original,
      getBody: () => `INT. ZERO\n\nZero.\n\n${original}`,
      isCurrentContext: () => true,
      onOpenScript,
    });
    expect(staleAsyncAction.label).toBe('Open Script');
    staleAsyncAction.onClick();
    expect(onOpenScript).toHaveBeenCalledWith(undefined);
  });
});
