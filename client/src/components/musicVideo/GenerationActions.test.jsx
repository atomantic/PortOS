import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { videoBatchPreview } from '../../lib/musicVideoBatchPlan.js';
import { priceMusicVideoFrames } from '../../services/apiMusicVideo.js';
import { GenerationActions } from './ProjectActionGroups.jsx';

vi.mock('../../services/apiMusicVideo.js', async (importOriginal) => ({ ...await importOriginal(), priceMusicVideoFrames: vi.fn() }));
beforeEach(() => { priceMusicVideoFrames.mockReset().mockResolvedValue({ service: null, costUsd: 0, unpriced: 0 }); });

const scene = (order, extra = {}) => ({ sceneId: `s${order}`, order, startSec: order * 5, endSec: order * 5 + 5, prompt: 'p', ...extra });
const setup = ({ scenes, backend = 'fal', pending, collectable = [], renders = null, submittingRenders = 0, genScenes = {}, genVideoScenes = {} } = {}) => {
  const sceneMedia = {
    genScenes, genVideoScenes,
    renders, submittingRenders, setRenders: vi.fn(),
    planMissingFrames: () => scenes.filter((s) => !s.referenceImageId),
    planMissingVideos: () => ({ pending: pending ?? scenes.filter((s) => s.referenceImageId && !s.videoHistoryId), collectable, skipped: 0 }),
    generateMissingFrames: vi.fn(),
    generateMissingVideos: vi.fn(),
  };
  const videoSettings = { settings: { backend }, saving: false, framePinSaving: false, videoBlockedReason: '', audioReactiveSelected: false };
  const { unmount } = render(<GenerationActions project={{ id: 'p', scenes, audioAnalysis: { durationSec: 60 } }} videoSettings={videoSettings} sceneMedia={sceneMedia} />);
  return { ...sceneMedia, unmount };
};

describe('GenerationActions batch confirm (#10153)', () => {
  it('submits nothing on the first click and generates only after the confirm shows count and estimate', () => {
    const media = setup({ scenes: [scene(0, { referenceImageId: 'a.png' }), scene(1, { referenceImageId: 'b.png' })] });
    fireEvent.click(screen.getByRole('button', { name: /^Videos 0\/2/ }));
    expect(media.generateMissingVideos).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Confirm clip batch' }).textContent).toMatch(/Generate 2 draft clips on fal .* est\. \$/);
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(media.generateMissingVideos).toHaveBeenCalledTimes(1);
  });

  it('starts paid frames only after the price from the server is shown (#26829)', async () => {
    let answer;
    priceMusicVideoFrames.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const media = setup({ scenes: [scene(0), scene(1), scene(2, { referenceImageId: 'c.png' })] });
    fireEvent.click(screen.getByRole('button', { name: /^Frames 1\/3/ }));
    expect(priceMusicVideoFrames).toHaveBeenCalledWith('p', ['s0', 's1'], { silent: true });
    expect(screen.getByRole('button', { name: 'Generate' })).toBeDisabled();
    answer({ service: 'fal.ai / Nano Banana 2', costUsd: 0.24, unpriced: 1 });
    expect(await screen.findByText('Generate 2 reference frames on fal.ai / Nano Banana 2 · est. $0.24 (1 unpriced)')).toBeInTheDocument();
    expect(media.generateMissingFrames).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(media.generateMissingFrames).toHaveBeenCalledOnce();
  });

  it('says why the frames have no price and asks again on Retry', async () => {
    priceMusicVideoFrames.mockRejectedValueOnce(new Error('fal.ai Imagegen is disabled'));
    setup({ scenes: [scene(0)] });
    fireEvent.click(screen.getByRole('button', { name: /^Frames/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('fal.ai Imagegen is disabled');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Generate 1 reference frame')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('prices only the new clips and names the paid ones it fetches (#26730)', () => {
    const [paid, fresh] = [scene(0, { referenceImageId: 'a.png' }), scene(1, { referenceImageId: 'b.png' })];
    const media = setup({ scenes: [paid, fresh], pending: [fresh], collectable: [paid] });
    const line = () => screen.getByRole('group', { name: 'Confirm clip batch' }).textContent;
    fireEvent.click(screen.getByRole('button', { name: /^Videos 0\/2/ }));
    const one = videoBatchPreview({ scenes: [fresh], backend: 'fal', videoSettings: { backend: 'fal' } });
    expect(line()).toContain(`${one.text}. 1 clip is already paid for and is fetched at no new charge.`);
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(media.generateMissingVideos).toHaveBeenCalledOnce();
  });

  it('offers only to fetch when every missing clip is paid for', () => {
    const scenes = [scene(0, { referenceImageId: 'a.png' }), scene(1, { referenceImageId: 'b.png' })];
    setup({ scenes, pending: [], collectable: scenes });
    fireEvent.click(screen.getByRole('button', { name: /^Videos 0\/2/ }));
    expect(screen.getByRole('group', { name: 'Confirm clip batch' }).textContent).toMatch(/^2 clips are already paid for and are fetched at no new charge\./);
    expect(screen.getByRole('button', { name: 'Fetch' })).toBeInTheDocument();
  });

  it('enables Videos with a partial set of frames and names the scene still waiting', () => {
    setup({ scenes: [scene(0, { referenceImageId: 'a.png' }), scene(1, { sectionLabel: 'Bridge' })] });
    const videos = screen.getByRole('button', { name: /Videos 0\/2 \(1 waiting for a frame: Bridge\)/ });
    expect(videos.disabled).toBe(false);
  });

  it('offers the missing clips and frames while another shot renders, and nothing once every missing one is in flight', () => {
    const scenes = [scene(0, { referenceImageId: 'a.png' }), scene(1, { referenceImageId: 'b.png' }), scene(2), scene(3)];
    const { unmount } = setup({ scenes, genVideoScenes: { s0: true }, genScenes: { s2: true } });
    expect(screen.getByRole('button', { name: /^Videos/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Frames/ })).toBeEnabled();
    unmount();
    setup({ scenes, genVideoScenes: { s0: true, s1: true }, genScenes: { s2: true, s3: true } });
    expect(screen.getByRole('button', { name: /^Videos/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Frames/ })).toBeDisabled();
  });

  // The background of the plain buttons hid the white label of the primary one in light themes.
  it('gives the button that starts a batch one background', async () => {
    setup({ scenes: [scene(0, { referenceImageId: 'a.png' }), scene(1)] });
    for (const batch of [/^Videos/, /^Frames/]) {
      fireEvent.click(screen.getByRole('button', { name: batch }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Generate' })).toBeEnabled());
      const { classList } = screen.getByRole('button', { name: 'Generate' });
      expect([...classList]).toContain('port-btn-primary');
      expect([...classList]).not.toContain('bg-port-bg');
    }
  });

  it('keeps Videos disabled when no scene has a frame yet', () => {
    setup({ scenes: [scene(0), scene(1)] });
    expect(screen.getByRole('button', { name: /^Videos 0\/2/ }).disabled).toBe(true);
  });

  it('shows the Renders strip from the server list and the kickoff count, and nothing when idle', () => {
    setup({ scenes: [scene(0, { referenceImageId: 'a.png' })], renders: { queued: 3, running: 1, failed: [] }, submittingRenders: 2 });
    expect(screen.getByRole('status', { name: 'Renders' }).textContent).toContain('Renders: Submitting 2… · 3 queued · 1 running');
  });
  it('renders no strip before the list has loaded', () => {
    setup({ scenes: [scene(0, { referenceImageId: 'a.png' })] });
    expect(screen.queryByRole('status', { name: 'Renders' })).toBeNull();
  });
});
