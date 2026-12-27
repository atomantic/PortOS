import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

const idleStreams = [];
const speechStreams = [];
let prepare;
vi.mock('../../services/apiVoiceAvatar', () => ({
  streamVoiceAvatar: (_wav, { signal, onFrame }) => new Promise((resolve, reject) => {
    speechStreams.push({ signal, onFrame, resolve, reject });
    signal.addEventListener('abort', resolve, { once: true });
  }),
  // Each idle request stays open until aborted, like a long neural idle chunk.
  streamVoiceAvatarIdle: vi.fn(({ stage, signal, onFrame }) => new Promise((resolve) => {
    idleStreams.push({ stage, signal, onFrame });
    signal.addEventListener('abort', resolve, { once: true });
  })),
}));
vi.mock('../../services/voiceClient', () => ({
  bindVoiceOutputVisualizer: (callback) => {
    prepare = callback;
    return () => { prepare = undefined; };
  },
}));

import VoiceCallGenerativePortrait from './VoiceCallGenerativePortrait';
import { streamVoiceAvatarIdle } from '../../services/apiVoiceAvatar';

const drawImage = vi.fn();
const originals = {};

beforeEach(() => {
  idleStreams.length = 0;
  speechStreams.length = 0;
  drawImage.mockClear();
  streamVoiceAvatarIdle.mockClear();
  originals.getContext = HTMLCanvasElement.prototype.getContext;
  originals.Image = globalThis.Image;
  HTMLCanvasElement.prototype.getContext = () => ({ drawImage });
  globalThis.Image = class { decode() { return Promise.resolve(); } };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  HTMLCanvasElement.prototype.getContext = originals.getContext;
  globalThis.Image = originals.Image;
});

