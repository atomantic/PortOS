import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { filmScript, stableFilmShotIds } from '../../lib/filmScript.js';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('../ui/Toast', () => ({ default: { error: toastError } }));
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
  beforeEach(() => toastError.mockClear());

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

  it('changes the film length on the last shot, whatever was picked', () => {
    const { result } = mount(body, 'c');
    act(() => result.current.onScope('next'));
    expect(result.current.scope).toBe('film');
    expect(result.current.keepBlocked).toMatch(/last shot/);
  });

  it('explains a shot without its own note, and is absent when the script cannot be edited', () => {
    expect(mount('INT. LAB\n\nHe waits.', 'auto-1').result.current.blocked).toMatch(/\[\[SHOT\]\] note/);
    expect(mount(body, 'a', { disabled: true }).result.current).toBeNull();
  });
});
