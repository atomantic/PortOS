import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import useFilmPlayheadFrame, { capturePlayheadFrame, usePlayheadScene } from './useFilmPlayheadFrame.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockCanvas2d({ dataUrl = 'data:image/jpeg;base64,FRAME', throwOnExport = false } = {}) {
  const drawImage = vi.fn();
  const clearRect = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, clearRect });
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => {
    if (throwOnExport) throw new Error('SecurityError: tainted canvas');
    return dataUrl;
  });
  return { drawImage, clearRect };
}

describe('capturePlayheadFrame', () => {
  it('captures a ready visible video frame at aspect-preserving thumbnail size', () => {
    const { drawImage } = mockCanvas2d({ dataUrl: 'data:image/jpeg;base64,VIDFRAME' });
    const container = document.createElement('div');
    const figure = document.createElement('figure');
    figure.setAttribute('data-preview-picture', '');
    const hiddenVideo = document.createElement('video');
    hiddenVideo.setAttribute('aria-hidden', 'true');
    Object.defineProperties(hiddenVideo, {
      readyState: { value: 4, configurable: true },
      videoWidth: { value: 1920, configurable: true },
      videoHeight: { value: 1080, configurable: true },
    });
    const activeVideo = document.createElement('video');
    activeVideo.dataset.ready = 'true';
    Object.defineProperties(activeVideo, {
      readyState: { value: 4, configurable: true },
      videoWidth: { value: 1920, configurable: true },
      videoHeight: { value: 1080, configurable: true },
    });
    figure.append(hiddenVideo, activeVideo);
    container.append(figure);
    document.body.append(container);

    const url = capturePlayheadFrame(container);
    expect(url).toBe('data:image/jpeg;base64,VIDFRAME');
    expect(drawImage).toHaveBeenCalledWith(activeVideo, 0, 0, 360, 203);
    container.remove();
  });

  it('prefers the composed document template canvas and skips glitch/wipe overlays', () => {
    const { drawImage } = mockCanvas2d({ dataUrl: 'data:image/jpeg;base64,DOCCANVAS' });
    const figure = document.createElement('figure');
    figure.setAttribute('data-preview-picture', '');
    const glitch = document.createElement('canvas');
    glitch.dataset.testid = 'animatic-glitch';
    glitch.width = 640;
    glitch.height = 360;
    const docCanvas = document.createElement('canvas');
    docCanvas.dataset.testid = 'document-template-canvas';
    docCanvas.width = 1280;
    docCanvas.height = 720;
    figure.append(glitch, docCanvas);
    document.body.append(figure);

    expect(capturePlayheadFrame(figure)).toBe('data:image/jpeg;base64,DOCCANVAS');
    expect(drawImage).toHaveBeenCalledWith(docCanvas, 0, 0, 360, 203);
    figure.remove();
  });

  it('returns the displayed image src directly without canvas re-encoding and falls back cleanly on tainted canvas', () => {
    const figure = document.createElement('figure');
    figure.setAttribute('data-preview-picture', '');
    const img = document.createElement('img');
    img.setAttribute('src', '/data/images/shot-1.png');
    img.dataset.shown = 'true';
    figure.append(img);
    document.body.append(figure);

    expect(capturePlayheadFrame(figure)).toBe('/data/images/shot-1.png');

    mockCanvas2d({ throwOnExport: true });
    const video = document.createElement('video');
    video.dataset.ready = 'true';
    Object.defineProperties(video, {
      readyState: { value: 4, configurable: true },
      videoWidth: { value: 1280, configurable: true },
      videoHeight: { value: 720, configurable: true },
    });
    figure.prepend(video);
    // Tainted video canvas falls back to the loaded still img inside the same figure.
    expect(capturePlayheadFrame(figure)).toBe('/data/images/shot-1.png');
    figure.remove();
  });
});

describe('useFilmPlayheadFrame and usePlayheadScene', () => {
  it('updates captured frame on seeked media events and falls back when inactive or unavailable', async () => {
    vi.useFakeTimers();
    try {
      let frameTag = 'F1';
      const drawImage = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, clearRect: vi.fn() });
      vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => `data:image/jpeg;base64,${frameTag}`);

      const container = document.createElement('div');
      const video = document.createElement('video');
      video.setAttribute('data-preview-picture', '');
      Object.defineProperties(video, {
        readyState: { value: 4, configurable: true },
        videoWidth: { value: 1280, configurable: true },
        videoHeight: { value: 720, configurable: true },
      });
      container.append(video);
      document.body.append(container);

      function Harness({ active }) {
        const frame = useFilmPlayheadFrame({ container, fallbackSrc: '/data/images/fallback.png', active });
        return <output data-testid="frame">{frame}</output>;
      }

      const { rerender } = render(<Harness active />);
      expect(screen.getByTestId('frame')).toHaveTextContent('data:image/jpeg;base64,F1');

      frameTag = 'F2';
      act(() => {
        fireEvent(video, new Event('seeked'));
        vi.advanceTimersByTime(32);
      });
      expect(screen.getByTestId('frame')).toHaveTextContent('data:image/jpeg;base64,F2');

      rerender(<Harness active={false} />);
      expect(screen.getByTestId('frame')).toHaveTextContent('/data/images/fallback.png');
      container.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks the shot at the playhead clock and updates when crossing a cut', () => {
    vi.useFakeTimers();
    try {
      const clock = { t: 1.5, playing: false };
      const scenes = [
        { sceneId: 's1', order: 0, startSec: 0, endSec: 4 },
        { sceneId: 's2', order: 1, startSec: 4, endSec: 10 },
      ];
      function SceneProbe() {
        const hit = usePlayheadScene(scenes, () => clock, 's1', true);
        return <output data-testid="shot">{hit ? `${hit.number}:${hit.scene.sceneId}` : 'none'}</output>;
      }
      render(<SceneProbe />);
      expect(screen.getByTestId('shot')).toHaveTextContent('1:s1');

      act(() => {
        clock.t = 6.2;
        vi.advanceTimersByTime(32);
      });
      expect(screen.getByTestId('shot')).toHaveTextContent('2:s2');
    } finally {
      vi.useRealTimers();
    }
  });
});
