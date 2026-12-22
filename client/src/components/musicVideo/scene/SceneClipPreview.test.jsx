import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';

const api = vi.hoisted(() => ({
  getMusicVideoShotFinalPreview: vi.fn(),
  renderMusicVideoShotFinalPreview: vi.fn(),
}));

vi.mock('../../../services/apiMusicVideo.js', async (actual) => ({
  ...await actual(),
  getMusicVideoShotFinalPreview: api.getMusicVideoShotFinalPreview,
  renderMusicVideoShotFinalPreview: api.renderMusicVideoShotFinalPreview,
}));

const { default: SceneClipPreview } = await import('./SceneClipPreview.jsx');

const baseProject = {
  id: 'mv-1',
  renderHistoryId: 'render-1',
  composition: { mode: 'document' },
};

const baseScene = {
  sceneId: 's-1',
  startSec: 100.38,
  endSec: 102.13,
  videoHistoryId: 'clip-1',
  offsetFrames: 18,
};

function makePlayback() {
  return {
    clipPlayerRef: createRef(),
    clipId: 'clip-1',
    clipSrc: '/data/videos/clip-1.mp4',
    onLoadedMetadata: vi.fn(),
  };
}

describe('SceneClipPreview final-look clip toggle', () => {
  beforeEach(() => {
    api.getMusicVideoShotFinalPreview.mockReset();
    api.renderMusicVideoShotFinalPreview.mockReset();
  });

  it('defaults to the source clip and switches to the cached final-look clip when selected', async () => {
    api.getMusicVideoShotFinalPreview.mockResolvedValue({
      available: true,
      source: 'final-render',
      stale: false,
      staleReasons: [],
      canRender: true,
      name: 'shot-preview-abc.mp4',
      url: '/api/music-video/mv-1/shot-renders/shot-preview-abc.mp4',
      startSec: 100.38,
      endSec: 102.13,
      durationSec: 1.75,
      offsetFrames: 18,
      fps: 24,
    });

    const playback = makePlayback();
    const { container } = render(
      <SceneClipPreview project={baseProject} scene={baseScene} index={42} performance={false} playback={playback} />,
    );

    const sourceVideo = container.querySelector('video');
    expect(sourceVideo.getAttribute('src')).toBe('/data/videos/clip-1.mp4');
    const pauseSpy = vi.spyOn(sourceVideo, 'pause').mockImplementation(() => {});

    fireEvent.click(screen.getByRole('button', { name: /Final look/i }));
    expect(pauseSpy).toHaveBeenCalled();

    const finalVideo = await screen.findByTestId('shot-final-preview-video');
    expect(finalVideo.getAttribute('src')).toBe('/api/music-video/mv-1/shot-renders/shot-preview-abc.mp4');
    expect(screen.getByTestId('shot-final-preview').textContent).toContain('Final render');
    expect(screen.getByTestId('shot-final-preview').textContent).toContain('offset +18f');
  });

  // Uniquely catches the final-look preview flipping a render that already carries the mirror, or ignoring a Mirror toggle.
  it('reloads the final-look clip when Mirror toggles and never flips it again in the player', async () => {
    api.getMusicVideoShotFinalPreview.mockResolvedValue({
      available: true, source: 'final-render', stale: false, staleReasons: [], canRender: true,
      name: 'shot-preview-abc.mp4', url: '/api/music-video/mv-1/shot-renders/shot-preview-abc.mp4',
      startSec: 100.38, endSec: 102.13, durationSec: 1.75, offsetFrames: 18, fps: 24,
    });
    const playback = makePlayback();
    const mirrored = { ...baseScene, mirror: true };
    const { rerender } = render(<SceneClipPreview project={baseProject} scene={baseScene} index={1} performance={false} playback={playback} />);
    fireEvent.click(screen.getByRole('button', { name: /Final look/i }));
    const finalVideo = await screen.findByTestId('shot-final-preview-video');
    await waitFor(() => expect(api.getMusicVideoShotFinalPreview).toHaveBeenCalledTimes(1));
    rerender(<SceneClipPreview project={baseProject} scene={mirrored} index={1} performance={false} playback={playback} />);
    await waitFor(() => expect(api.getMusicVideoShotFinalPreview).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('Scene clip preview video').style.transform).toBe('scaleX(-1)');
    expect(finalVideo.style.transform).toBe('');
    expect(screen.getByTestId('shot-final-preview').style.transform).toBe('');
  });

  it('shows stale state and updates the shot preview on demand', async () => {
    api.getMusicVideoShotFinalPreview.mockResolvedValue({
      available: true,
      source: 'final-render',
      stale: true,
      staleReasons: ['Shot timing or composition layer changed'],
      canRender: true,
      name: 'shot-preview-old.mp4',
      url: '/api/music-video/mv-1/shot-renders/shot-preview-old.mp4',
      startSec: 100.38,
      endSec: 102.13,
      durationSec: 1.75,
      offsetFrames: 0,
      fps: 24,
    });
    api.renderMusicVideoShotFinalPreview.mockResolvedValue({
      available: true,
      source: 'shot-preview',
      stale: false,
      staleReasons: [],
      canRender: true,
      name: 'shot-preview-fresh.mp4',
      url: '/api/music-video/mv-1/shot-renders/shot-preview-fresh.mp4',
      startSec: 100.38,
      endSec: 102.13,
      durationSec: 1.75,
      offsetFrames: 0,
      fps: 24,
    });

    render(
      <SceneClipPreview project={baseProject} scene={baseScene} index={42} performance={false} playback={makePlayback()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Final look/i }));
    await screen.findByTestId('shot-final-preview-stale');

    fireEvent.click(screen.getByRole('button', { name: /Update preview/i }));
    await waitFor(() => {
      expect(screen.getByTestId('shot-final-preview-video').getAttribute('src')).toBe('/api/music-video/mv-1/shot-renders/shot-preview-fresh.mp4');
    });
    expect(screen.queryByTestId('shot-final-preview-stale')).toBeNull();
  });
});

describe('SceneClipPreview frame counter', () => {
  it('shows the source clip frame on the player and follows seeks', () => {
    api.getMusicVideoShotFinalPreview.mockResolvedValue({ available: false });
    const playback = makePlayback();
    render(<SceneClipPreview project={baseProject} scene={baseScene} index={1} performance={false} playback={playback} />);
    expect(screen.getByTestId('clip-frame-counter')).toHaveTextContent('Frame 0');
    const video = screen.getByLabelText('Scene clip preview video');
    Object.defineProperty(video, 'currentTime', { configurable: true, value: 37.5 / 24 });
    fireEvent(video, new Event('seeked'));
    expect(screen.getByTestId('clip-frame-counter')).toHaveTextContent('Frame 37');
  });
});