describe('VoiceCallGenerativePortrait', () => {
  it('requests the cover and thumbnail derivatives before the original avatar', () => {
    const images = [];
    vi.stubGlobal('Image', vi.fn(function ImageMock() { images.push(this); }));
    render(<VoiceCallGenerativePortrait connecting avatarFilename="alba.png" />);
    expect(screen.getByRole('img', { name: 'Channel avatar portrait' })).toHaveAttribute('src', '/data/image-covers/alba.webp');
    expect(images.map((image) => image.src)).toContain('/data/image-thumbnails/alba.webp');
    expect(images.map((image) => image.src)).not.toContain('/data/images/alba.png');
    vi.unstubAllGlobals();
  });

  it('stops neural idle while thinking, loops recent frames, and resumes after', async () => {
    const { rerender } = render(<VoiceCallGenerativePortrait running stage="listening" />);
    await waitFor(() => expect(idleStreams).toHaveLength(1));
    const listening = idleStreams[0];
    expect(listening.stage).toBe('listening');
    for (const jpeg of ['a', 'b', 'c']) listening.onFrame({ jpeg });
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(3));

    rerender(<VoiceCallGenerativePortrait running stage="thinking" />);
    // The open idle request is cancelled so the worker stops rendering, and no new one starts.
    expect(listening.signal.aborted).toBe(true);
    // The canvas keeps moving by replaying the frames it already painted.
    await waitFor(() => expect(drawImage.mock.calls.length).toBeGreaterThan(6));
    expect(streamVoiceAvatarIdle).toHaveBeenCalledTimes(1);

    rerender(<VoiceCallGenerativePortrait running stage="idle" />);
    await waitFor(() => expect(idleStreams).toHaveLength(2));
    expect(idleStreams[1].stage).toBe('idle');
  });

  it('drops blurred frames from the prior anchor instead of replaying them while thinking', async () => {
    const { rerender } = render(<VoiceCallGenerativePortrait running stage="listening" />);
    await waitFor(() => expect(idleStreams).toHaveLength(1));
    const stream = idleStreams[0];
    stream.onFrame({ jpeg: 'old1', idleEpoch: 1 });
    stream.onFrame({ jpeg: 'old2', idleEpoch: 1 });
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(2));
    stream.onFrame({ jpeg: 'transition-from-old', idleEpoch: 2, idleAnchorTransition: true });
    stream.onFrame({ jpeg: 'fresh1', idleEpoch: 2 });
    stream.onFrame({ jpeg: 'fresh2', idleEpoch: 2 });
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(5));
    drawImage.mockClear();
    rerender(<VoiceCallGenerativePortrait running stage="thinking" />);
    await waitFor(() => expect(drawImage.mock.calls.length).toBeGreaterThan(3));
    expect(drawImage.mock.calls.every(([image]) => image.src.includes('fresh'))).toBe(true);
  });

  it('treats a model load like thinking and never requests idle frames during it', async () => {
    render(<VoiceCallGenerativePortrait running stage="loading" />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(streamVoiceAvatarIdle).not.toHaveBeenCalled();
  });

  describe('queued realtime speech', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    });

    const tick = () => act(async () => { vi.advanceTimersToNextFrame(); });
    const painted = () => drawImage.mock.calls.map(([image]) => image.src.split(',')[1]);

    it('renders WAVs one at a time while painting the preceding segment until the audio handoff', async () => {
      render(<VoiceCallGenerativePortrait running />);
      let time = 0;
      const first = prepare('A');
      await tick();
      expect(idleStreams[0].signal.aborted).toBe(true);
      const a = speechStreams[0];
      a.onFrame({ index: 0, jpeg: 'a0' });
      await first.ready;
      first.start(() => time);
      await tick();

      const second = prepare('B');
      await tick();
      expect(a.signal.aborted).toBe(false);
      expect(speechStreams).toHaveLength(1);
      a.onFrame({ index: 14, jpeg: 'a14' });
      a.resolve();
      await tick();
      const b = speechStreams[1];
      b.onFrame({ index: 0, jpeg: 'b0' });
      await second.ready;
      second.start(() => time - 0.6);
      time = 0.58;
      await tick();
      expect(painted()).toEqual(['a0', 'a14']);
      time = 0.61;
      await tick();
      expect(painted()).toEqual(['a0', 'a14', 'b0']);
      first.stop();
      expect(idleStreams).toHaveLength(1);
      expect(b.signal.aborted).toBe(false);
      second.stop();
      expect(idleStreams).toHaveLength(2);
    });

    it('releases a stalled render when the next audio segment starts after the readiness timeout', async () => {
      render(<VoiceCallGenerativePortrait running />);
      const first = prepare('A');
      await tick();
      const a = speechStreams[0];
      const lateImage = Promise.withResolvers();
      vi.spyOn(Image.prototype, 'decode').mockReturnValueOnce(lateImage.promise);
      a.onFrame({ index: 0, jpeg: 'a0' });
      first.start(() => 0);
      await tick();
      const second = prepare('B');
      let clock = -0.1;
      // The transport starts its playback clock even when ready is still pending.
      second.start(() => clock);
      await tick();
      expect(a.signal.aborted).toBe(false);
      clock = 0;
      await tick();
      expect(a.signal.aborted).toBe(true);
      speechStreams[1].onFrame({ index: 0, jpeg: 'b0' });
      await tick();
      lateImage.resolve();
      await tick();
      expect(painted()).toEqual(['b0']);
      second.stop();
    });

    it('recovers after a failed stream and shows its warning only during the affected audio', async () => {
      render(<VoiceCallGenerativePortrait running />);
      const first = prepare('A');
      const second = prepare('B');
      await tick();
      speechStreams[0].reject(new Error('Unavailable'));
      await first.ready;
      await tick();
      speechStreams[1].onFrame({ index: 0, jpeg: 'b0' });
      await second.ready;
      expect(screen.queryByRole('status')).toBeNull();
      act(() => first.start(() => 0));
      expect(screen.getByRole('status')).toHaveTextContent('No avatar frames arrived');
      act(() => second.start(() => 0));
      await tick();
      expect(screen.queryByRole('status')).toBeNull();
      expect(painted()).toEqual(['b0']);
      second.stop();
    });

    it.each(['interrupt', 'reduced motion', 'unmount'])('cancels pending and active clips on %s', async (reason) => {
      const motion = Object.assign(new EventTarget(), { matches: false });
      vi.spyOn(window, 'matchMedia').mockReturnValue(motion);
      const { unmount } = render(<VoiceCallGenerativePortrait running />);
      const first = prepare('A');
      await tick();
      const second = prepare('B');
      if (reason === 'interrupt') {
        first.stop();
        second.stop();
      } else if (reason === 'reduced motion') {
        motion.matches = true;
        motion.dispatchEvent(new Event('change'));
      } else {
        unmount();
      }
      await Promise.all([first.ready, second.ready]);
      await tick();
      expect(speechStreams).toHaveLength(1);
      expect(speechStreams[0].signal.aborted).toBe(true);
      expect(idleStreams).toHaveLength(reason === 'interrupt' ? 2 : 1);
      expect(drawImage).not.toHaveBeenCalled();
    });
  });
});
