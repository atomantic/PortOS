import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import AudioDeck from './AudioDeck';

const rect = () => ({ left: 0, top: 0, width: 200, height: 28, right: 200, bottom: 28, x: 0, y: 0, toJSON() { return {}; } });

function stubAudio() {
  const made = [];
  function FakeAudio(url) {
    const listeners = {};
    const audio = {
      src: url,
      paused: true,
      ended: false,
      currentTime: 0,
      addEventListener: (name, fn) => { listeners[name] = fn; },
      removeAttribute: vi.fn(),
      play: vi.fn(() => {
        audio.paused = false;
        listeners.play?.();
        return Promise.resolve();
      }),
      pause: vi.fn(() => {
        audio.paused = true;
        listeners.pause?.();
      }),
    };
    made.push(audio);
    return audio;
  }
  vi.stubGlobal('Audio', FakeAudio);
  const analyser = { connect: vi.fn(), fftSize: 0, frequencyBinCount: 4, getByteFrequencyData: vi.fn() };
  const source = { connect: vi.fn() };
  function FakeContext() {
    return {
      destination: {},
      createAnalyser: () => analyser,
      createMediaElementSource: vi.fn(() => source),
      decodeAudioData: async () => ({
        duration: 8, length: 4, numberOfChannels: 1, getChannelData: () => Float32Array.from([0.5, -0.5, 0.25, 0]),
      }),
      resume: vi.fn(),
      close: vi.fn(),
    };
  }
  vi.stubGlobal('AudioContext', FakeContext);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
  return { made, source, analyser };
}

describe('<AudioDeck>', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('plays, pauses, seeks and stops a rendered file and shows its waveform lane in seconds', async () => {
    const { made, source, analyser } = stubAudio();
    await act(async () => { render(<AudioDeck url="/api/example/audio" label="Example preview" />); });
    expect(screen.getByRole('group', { name: 'Example preview' })).toBeTruthy();
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/example/audio', { signal: expect.any(AbortSignal) });
    expect(screen.getByLabelText('Song length')).toHaveTextContent('0:08');
    expect(screen.getByLabelText('Bar count')).toHaveTextContent('—');
    const lane = screen.getByRole('slider', { name: 'mix lane' });

    const audio = made[0];
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play' })); });
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(source.connect).toHaveBeenCalledWith(analyser);
    lane.getBoundingClientRect = rect;
    fireEvent.click(lane, { clientX: 100, clientY: 4 });
    expect(audio.currentTime).toBe(4);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause' })); });
    expect(audio.pause).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })); });
    expect(audio.currentTime).toBe(0);
  });

  it('still plays when the file cannot be decoded for a picture', async () => {
    const { made } = stubAudio();
    globalThis.fetch.mockResolvedValue({ ok: false, status: 404 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await act(async () => { render(<AudioDeck url="/api/example/audio" label="Example preview" />); });
    expect(screen.getByText('Play the song to see its tracks.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play' })); });
    expect(made[0].play).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});
