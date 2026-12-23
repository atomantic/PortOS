import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import VideoTimelineWorkspace from './VideoTimelineWorkspace';

const still = { _key: 'still', type: 'still', assetKind: 'images', assetFile: 'opening.png', durationSec: 2 };
const clip = { _key: 'clip', type: 'clip', clipId: 'clip-1', inSec: 3, outSec: 5, volume: 0.5, fadeInSec: 1 };
const overlay = {
  _key: 'overlay', type: 'image', assetKind: 'images', assetFile: 'caption.png',
  startSec: 2, durationSec: 2, x: 0.1, y: 0.2, width: 0.3, opacity: 0.8, fadeInSec: 1,
};
const bed = {
  _key: 'bed', assetKind: 'music', assetFile: 'score.mp3',
  startSec: 2, offsetSec: 4, durationSec: 1, volume: 0.6,
};
const meta = { filename: 'clip.mp4', numFrames: 144, fps: 24 };
const present = () => false;

function fixture() {
  return {
    visible: true, lanes: { segments: [still, clip], overlays: [overlay], audio: { clipVolume: 0.8, tracks: [bed] } },
    playSegments: [still, clip], playTracks: [bed], total: 4, canvasAspect: 0.75, playheadRef: { current: 0 },
    reportBedDuration: vi.fn(), metaFor: () => meta, selection: null, setSelection: vi.fn(),
    removeFromLane: vi.fn(), updateLanes: vi.fn(), isSegmentMissing: present, isOverlayMissing: present, isBedMissing: present,
  };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

it('scrubs across a still-to-video seam and mixes the overlay and bed at project time', () => {
  const props = fixture();
  const { container } = render(<VideoTimelineWorkspace {...props} />);
  const video = container.querySelector('video');
  const audio = container.querySelector('audio');
  const caption = screen.getByTestId('overlay-preview');
  expect(video.parentElement.querySelector('img[src="/data/images/opening.png"]')).toBeInTheDocument();
  expect(video.parentElement).toHaveStyle({ aspectRatio: '0.75' });
  expect(caption).toHaveStyle({ left: '10%', top: '20%', width: '30%', opacity: '0' });

  const slider = screen.getByRole('slider', { name: 'Playhead position' });
  fireEvent.change(slider, { target: { value: '2' } });
  expect(video.parentElement.querySelector('img[src="/data/images/opening.png"]')).toBeNull();
  expect(video).toHaveAttribute('src', '/data/videos/clip.mp4');
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(3);

  fireEvent.change(slider, { target: { value: '2.5' } });
  expect(props.playheadRef.current).toBe(2.5);
  expect(video.currentTime).toBe(3.5);
  expect(video.volume).toBeCloseTo(0.2);
  expect(screen.getByTestId('fade-scrim')).toHaveStyle({ opacity: '0.5' });
  expect(caption).toHaveStyle({ opacity: '0.4' });
  expect(audio.currentTime).toBe(4.5);
  expect(audio.volume).toBeCloseTo(0.6);

  fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
  expect(video.muted).toBe(true);
  expect(audio.muted).toBe(true);
  fireEvent.change(slider, { target: { value: '3' } });
  expect(audio.volume).toBe(0);
  expect(screen.getByTestId('overlay-preview')).toBe(caption);
});

it('halts playback at the timeline end and clamps the playhead when a trim shortens it', () => {
  const props = fixture();
  const { rerender } = render(<VideoTimelineWorkspace {...props} />);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  const tick = requestFrame.mock.lastCall[0];
  act(() => tick(clock() + 5000));
  expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('4');

  rerender(<VideoTimelineWorkspace {...props} playSegments={[still]} total={2} />);
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('2');
  expect(props.playheadRef.current).toBe(2);
});

it('disables playback and scrubbing without video-lane segments', () => {
  const props = fixture();
  render(<VideoTimelineWorkspace {...props} lanes={{ ...props.lanes, segments: [] }} playSegments={[]} total={0} />);
  expect(screen.getByText('Add clips to start')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toBeDisabled();
});

it('plays a 2x clip at double rate and steps a reversed clip backwards while paused', () => {
  const fast = { _key: 'fast', type: 'clip', clipId: 'clip-1', inSec: 0, outSec: 4, speedFps: 24 };
  const back = { _key: 'back', type: 'clip', clipId: 'clip-1', inSec: 1, outSec: 5, reverse: true };
  const props = { ...fixture(), playSegments: [fast, back], total: 6 };
  const { container } = render(<VideoTimelineWorkspace {...props} />);
  const video = container.querySelector('video');
  const slider = screen.getByRole('slider', { name: 'Playhead position' });

  fireEvent.change(slider, { target: { value: '1.5' } });
  fireEvent.loadedMetadata(video);
  expect(video.playbackRate).toBe(2);
  expect(video.currentTime).toBe(3);

  fireEvent.change(slider, { target: { value: '3' } });
  expect(video.playbackRate).toBe(1);
  expect(video.currentTime).toBeCloseTo(3.999);

  HTMLMediaElement.prototype.play.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(HTMLMediaElement.prototype.play.mock.contexts).not.toContain(video);
});

it('steps a reversed clip backwards during playback without playing the element, mirrored like the export', () => {
  const back = { _key: 'back', type: 'clip', clipId: 'clip-1', inSec: 1, outSec: 5, reverse: true, mirror: true };
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[back]} total={4} />);
  const video = container.querySelector('video');
  expect(video).toHaveClass('-scale-x-100');
  fireEvent.loadedMetadata(video);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  HTMLMediaElement.prototype.play.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  act(() => requestFrame.mock.lastCall[0](clock() + 1000));
  expect(video.currentTime).toBeCloseTo(3.999);
  act(() => requestFrame.mock.lastCall[0](clock() + 2000));
  expect(video.currentTime).toBeCloseTo(2.999);
  expect(HTMLMediaElement.prototype.play.mock.contexts).not.toContain(video);
});

it('does not start a clip whose metadata loads while the playhead is in its held tail', () => {
  const held = { _key: 'held', type: 'clip', clipId: 'clip-1', inSec: 0, outSec: 2, speedFps: 24, holdSec: 3 };
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[held]} total={4} />);
  const video = container.querySelector('video');
  fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: '2' } });
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  HTMLMediaElement.prototype.play.mockClear();
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(2);
  expect(HTMLMediaElement.prototype.play.mock.contexts).not.toContain(video);
});
