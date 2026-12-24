import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import AccessibleVideo from './AccessibleVideo.jsx';

function mockReducedMotion(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set();
  const mql = {
    get matches() { return matches; },
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: vi.fn((event, fn) => { if (event === 'change') listeners.add(fn); }),
    removeEventListener: vi.fn((event, fn) => { if (event === 'change') listeners.delete(fn); }),
  };
  const original = window.matchMedia;
  window.matchMedia = vi.fn(() => mql);
  return {
    setMatches(next) {
      matches = next;
      for (const fn of [...listeners]) fn({ matches: next });
    },
    restore() {
      window.matchMedia = original;
    },
  };
}

describe('AccessibleVideo', () => {
  let motion;
  let playMock;
  let pauseMock;

  beforeEach(() => {
    motion = mockReducedMotion(false);
    playMock = vi.fn(() => Promise.resolve());
    pauseMock = vi.fn();
    HTMLMediaElement.prototype.play = playMock;
    HTMLMediaElement.prototype.pause = pauseMock;
  });

  afterEach(() => {
    motion.restore();
    delete HTMLMediaElement.prototype.play;
    delete HTMLMediaElement.prototype.pause;
  });

  it('suppresses autoPlay on mount when prefers-reduced-motion is active', () => {
    motion.restore();
    motion = mockReducedMotion(true);
    const onPlayingChange = vi.fn();
    const { container } = render(
      <AccessibleVideo src="/clip.mp4" autoPlay loop muted playsInline onPlayingChange={onPlayingChange} />,
    );
    const video = container.querySelector('video');
    expect(video.hasAttribute('autoplay')).toBe(false);
    expect(video.hasAttribute('loop')).toBe(true);
    expect(video.muted).toBe(true);
    expect(video.hasAttribute('playsinline')).toBe(true);
    const toggle = screen.getByRole('button', { name: 'Play preview' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
  });

  it('initializes stopped until a play event fires and calls play on first click when autoplay is blocked', async () => {
    let resolvePlay;
    playMock.mockImplementation(() => new Promise((resolve) => { resolvePlay = resolve; }));
    const onPlayingChange = vi.fn();
    const { container } = render(
      <AccessibleVideo src="/clip.mp4" autoPlay loop muted playsInline onPlayingChange={onPlayingChange} />,
    );
    const video = container.querySelector('video');
    expect(video.hasAttribute('autoplay')).toBe(true);
    // No play event yet (e.g. browser blocked autoplay): toggle must offer Play, not Pause.
    const toggle = screen.getByRole('button', { name: 'Play preview' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);

    // First click must call play(), not pause(), and wait for playback to start.
    fireEvent.click(toggle);
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(pauseMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');

    await act(async () => {
      fireEvent.play(video);
      resolvePlay();
    });
    expect(screen.getByRole('button', { name: 'Pause preview' })).toHaveAttribute('aria-pressed', 'false');
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);
  });

  it('pauses imperatively when prefers-reduced-motion flips on while playing', () => {
    const onPlayingChange = vi.fn();
    const { container } = render(
      <AccessibleVideo src="/clip.mp4" autoPlay loop muted playsInline onPlayingChange={onPlayingChange} />,
    );
    const video = container.querySelector('video');
    fireEvent.play(video);
    expect(screen.getByRole('button', { name: 'Pause preview' })).toHaveAttribute('aria-pressed', 'false');
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);

    act(() => {
      motion.setMatches(true);
    });

    expect(pauseMock).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
  });

  it('ignores stale deferred play() resolution after prefers-reduced-motion flips on', async () => {
    let resolvePlay;
    playMock.mockImplementation(() => new Promise((resolve) => { resolvePlay = resolve; }));
    render(<AccessibleVideo src="/clip.mp4" autoPlay loop muted playsInline />);

    fireEvent.click(screen.getByRole('button', { name: 'Play preview' }));
    expect(playMock).toHaveBeenCalledTimes(1);

    act(() => {
      motion.setMatches(true);
    });
    expect(pauseMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePlay();
    });
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('resets to stopped on src change and media error events', () => {
    const onPlayingChange = vi.fn();
    const { container, rerender } = render(
      <AccessibleVideo src="/clip-1.mp4" autoPlay loop muted playsInline onPlayingChange={onPlayingChange} />,
    );
    const video = container.querySelector('video');
    fireEvent.play(video);
    expect(screen.getByRole('button', { name: 'Pause preview' })).toHaveAttribute('aria-pressed', 'false');

    rerender(
      <AccessibleVideo src="/clip-2.mp4" autoPlay loop muted playsInline onPlayingChange={onPlayingChange} />,
    );
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);

    fireEvent.playing(video);
    expect(screen.getByRole('button', { name: 'Pause preview' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.error(video);
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
  });

  it('renders a keyboard-focusable pause/play toggle that stops propagation and toggles playback', async () => {
    const parentClick = vi.fn();
    const onPlayingChange = vi.fn();
    let resolvePlay;
    playMock.mockImplementation(() => new Promise((resolve) => { resolvePlay = resolve; }));
    const { container } = render(
      <div onClick={parentClick} onKeyDown={parentClick} role="presentation">
        <AccessibleVideo src="/clip.mp4" autoPlay loop muted playsInline onPlayingChange={onPlayingChange} />
      </div>,
    );
    const video = container.querySelector('video');
    fireEvent.play(video);

    const toggle = screen.getByRole('button', { name: 'Pause preview' });
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(toggle.className).toContain('pointer-coarse:min-h-[44px]');
    expect(toggle.className).toContain('pointer-coarse:min-w-[44px]');

    fireEvent.click(toggle);
    expect(pauseMock).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: 'Play preview' }));
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
    await act(async () => {
      resolvePlay();
    });
    expect(screen.getByRole('button', { name: 'Pause preview' })).toHaveAttribute('aria-pressed', 'false');
    expect(onPlayingChange).toHaveBeenLastCalledWith(true);
  });

  it('handles rejected deferred video.play() promises cleanly without unhandled rejection', async () => {
    motion.restore();
    motion = mockReducedMotion(true);
    let rejectPlay;
    playMock.mockImplementation(() => new Promise((_, reject) => { rejectPlay = reject; }));
    render(<AccessibleVideo src="/clip.mp4" autoPlay loop muted playsInline />);

    fireEvent.click(screen.getByRole('button', { name: 'Play preview' }));
    await act(async () => {
      rejectPlay(new DOMException('Playback blocked', 'NotAllowedError'));
    });
    expect(screen.getByRole('button', { name: 'Play preview' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders a bare <video> with no wrapper div when native controls are enabled', () => {
    const ref = createRef();
    const { container } = render(
      <AccessibleVideo ref={ref} src="/clip.mp4" controls autoPlay loop muted playsInline aria-label="Clip" />,
    );
    expect(container.firstChild.tagName).toBe('VIDEO');
    expect(ref.current).toBe(container.firstChild);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('forwards callback refs and applies wrapperClassName and wrapperStyle to the wrapper', () => {
    let node = null;
    const { container } = render(
      <AccessibleVideo
        ref={(el) => { node = el; }}
        src="/clip.mp4"
        autoPlay
        loop
        muted
        playsInline
        wrapperClassName="custom-wrapper"
        wrapperStyle={{ aspectRatio: '16 / 9' }}
      />,
    );
    const wrapper = container.firstChild;
    expect(wrapper.tagName).toBe('DIV');
    expect(wrapper.className).toContain('custom-wrapper');
    expect(wrapper.style.aspectRatio).toBe('16 / 9');
    expect(node).toBe(wrapper.querySelector('video'));
  });
});
