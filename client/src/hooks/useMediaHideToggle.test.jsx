import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useMediaHideToggle } from './useMediaHideToggle';

const api = vi.hoisted(() => ({ setImageHidden: vi.fn(), setVideoHidden: vi.fn() }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }));
vi.mock('../services/apiImageVideo', () => api);
vi.mock('../components/ui/Toast', () => ({ default: toast }));

const video = { kind: 'video', id: 'v1', hidden: false, raw: { id: 'v1' } };

beforeEach(() => {
  vi.resetAllMocks();
  api.setVideoHidden.mockResolvedValue({ ok: true });
});

it('offers Undo for 10 seconds, which reports to the list on screen by then', async () => {
  const before = vi.fn();
  const now = vi.fn();
  const { result, rerender } = renderHook(({ onHidden }) => useMediaHideToggle(onHidden), { initialProps: { onHidden: before } });
  await act(async () => { expect(await result.current(video)).toBe(true); });
  expect(before).toHaveBeenCalledExactlyOnceWith(video, true);
  expect(toast).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({ duration: 10000, label: 'Video hidden' }));

  rerender({ onHidden: now });
  render(toast.mock.lastCall[0]({ id: 't' }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
  expect(api.setVideoHidden.mock.calls.map(([id, hidden]) => [id, hidden])).toEqual([['v1', true], ['v1', false]]);
  expect(now).toHaveBeenCalledExactlyOnceWith(video, false);
  expect(before).toHaveBeenCalledOnce();
});

it('shows the error of a failed Hide or Undo and reports nothing to the list', async () => {
  const onHidden = vi.fn();
  const { result } = renderHook(() => useMediaHideToggle(onHidden));
  api.setVideoHidden.mockRejectedValueOnce(new Error('No disk space'));
  await act(async () => { expect(await result.current(video)).toBe(false); });
  expect(toast.error).toHaveBeenCalledWith('No disk space');
  expect(toast).not.toHaveBeenCalled();

  await act(async () => { await result.current(video); });
  api.setVideoHidden.mockRejectedValueOnce(new Error('Offline'));
  render(toast.mock.lastCall[0]({ id: 't' }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
  expect(toast.error).toHaveBeenLastCalledWith('Offline');
  expect(onHidden).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
});
