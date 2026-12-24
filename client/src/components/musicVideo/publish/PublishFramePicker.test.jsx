import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import PublishFramePicker from './PublishFramePicker.jsx';
import { frameTime } from '../FrameStepper.jsx';
import { coverArtSources } from './CoverArtPanel.jsx';
import { thumbnailSources } from './YoutubeThumbnailPanel.jsx';

const getSource = vi.fn();
vi.mock('../../../services/apiMusicVideo.js', () => ({ getMusicVideoPublishFrameSource: (...args) => getSource(...args) }));

beforeEach(() => { vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {}); });
afterEach(() => { getSource.mockReset(); vi.restoreAllMocks(); });

async function openPicker(project, publishKit) {
  const view = render(<PublishFramePicker project={project} publishKit={publishKit} cardId="cover" />);
  const details = view.container.querySelector('details');
  // jsdom dispatches `toggle` itself, asynchronously, once `open` is set.
  await act(async () => { details.open = true; await new Promise((resolve) => setTimeout(resolve, 0)); });
  return view;
}

async function loadVideo(duration) {
  const video = await screen.findByLabelText('Frame preview');
  Object.defineProperty(video, 'duration', { configurable: true, value: duration });
  fireEvent.loadedMetadata(video);
  return video;
}

describe('publish frame picker', () => {
  it('steps the final video one frame at the video frame rate and captures that time, listing persisted captures in both lists', async () => {
    const project = { id: 'mv-example', renderHistoryId: 'final', publishKit: { frames: ['chosen.png'], thumbnails: ['auto.jpg'] } };
    getSource.mockResolvedValue({ kind: 'final', src: '/final.mp4', fps: 30, durationSec: 20 });
    const captureFrame = vi.fn();
    await openPicker(project, { captureFrame });
    expect(getSource).toHaveBeenCalledWith('mv-example', null, { silent: true });
    const video = await loadVideo(20);
    fireEvent.keyDown(video, { key: 'ArrowRight' });
    expect(video.currentTime).toBeCloseTo(frameTime(1, 30), 6);
    fireEvent.keyDown(video, { key: 'ArrowRight' });
    fireEvent.keyDown(video, { key: 'ArrowLeft' });
    expect(video.currentTime).toBeCloseTo(frameTime(1, 30), 6);
    fireEvent.keyDown(video, { key: 'ArrowRight', shiftKey: true });
    expect(video.currentTime).toBeCloseTo(frameTime(31, 30), 6);
    expect(screen.getByRole('spinbutton', { name: 'Frame' }).value).toBe('31');
    fireEvent.click(screen.getByRole('button', { name: 'Use this frame' }));
    expect(captureFrame).toHaveBeenCalledWith(frameTime(31, 30), null);
    for (const sources of [coverArtSources(project), thumbnailSources(project)]) {
      expect(sources[0]).toMatchObject({ kind: 'thumbnail', filename: 'chosen.png', src: '/data/video-thumbnails/chosen.png' });
    }
  });

  it('previews a mirrored shot flipped as the render shows it', async () => {
    const project = { id: 'mv-example', scenes: [{ sceneId: 'scene-a', sectionLabel: 'Verse', videoHistoryId: 'clip-a', mirror: true }] };
    getSource.mockResolvedValue({ kind: 'clip', src: '/data/videos/a.mp4', fps: 24, durationSec: 3, mirrored: true });
    await openPicker(project, { captureFrame: vi.fn() });
    expect((await loadVideo(3)).style.transform).toBe('scaleX(-1)');
  });

  it('offers a shot clip before any final exists and captures from that shot', async () => {
    const project = { id: 'mv-example', scenes: [{ sceneId: 'scene-a', sectionLabel: 'Verse', videoHistoryId: 'clip-a' }, { sceneId: 'scene-b', referenceImageId: 'still-b.png' }, { sceneId: 'scene-c' }] };
    getSource.mockResolvedValue({ kind: 'clip', src: '/data/videos/a.mp4', fps: 24, durationSec: 3 });
    const captureFrame = vi.fn();
    await openPicker(project, { captureFrame });
    const options = [...screen.getByLabelText('Frame source').options].map((o) => o.textContent);
    expect(options).toEqual(['Shot 1 · Verse', 'Shot 2 (still)']);
    expect(getSource).toHaveBeenCalledWith('mv-example', 'scene-a', { silent: true });
    const video = await loadVideo(3);
    fireEvent.keyDown(video, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: 'Use this frame' }));
    expect(captureFrame).toHaveBeenCalledWith(frameTime(1, 24), 'scene-a');
  });

  it('shows a shot still with no frame stepper and captures it', async () => {
    const project = { id: 'mv-example', scenes: [{ sceneId: 'scene-b', referenceImageId: 'still-b.png' }] };
    getSource.mockResolvedValue({ kind: 'still', src: '/data/images/still-b.png', fps: null, durationSec: null });
    const captureFrame = vi.fn();
    await openPicker(project, { captureFrame });
    expect((await screen.findByAltText('Shot still')).getAttribute('src')).toBe('/data/images/still-b.png');
    expect(screen.queryByRole('spinbutton', { name: 'Frame' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use this still' }));
    expect(captureFrame).toHaveBeenCalledWith(0, 'scene-b');
  });

  it('switches to the final video once the project has one, and reports a source that cannot load', async () => {
    getSource.mockRejectedValue(new Error('The final render file is missing'));
    const project = { id: 'mv-example', renderHistoryId: 'final', scenes: [{ sceneId: 'scene-a', videoHistoryId: 'clip-a' }] };
    await openPicker(project, { captureFrame: vi.fn() });
    expect((await screen.findByRole('alert')).textContent).toBe('The final render file is missing');
    expect(screen.getByRole('button', { name: 'Use this frame' }).disabled).toBe(true);
    getSource.mockResolvedValue({ kind: 'clip', src: '/clip.mp4', fps: 24, durationSec: 3 });
    fireEvent.change(screen.getByLabelText('Frame source'), { target: { value: 'scene-a' } });
    await waitFor(() => expect(getSource).toHaveBeenLastCalledWith('mv-example', 'scene-a', { silent: true }));
  });

  it('renders nothing without a final or a shot with media', () => {
    const { container } = render(<PublishFramePicker project={{ id: 'mv-example', scenes: [{ sceneId: 'scene-c' }] }} publishKit={{}} cardId="cover" />);
    expect(container.firstChild).toBeNull();
  });
});
