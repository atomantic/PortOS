// @vitest-environment happy-dom
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VideoMaskPainter from './VideoMaskPainter.jsx';

function loadVideo(container, w = 540, h = 960) {
  const video = container.querySelector('video');
  Object.defineProperty(video, 'videoWidth', { value: w, configurable: true });
  Object.defineProperty(video, 'videoHeight', { value: h, configurable: true });
  Object.defineProperty(video, 'duration', { value: 4, configurable: true });
  fireEvent.loadedMetadata(video);
  return video;
}

function paintRect(canvas) {
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 270, height: 480, right: 270, bottom: 480 });
  fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 10, clientY: 10 });
}

describe('VideoMaskPainter', () => {
  beforeEach(() => {
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
      fill: vi.fn(), stroke: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
    }));
  });
  afterEach(() => vi.restoreAllMocks());

  it('shrink-wraps the video and canvas so their boxes match the rendered frame', () => {
    const { container } = render(<VideoMaskPainter videoSrc="/a.mp4" />);
    loadVideo(container);
    const video = container.querySelector('video');
    const canvas = container.querySelector('canvas');
    const wrapper = video.parentElement;
    expect(wrapper.className).toContain('relative');
    expect(wrapper.className).toContain('inline-block');
    expect(wrapper.className).toContain('max-w-full');
    expect(canvas.parentElement).toBe(wrapper);
    expect(wrapper.parentElement.className).toContain('flex justify-center');
    expect(video.className).not.toContain('object-contain');
    expect(video.classList.contains('w-full')).toBe(false);
    expect(video.className).toContain('w-auto');
  });

  it('clears dims, shapes and keypoints when videoSrc changes without remounting', () => {
    const onMask = vi.fn();
    const onKeypoints = vi.fn();
    const { container, rerender } = render(
      <VideoMaskPainter videoSrc="/a.mp4" allowKeypoints onMaskChange={onMask} onKeypointsChange={onKeypoints} />,
    );
    loadVideo(container);
    paintRect(container.querySelector('canvas'));
    fireEvent.click(container.ownerDocument.body.querySelector('button:nth-of-type(3)'));
    paintRect(container.querySelector('canvas'));
    expect(onMask).toHaveBeenLastCalledWith(true);
    expect(onKeypoints.mock.lastCall[0]).toHaveLength(1);

    act(() => {
      rerender(<VideoMaskPainter videoSrc="/b.mp4" allowKeypoints onMaskChange={onMask} onKeypointsChange={onKeypoints} />);
    });
    expect(container.querySelector('canvas')).toBeNull();
    expect(onMask).toHaveBeenLastCalledWith(false);
    expect(onKeypoints.mock.lastCall[0]).toEqual([]);
  });

  it('undoes the last mark with Cmd+Z and keeps the key from the page behind the drawer', () => {
    const onMask = vi.fn();
    const pageUndo = vi.fn();
    window.addEventListener('keydown', pageUndo);
    const { container } = render(<VideoMaskPainter videoSrc="/a.mp4" onMaskChange={onMask} />);
    loadVideo(container);
    paintRect(container.querySelector('canvas'));
    expect(onMask).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(container.querySelector('button'), { key: 'z', metaKey: true });
    expect(onMask).toHaveBeenLastCalledWith(false);
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    window.removeEventListener('keydown', pageUndo);
    expect(pageUndo).not.toHaveBeenCalled();
  });
});
