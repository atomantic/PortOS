import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const getVideoErasePlan = vi.fn();
const eraseVideo = vi.fn();

vi.mock('../../services/apiImageVideo', () => ({
  getVideoErasePlan,
  eraseVideo,
}));

const { default: VideoEraseDrawer } = await import('./VideoEraseDrawer.jsx');

const SAMPLE_ITEM = {
  id: '00000000-0000-4000-8000-000000000001',
  filename: 'clip.mp4',
  fps: 24,
  width: 1264,
  height: 720,
};

const READY_PLAN = {
  method: 'fal-void',
  falModelId: 'fal-ai/void-video-inpainting',
  source: { width: 1264, height: 720, fps: 24, frameCount: 145, durationSec: 6.04 },
  segment: { startSec: 0, endSec: 6.04, durationSec: 6.04, startFrame: 0, frameCount: 145, totalFrames: 145, isPartial: false },
  estimatedCostUsd: 0.15,
  ready: true,
  blocker: null,
};

describe('VideoEraseDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getVideoErasePlan.mockResolvedValue({ plan: READY_PLAN });
    eraseVideo.mockResolvedValue({ ok: true, job: { id: 'job-erase-1', status: 'queued' } });
  });

  it('loads the erase plan, requires a target, and submits VOID auto-mask erase', async () => {
    const onQueued = vi.fn();
    const onClose = vi.fn();
    render(
      <VideoEraseDrawer
        item={SAMPLE_ITEM}
        musicVideo={{ projectId: 'mv-example', sceneId: 's1' }}
        onQueued={onQueued}
        onClose={onClose}
      />,
    );

    const submit = await screen.findByRole('button', { name: 'Start VOID erase' });
    await waitFor(() => expect(getVideoErasePlan).toHaveBeenCalled());
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Object to erase \(SAM-3 auto-mask/i), {
      target: { value: 'boom mic entering top edge' },
    });
    expect(submit).toBeEnabled();

    fireEvent.click(submit);
    await waitFor(() => expect(eraseVideo).toHaveBeenCalledWith(SAMPLE_ITEM.id, expect.objectContaining({
      method: 'fal-void',
      maskPrompt: 'boom mic entering top edge',
      musicVideoProjectId: 'mv-example',
      sceneId: 's1',
      selectOnComplete: false,
    })));
    expect(onQueued).toHaveBeenCalledWith({ id: 'job-erase-1', status: 'queued' });
    expect(onClose).toHaveBeenCalled();
  });

  it('paints, undoes, clears, and submits a natural-size PNG mask', async () => {
    const dataUrl = 'data:image/png;base64,bWFzaw==';
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
    });
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(dataUrl);
    try {
      const { baseElement } = render(<VideoEraseDrawer item={SAMPLE_ITEM} onClose={vi.fn()} />);
      const submit = await screen.findByRole('button', { name: 'Start VOID erase' });
      const video = baseElement.querySelector('video');
      Object.defineProperties(video, {
        videoWidth: { value: SAMPLE_ITEM.width },
        videoHeight: { value: SAMPLE_ITEM.height },
      });
      fireEvent.loadedMetadata(video);

      const canvas = screen.getByLabelText('Paint mask over the object to erase');
      const drawBox = () => {
        fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 0, clientY: 0 });
        fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 1, clientY: 1 });
        fireEvent.pointerUp(canvas, { pointerId: 1 });
      };
      fireEvent.click(screen.getByRole('button', { name: 'Box' }));
      drawBox();
      await waitFor(() => expect(submit).toBeEnabled());
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); });
      expect(submit).toBeDisabled();

      drawBox();
      await waitFor(() => expect(submit).toBeEnabled());
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear' })); });
      expect(submit).toBeDisabled();

      drawBox();
      await waitFor(() => expect(submit).toBeEnabled());
      await act(async () => { fireEvent.click(submit); });

      expect(eraseVideo).toHaveBeenCalledWith(SAMPLE_ITEM.id, expect.objectContaining({ maskDataUrl: dataUrl }));
      expect(encode).toHaveBeenCalledWith('image/png');
      expect(encode.mock.contexts[0]).toMatchObject({ width: SAMPLE_ITEM.width, height: SAMPLE_ITEM.height });
    } finally {
      context.mockRestore();
      encode.mockRestore();
    }
  });

  it('shows blocker and credential link when FAL_KEY is missing', async () => {
    getVideoErasePlan.mockResolvedValue({
      plan: {
        ...READY_PLAN,
        ready: false,
        blocker: {
          status: 400,
          code: 'FAL_NOT_CONFIGURED',
          message: 'Configure FAL_KEY in Settings → Credentials to use fal.ai video object removal.',
        },
      },
    });
    render(<VideoEraseDrawer item={SAMPLE_ITEM} onClose={vi.fn()} />);
    expect(await screen.findByText(/Configure FAL_KEY/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Settings → Credentials/i })).toHaveAttribute('href', '/settings/credentials');
    expect(screen.getByRole('button', { name: 'Start VOID erase' })).toBeDisabled();
  });

  it('switches to Bria Video Eraser and exposes keypoint tools', async () => {
    getVideoErasePlan.mockResolvedValue({
      plan: {
        ...READY_PLAN,
        method: 'fal-bria',
        falModelId: 'bria/bria_video_eraser/erase/prompt',
        estimatedCostUsd: 0.63,
      },
    });
    render(<VideoEraseDrawer item={SAMPLE_ITEM} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Bria Video Eraser/i));
    expect(await screen.findByRole('button', { name: '+ Erase point' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Bria erase' })).toBeInTheDocument();
  });
});
