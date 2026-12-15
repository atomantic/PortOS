import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import useAudioDeck from './useAudioDeck';

beforeEach(() => {
  vi.stubGlobal('Audio', function () {
    return Object.assign(document.createElement('audio'), { pause: vi.fn() });
  });
});

afterEach(() => vi.unstubAllGlobals());

it('aborts stale waveform fetches and skips context creation even if they resolve', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const fetchAudio = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  vi.stubGlobal('fetch', fetchAudio);
  const AudioContextCtor = vi.fn(function () {});
  const { rerender, unmount } = renderHook(url => useAudioDeck(url, { AudioContextCtor }), { initialProps: '/first.wav' });

  rerender('/second.wav');
  expect(fetchAudio.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => first.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }));
  expect(AudioContextCtor).not.toHaveBeenCalled();

  unmount();
  expect(fetchAudio.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => second.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }));
  expect(AudioContextCtor).not.toHaveBeenCalled();
});

it('closes the decoding context at URL change and leaves the new waveform in place', async () => {
  const first = Promise.withResolvers();
  const closeFirst = vi.fn();
  const closeSecond = vi.fn();
  const buffer = { duration: 2, length: 0, numberOfChannels: 0 };
  const decodeFirst = vi.fn(() => first.promise);
  const AudioContextCtor = vi.fn(function () {})
    .mockImplementationOnce(function () { return { decodeAudioData: decodeFirst, close: closeFirst }; })
    .mockImplementationOnce(function () { return { decodeAudioData: async () => buffer, close: closeSecond }; });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) })));

  const { result, rerender, unmount } = renderHook(url => useAudioDeck(url, { AudioContextCtor }), { initialProps: '/first.wav' });
  await waitFor(() => expect(decodeFirst).toHaveBeenCalledOnce());
  rerender('/second.wav');
  expect(closeFirst).toHaveBeenCalledOnce();
  await waitFor(() => expect(result.current.timeline?.seconds).toBe(2));
  await act(async () => first.resolve({ ...buffer, duration: 1 }));
  expect(result.current.timeline.seconds).toBe(2);
  expect(closeSecond).not.toHaveBeenCalled();
  unmount();
  expect(closeSecond).toHaveBeenCalledOnce();
});
