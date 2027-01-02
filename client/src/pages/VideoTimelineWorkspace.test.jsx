import { Profiler, StrictMode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import toast from '../components/ui/Toast';
import VideoTimelineWorkspace from './VideoTimelineWorkspace';

vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn() }) }));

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
    playSegments: [still, clip], playTracks: [bed], total: 4, canvasAspect: 0.75, playheadRef: { current: 0 }, playersRef: { current: {} },
    reportBedDuration: vi.fn(), metaFor: () => meta, imageFor: (filename) => ({ filename }), selection: null, setSelection: vi.fn(),
    removeFromLane: vi.fn(), cutSegment: vi.fn(), isSegmentMissing: present, isOverlayMissing: present, isBedMissing: present, bedName: (track) => track.assetFile,
  };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  // jsdom loads no media, and the clock waits for the clip's picture. Every file is loaded unless a test says not.
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The next clip is mounted hidden under the active one.
const activeVideo = (container) => container.querySelector('video:not([aria-hidden])');
// One element that has not loaded yet, until the test raises its `readyState`.
function notLoaded(video) {
  const media = { readyState: 0 };
  Object.defineProperty(video, 'readyState', { configurable: true, get: () => media.readyState });
  return media;
}

it('keeps a prepared voiceover boost in the preview and follows the fade through unity', () => {
  const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  vi.stubGlobal('AudioContext', function Context() {
    this.createGain = () => gain;
    this.createMediaElementSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  });
  try {
    const { container, unmount } = render(<VideoTimelineWorkspace {...fixture()} playTracks={[{ ...bed, volume: 3, fadeOutSec: 0.5 }]} />);
    const slider = screen.getByRole('slider', { name: 'Playhead position' });
    fireEvent.change(slider, { target: { value: '2' } });
    fireEvent.play(container.querySelector('audio'));
    expect(gain.gain.value).toBe(3);
    fireEvent.change(slider, { target: { value: '2.9' } });
    expect(gain.gain.value).toBeCloseTo(0.6);
    unmount();
    expect(gain.disconnect).toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it('scrubs across a still-to-video seam and mixes the overlay and bed at project time', () => {
  const props = fixture();
  const { container } = render(<VideoTimelineWorkspace {...props} />);
  const video = container.querySelector('video');
  const audio = container.querySelector('audio');
  const caption = screen.getByTestId('overlay-preview');
  expect(video.parentElement.querySelector('img[src="/data/images/opening.png"]')).toBeInTheDocument();
  expect(video.closest('.always-dark')).toHaveStyle({ aspectRatio: '0.75' });
  expect(caption).toHaveStyle({ left: '10%', top: '20%', width: '30%', opacity: '0' });
  // An overlay can be wider than the canvas; the base style caps every image at 100%.
  expect(caption).toHaveClass('max-w-none');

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

it('crops the still and mirrored video at their own offsets, then restores the uncropped preview', () => {
  const segments = [
    { ...still, crop: { x: 50, y: 100 } },
    { ...clip, crop: { x: 25, y: 50 }, mirror: true },
    { ...clip, _key: 'fit' },
  ];
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={segments} total={6} />);
  expect(container.querySelector('img[src="/data/images/opening.png"]')).toHaveStyle({ objectFit: 'cover', objectPosition: '50% 100%' });
  const slider = screen.getByRole('slider', { name: 'Playhead position' });
  fireEvent.change(slider, { target: { value: '2' } });
  const video = activeVideo(container);
  expect(video).toHaveStyle({ objectFit: 'cover', objectPosition: '75% 50%', transform: 'scaleX(-1)' });
  expect(screen.getByTestId('overlay-preview').style.objectFit).toBe('');
  fireEvent.change(slider, { target: { value: '4' } });
  expect(activeVideo(container).style.objectFit).toBe('');
  expect(activeVideo(container).style.objectPosition).toBe('');
});

it('moves a crop from a Film cut with the playhead, while parked and during playback (#28325)', () => {
  const segments = [{ ...still, crop: { x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } } }, { ...clip, mirror: true, crop: { x: 50, y: 50, zoom: 2, to: { x: 50, y: 50, zoom: 1 } } }];
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={segments} />);
  const opening = container.querySelector('img[src="/data/images/opening.png"]');
  const slider = screen.getByRole('slider', { name: 'Playhead position' });
  expect(opening.style.transform).toBe('');
  fireEvent.change(slider, { target: { value: '1' } });
  expect(opening.style.transform).toBe('scale(1.5)');
  let frames = [];
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((run) => frames.push(run));
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  now += 500;
  // The picture follows the playhead on the display's next frame at the latest.
  for (let i = 0; i < 2; i += 1) act(() => { const due = frames; frames = []; due.forEach((run) => run(now)); });
  expect(Number(opening.style.transform.slice(6, -1))).toBeCloseTo(1.84375, 3);
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  fireEvent.change(slider, { target: { value: '2' } });
  expect(activeVideo(container).style.transform).toBe('translateX(0%) scaleX(-1) scale(2)');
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

// A lane block is the element around the button that selects it.
const block = (name) => screen.getByRole('button', { name }).parentElement;
const lanesOf = () => screen.getByTestId('playhead').parentElement.parentElement;
const seekTo = (seconds) => fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: String(seconds) } });

it('draws clips, sound, the playhead and the playing mark on one time scale at every zoom', () => {
  const short = { ...still, _key: 'short', assetFile: 'short.png', durationSec: 0.25 };
  const long = { ...still, _key: 'long', assetFile: 'long.png', durationSec: 4 };
  const last = { ...still, _key: 'last', assetFile: 'last.png', durationSec: 2 };
  render(<VideoTimelineWorkspace {...fixture()} playSegments={[short, long, last]} playTracks={[{ ...bed, startSec: 4.25 }]} total={6.25} />);
  seekTo(4.5);
  for (const zoom of [20, 60, 400]) {
    fireEvent.change(screen.getByLabelText('zoom'), { target: { value: String(zoom) } });
    expect(block(/^short\.png/)).toHaveStyle({ left: '0px', width: `${0.25 * zoom}px` });
    expect(block(/^long\.png/)).toHaveStyle({ left: `${0.25 * zoom}px`, width: `${4 * zoom}px` });
    expect(block(/^last\.png/)).toHaveStyle({ left: `${4.25 * zoom}px` });
    expect(block('score.mp3')).toHaveStyle({ left: `${4.25 * zoom}px` });
    expect(screen.getByTestId('playing-clip')).toHaveStyle({ left: `${4.25 * zoom}px`, width: `${2 * zoom}px` });
    expect(screen.getByTestId('playhead')).toHaveStyle({ transform: `translateX(${4.5 * zoom}px)` });
  }
});

it('scrolls the lanes to a seek, and leaves them where the user scrolls while paused', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const long = { ...still, durationSec: 100 };
  const props = { ...fixture(), playSegments: [long], total: 100 };
  const { rerender } = render(<VideoTimelineWorkspace {...props} />);
  seekTo(5);
  expect(lanesOf().scrollLeft).toBe(0);
  seekTo(50);
  expect(lanesOf().scrollLeft).toBe(50 * 60 + 8 - 300);

  // Zooming keeps the line where it is on the screen.
  fireEvent.change(screen.getByLabelText('zoom'), { target: { value: '400' } });
  expect(lanesOf().scrollLeft).toBe(50 * 400 + 8 - 300);

  lanesOf().scrollLeft = 0;
  fireEvent.scroll(lanesOf());
  rerender(<VideoTimelineWorkspace {...props} selection={{ lane: 'audio', key: 'bed' }} />);
  expect(lanesOf().scrollLeft).toBe(0);
});

it('scrolls to a clip that starts at the right edge, where only its first pixels would show', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const first = { ...still, _key: 'first', durationSec: 9.8 };
  const next = { ...still, _key: 'next', assetFile: 'next.png', durationSec: 4 };
  const props = { ...fixture(), playSegments: [first, next], total: 13.8 };
  const { rerender } = render(<VideoTimelineWorkspace {...props} />);
  // The line itself is in view, 4 px from the edge.
  rerender(<VideoTimelineWorkspace {...props} selection={{ lane: 'segment', key: 'next', show: true }} />);
  expect(lanesOf().scrollLeft).toBe(9.8 * 60 + 8 - 300);
});

it('zooms out to the whole cut, which stays in view when its length changes', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const first = { ...still, _key: 'first', assetFile: 'first.png', durationSec: 50 };
  const last = { ...still, _key: 'last', assetFile: 'last.png', durationSec: 150 };
  const props = { ...fixture(), playSegments: [first, last], total: 200 };
  const { rerender } = render(<VideoTimelineWorkspace {...props} />);
  expect(block(/^last\.png/)).toHaveStyle({ left: '3000px', width: '9000px' });

  const zoom = screen.getByLabelText('zoom');
  fireEvent.change(zoom, { target: { value: zoom.min } });
  expect(block(/^last\.png/)).toHaveStyle({ left: '150px', width: '450px' });
  seekTo(100);
  expect(screen.getByTestId('playhead')).toHaveStyle({ transform: 'translateX(300px)' });

  rerender(<VideoTimelineWorkspace {...props} playSegments={[first, { ...last, durationSec: 250 }]} total={300} />);
  expect(block(/^last\.png/)).toHaveStyle({ left: '100px', width: '500px' });
});

it('shows a clip the user picks while paused, and does not jump while the film plays', () => {
  const props = fixture();
  const { rerender } = render(<VideoTimelineWorkspace {...props} />);
  const playhead = screen.getByRole('slider', { name: 'Playhead position' });
  const pick = (key, show = true) => rerender(<VideoTimelineWorkspace {...props} selection={{ lane: 'segment', key, show }} />);
  pick('clip');
  expect(playhead).toHaveValue('2');
  seekTo(3);
  pick('clip');
  expect(playhead).toHaveValue('3');
  // Selected by the editor (a restored clip, a reload), not picked.
  pick('still', false);
  expect(playhead).toHaveValue('3');

  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  pick('still');
  expect(playhead).toHaveValue('3');
  expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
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
  const slider = screen.getByRole('slider', { name: 'Playhead position' });

  fireEvent.change(slider, { target: { value: '1.5' } });
  fireEvent.loadedMetadata(activeVideo(container));
  expect(activeVideo(container).playbackRate).toBe(2);
  expect(activeVideo(container).currentTime).toBe(3);

  fireEvent.change(slider, { target: { value: '3' } });
  const video = activeVideo(container);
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
  expect(video).toHaveStyle({ transform: 'scaleX(-1)' });
  fireEvent.loadedMetadata(video);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  HTMLMediaElement.prototype.play.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  act(() => requestFrame.mock.lastCall[0](clock() + 1000));
  expect(video.currentTime).toBeCloseTo(3.999);
  const seeking = vi.spyOn(video, 'seeking', 'get').mockReturnValue(true);
  act(() => requestFrame.mock.lastCall[0](clock() + 1500));
  expect(video.currentTime).toBeCloseTo(3.999);
  seeking.mockReturnValue(false);
  act(() => requestFrame.mock.lastCall[0](clock() + 2000));
  expect(video.currentTime).toBeCloseTo(2.999);
  expect(HTMLMediaElement.prototype.play.mock.contexts).not.toContain(video);
});

// A clock that advances by the given milliseconds on each animation frame. Frames given together run with no render
// between them.
function fakeFrames() {
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  return (...frames) => act(() => {
    for (const ms of frames) {
      now += ms;
      requestFrame.mock.lastCall[0](now);
    }
  });
}

it('holds the clock, the sound and the outgoing picture until a slow next clip has its first frame', () => {
  const back = { _key: 'back', type: 'clip', clipId: 'clip-2', inSec: 1, outSec: 5, reverse: true };
  const song = { ...bed, startSec: 0, durationSec: 6 };
  const props = { ...fixture(), playSegments: [clip, back], playTracks: [song], lanes: { segments: [clip, back], overlays: [], audio: { clipVolume: 1, tracks: [song] } }, total: 6, metaFor: (id) => ({ ...meta, filename: `${id}.mp4` }) };
  const { container } = render(<VideoTimelineWorkspace {...props} />);
  const [outgoing, incoming] = container.querySelectorAll('video');
  const audio = container.querySelector('audio');
  const loading = notLoaded(incoming);
  incoming.currentTime = 0;
  vi.spyOn(audio, 'paused', 'get').mockReturnValue(false);
  expect(incoming).toHaveAttribute('src', '/data/videos/clip-2.mp4');
  expect(incoming).toHaveClass('invisible');
  expect(incoming.muted).toBe(true);

  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(2100); // Past the cut at 2 s: the clock lands on it.
  HTMLMediaElement.prototype.pause.mockClear();
  step(500);
  step(500);
  expect(props.playheadRef.current).toBe(2);
  expect(HTMLMediaElement.prototype.pause.mock.contexts).toContain(audio);
  expect(outgoing).not.toHaveClass('invisible');
  expect(incoming).toHaveClass('invisible');
  expect(incoming).not.toHaveAttribute('data-ready');
  expect(screen.getByText('Buffering preview…')).toHaveAttribute('role', 'status');
  // A seek before the metadata would do nothing.
  expect(incoming.currentTime).toBe(0);

  loading.readyState = 4;
  fireEvent.loadedMetadata(incoming);
  fireEvent.loadedData(incoming);
  // The first frame of a reversed clip is the last one of its trim.
  expect(incoming.currentTime).toBeCloseTo(4.999, 5);
  expect(incoming).toHaveAttribute('data-ready', 'true');
  expect(incoming).not.toHaveClass('invisible');
  expect(outgoing).not.toBeInTheDocument();

  HTMLMediaElement.prototype.play.mockClear();
  vi.spyOn(audio, 'paused', 'get').mockReturnValue(true);
  // Off by less than the drift that is corrected while playing.
  audio.currentTime = 6.4;
  step(500);
  expect(audio.currentTime).toBeCloseTo(6.5);
  expect(screen.queryByText('Buffering preview…')).toBeNull();
  expect(props.playheadRef.current).toBeCloseTo(2.5);
  expect(HTMLMediaElement.prototype.play.mock.contexts).toContain(audio);
  expect(incoming.currentTime).toBeCloseTo(4.499, 5);
});

it('crosses a split of one file onto an element that already stands on its first frame', () => {
  const head = { ...clip, _key: 'head', fadeInSec: 0 };
  const tail = { ...clip, _key: 'tail', fadeInSec: 0, inSec: 7, outSec: 9 };
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[head, tail]} total={4} />);
  const [outgoing, incoming] = container.querySelectorAll('video');
  fireEvent.loadedMetadata(incoming);
  expect(incoming.currentTime).toBe(7);

  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(2100);
  expect(activeVideo(container)).toBe(incoming);
  expect(incoming).toHaveAttribute('data-ready', 'true');
  expect(outgoing).not.toBeInTheDocument();
  expect(HTMLMediaElement.prototype.play.mock.contexts).toContain(incoming);
  step(500);
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('2.6');
});

it('loses no time over several cuts, so the clock stays with the music', () => {
  const parts = Array.from({ length: 5 }, (_, i) => ({ ...clip, _key: `part-${i}`, fadeInSec: 0, inSec: i, outSec: i + 1 }));
  const props = { ...fixture(), playSegments: parts, total: 5 };
  render(<VideoTimelineWorkspace {...props} />);
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(400);
  step(400);
  step(400); // Crosses 1 s and lands on the cut.
  step(400);
  expect(props.playheadRef.current).toBeCloseTo(1.6);
  step(500, 300); // The second frame comes before the cut at 2 s is on the page.
  expect(props.playheadRef.current).toBe(2);
  step(400);
  step(400);
  step(400);
  step(600);
  step(200);
  // The sum of all the frames.
  expect(props.playheadRef.current).toBeCloseTo(4.4);
});

const head = { ...clip, _key: 'head', fadeInSec: 0, inSec: 0, outSec: 2 };
const tail = { ...clip, _key: 'tail', fadeInSec: 0, inSec: 2, outSec: 4 };

it('plays the second part of a split when the first is removed during playback', () => {
  const props = { ...fixture(), playSegments: [head, tail], total: 4 };
  const { container, rerender } = render(<VideoTimelineWorkspace {...props} />);
  const [, second] = container.querySelectorAll('video');
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(500);
  HTMLMediaElement.prototype.play.mockClear();
  // The second part takes the index and the file of the first.
  rerender(<VideoTimelineWorkspace {...props} playSegments={[tail]} total={2} />);
  expect(activeVideo(container)).toBe(second);
  expect(HTMLMediaElement.prototype.play.mock.contexts).toContain(second);
});

it('plays a clip muted, and says so, when the browser refuses its sound', async () => {
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[head, tail]} total={4} />);
  const [, incoming] = container.querySelectorAll('video');
  let refused = true;
  // Whether the incoming clip was muted each time it was asked to play.
  const asked = [];
  HTMLMediaElement.prototype.play.mockImplementation(function play() {
    if (this !== incoming) return Promise.resolve();
    asked.push(this.muted);
    return refused && !this.muted ? Promise.reject(new DOMException('', 'NotAllowedError')) : Promise.resolve();
  });
  const blocked = () => screen.queryByText('The browser blocked the clip’s sound.');
  const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const step = fakeFrames();
  const playAcrossTheCut = async () => {
    asked.length = 0;
    press('Play');
    step(2100);
    await act(async () => {});
  };

  await playAcrossTheCut();
  expect(asked).toEqual([false, true]);
  expect(incoming.muted).toBe(true);
  expect(blocked()).toHaveAttribute('role', 'status');
  // Neither a frame nor the mute button gives it the sound back, which would pause it.
  step(500);
  press('Mute');
  press('Unmute');
  expect(incoming.muted).toBe(true);
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('2.6');

  // A press of Play on the clip itself is allowed.
  press('Pause');
  refused = false;
  press('Play');
  expect(incoming.muted).toBe(false);
  expect(blocked()).toBeNull();

  // The next pass over the cut is refused again, and the clip still plays.
  refused = true;
  seekTo(0);
  await playAcrossTheCut();
  expect(asked).toEqual([false, true]);
  expect(blocked()).toBeInTheDocument();

  // With the player muted it is never asked to play with sound, so the browser has nothing to refuse.
  seekTo(0);
  press('Mute');
  await playAcrossTheCut();
  expect(asked).toEqual([true]);
  expect(blocked()).toBeNull();
});

it('restarts clock, picture and sound at a cut after a long gap', () => {
  const long = { ...tail, outSec: 6 };
  const song = { ...bed, startSec: 0, durationSec: 6 };
  const props = { ...fixture(), playSegments: [head, long], playTracks: [song], total: 6, lanes: { segments: [head, long], overlays: [], audio: { clipVolume: 1, tracks: [song] } } };
  const { container } = render(<VideoTimelineWorkspace {...props} />);
  const audio = container.querySelector('audio');
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(1900);
  // The tab was hidden for 3 s, and the music played on. Its source starts 4 s in.
  audio.currentTime = 8.9;
  step(3000);
  expect(props.playheadRef.current).toBe(2);
  expect(audio.currentTime).toBe(6);
  step(100);
  expect(props.playheadRef.current).toBeCloseTo(2.1);
});

it('does not wait for a clip the browser will not start', async () => {
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[head]} total={2} />);
  notLoaded(container.querySelector('video'));
  HTMLMediaElement.prototype.play.mockRejectedValue(new DOMException('', 'NotSupportedError'));
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  await act(async () => {});
  step(500);
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('0.5');
});

it('stops waiting for a clip that has no picture after eight seconds', () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[head]} total={2} />);
  notLoaded(container.querySelector('video'));
  const slider = screen.getByRole('slider', { name: 'Playhead position' });
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  act(() => { vi.advanceTimersByTime(7900); });
  expect(slider).toHaveValue('0');
  expect(screen.getByText('Buffering preview…')).toHaveAttribute('role', 'status');
  act(() => { vi.advanceTimersByTime(600); });
  expect(Number(slider.value)).toBeGreaterThan(0.3);
  expect(screen.queryByText('Buffering preview…')).toBeNull();
});

it('lets go of the file of a clip that leaves the page', () => {
  const parts = ['one', 'two', 'three'].map((id) => ({ ...clip, _key: id, clipId: id, fadeInSec: 0 }));
  const { container } = render(
    <StrictMode>
      <VideoTimelineWorkspace {...fixture()} playSegments={parts} total={6} metaFor={(id) => ({ ...meta, filename: `${id}.mp4` })} />
    </StrictMode>,
  );
  const first = activeVideo(container);
  expect(first).toHaveAttribute('src', '/data/videos/one.mp4');
  HTMLMediaElement.prototype.load.mockClear();
  HTMLMediaElement.prototype.pause.mockClear();
  seekTo(5);
  expect(first).not.toBeInTheDocument();
  expect(first).not.toHaveAttribute('src');
  expect(HTMLMediaElement.prototype.pause.mock.contexts).toContain(first);
  expect(HTMLMediaElement.prototype.load.mock.contexts).toContain(first);
  expect(activeVideo(container)).toHaveAttribute('src', '/data/videos/three.mp4');
});

it('runs the clock over a clip that cannot be opened', () => {
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[clip]} total={2} />);
  const video = container.querySelector('video');
  notLoaded(video);
  vi.spyOn(video, 'error', 'get').mockReturnValue({ code: 4 });
  const step = fakeFrames();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  step(500);
  step(500);
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('1');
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
  // Inside the last frame before Out, which the export holds.
  expect(video.currentTime).toBeCloseTo(1.999, 9);
  expect(HTMLMediaElement.prototype.play.mock.contexts).not.toContain(video);
});

it('opens the take behind the picture on screen at its frame, and says why a still has none', () => {
  const props = { ...fixture(), onMatchFrame: vi.fn() };
  render(<VideoTimelineWorkspace {...props} />);
  const match = screen.getByRole('button', { name: 'Match Frame' });
  fireEvent.click(match);
  expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/still picture/));
  expect(props.onMatchFrame).not.toHaveBeenCalled();
  // The clip starts at 2 s and plays its source from 3 s.
  seekTo(3);
  fireEvent.click(match);
  expect(props.onMatchFrame).toHaveBeenCalledExactlyOnceWith(meta, { atSec: 4, matchedSec: 3 });
  expect(props.cutSegment).not.toHaveBeenCalled();
});

// The page runs the last argument when the cut is made, which can wait for a question about attached sounds.
const applyAtOnce = (_key, _clips, _what, onApplied) => onApplied();

it('cuts the clip in the preview at the picture on screen, and says why a button is off', () => {
  const props = { ...fixture(), cutSegment: vi.fn(applyAtOnce) };
  render(<VideoTimelineWorkspace {...props} />);
  const button = (name) => screen.getByRole('button', { name });
  const slider = screen.getByRole('slider', { name: 'Playhead position' });

  // On the still's first frame.
  expect(button('Split')).toHaveAttribute('aria-disabled', 'true');
  expect(button('Split')).toHaveAttribute('title', expect.stringMatching(/past the start/));
  fireEvent.click(button('Split'));
  expect(props.cutSegment).not.toHaveBeenCalled();

  // One second into the clip, which starts at 2 s and plays its source from 3 s.
  seekTo(3);
  fireEvent.click(button('End here'));
  expect(props.cutSegment).toHaveBeenLastCalledWith('clip', [expect.objectContaining({ inSec: 3, outSec: 3 + 25 / 24 })], 'end change', expect.any(Function));
  expect(slider).toHaveValue('3');

  fireEvent.click(button('Split'));
  const [key, parts, what] = props.cutSegment.mock.lastCall;
  expect([key, what, parts.map((part) => [part.inSec, part.outSec])]).toEqual(['clip', 'split', [[3, 4], [4, 5]]]);

  // The playhead follows the picture to the clip's new start.
  fireEvent.click(button('Start here'));
  expect(props.cutSegment).toHaveBeenLastCalledWith('clip', [expect.objectContaining({ inSec: 4, outSec: 5 })], 'start change', expect.any(Function));
  expect(slider).toHaveValue('2');
});

it('moves the playhead from the time ruler by press, drag and keys, leaving the lanes still under a drag', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const long = { ...still, durationSec: 600 };
  const props = { ...fixture(), playSegments: [long], total: 600 };
  render(<VideoTimelineWorkspace {...props} />);
  const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });
  // The lanes are scrolled 300 px sideways, past their 8 px padding.
  vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue({ left: -292 });
  // jsdom has no PointerEvent, which drops the position from `fireEvent.pointerDown`.
  const pointer = (type, clientX) => fireEvent(ruler, Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1 }));

  pointer('pointermove', 100);
  expect(props.playheadRef.current).toBe(0);
  pointer('pointerdown', 8);
  expect(props.playheadRef.current).toBe(5);
  // Far past the right edge: the playhead follows, the lanes do not.
  pointer('pointermove', 2108);
  expect(props.playheadRef.current).toBe(40);
  expect(lanesOf().scrollLeft).toBe(0);
  // A release and a cancel both end in a lost capture.
  pointer('lostpointercapture', 2108);
  pointer('pointermove', 8);
  expect(props.playheadRef.current).toBe(40);

  const press = (key, shiftKey = false) => fireEvent.keyDown(ruler, { key, shiftKey });
  press('ArrowRight');
  expect(props.playheadRef.current).toBeCloseTo(40 + 1 / 24);
  expect(ruler).toHaveAttribute('aria-valuetext', '0:40.04');
  expect(lanesOf().scrollLeft).toBeGreaterThan(0);
  press('ArrowLeft', true);
  expect(props.playheadRef.current).toBeCloseTo(39 + 1 / 24);
  press('End');
  expect(props.playheadRef.current).toBe(600);
  press('Home');
  expect(props.playheadRef.current).toBe(0);

  // Ten minutes at the lowest zoom (1 px a second): labels two minutes apart.
  const zoom = screen.getByLabelText('zoom');
  fireEvent.change(zoom, { target: { value: zoom.min } });
  expect([...ruler.children].map((label) => label.textContent)).toEqual(['0:00', '2:00', '4:00', '6:00', '8:00', '10:00']);
});

it('drags the selected overlay in the preview, in canvas fractions, with one edit on release', () => {
  const props = { ...fixture(), patchLane: vi.fn() };
  const { rerender } = render(<VideoTimelineWorkspace {...props} />);
  fireEvent.change(screen.getByRole('slider', { name: 'Playhead position' }), { target: { value: '3.5' } });
  const caption = screen.getByTestId('overlay-preview');
  expect(caption).toHaveClass('pointer-events-none');

  rerender(<VideoTimelineWorkspace {...props} selection={{ lane: 'overlay', key: 'overlay' }} />);
  expect(caption).not.toHaveClass('pointer-events-none');
  vi.spyOn(caption.parentElement, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 300, height: 400 });
  fireEvent.pointerDown(caption, { pointerId: 1, button: 0, clientX: 50, clientY: 100 });
  fireEvent.pointerMove(caption, { pointerId: 1, clientX: 110, clientY: 200 });
  expect(caption).toHaveStyle({ left: '30%', top: '45%' });
  expect(props.patchLane).not.toHaveBeenCalled();
  fireEvent.pointerUp(caption, { pointerId: 1 });
  expect(props.patchLane).toHaveBeenCalledExactlyOnceWith('overlay', 'overlay', expect.any(Function), 'position change');
  expect(props.patchLane.mock.calls[0][2]()).toEqual({ x: 0.3, y: 0.45 });
});

it('stops the clip before a missing one instead of playing it on, and keeps the clock running over it', () => {
  const gone = { ...clip, _key: 'gone', clipId: 'gone' };
  const { container } = render(<VideoTimelineWorkspace {...fixture()} playSegments={[clip, gone, { ...clip, _key: 'after' }]} total={6}
    metaFor={(id) => (id === 'gone' ? undefined : meta)} isSegmentMissing={(segment) => segment.clipId === 'gone'} />);
  const video = container.querySelector('video');
  const step = fakeFrames();
  seekTo(1);
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(video).not.toHaveClass('invisible');
  HTMLMediaElement.prototype.pause.mockClear();
  seekTo(3);
  HTMLMediaElement.prototype.play.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(HTMLMediaElement.prototype.pause.mock.contexts).toContain(video);
  expect(activeVideo(container)).toBeNull();
  expect(screen.getByText('Source missing')).toBeInTheDocument();
  step(500);
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('3.5');
  seekTo(5);
  expect(activeVideo(container)).not.toHaveClass('invisible');
  expect(screen.queryByText('Source missing')).toBeNull();
});

it('drives playhead, slider, timecode, fade scrim, overlay opacity, video volume, and audio bed via refs without React re-renders within a clip', () => {
  const props = fixture();
  const onRender = vi.fn();
  const { container } = render(
    <Profiler id="workspace" onRender={onRender}>
      <VideoTimelineWorkspace {...props} />
    </Profiler>,
  );
  const video = container.querySelector('video');
  const audio = container.querySelector('audio');
  const slider = screen.getByRole('slider', { name: 'Playhead position' });
  const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });
  const splitBtn = screen.getByRole('button', { name: 'Split' });
  const caption = screen.getByTestId('overlay-preview');

  seekTo(2);
  fireEvent.loadedMetadata(video);
  expect(splitBtn).toHaveAttribute('aria-disabled', 'true');
  expect(ruler).toHaveAttribute('aria-valuenow', '2');
  expect(ruler).toHaveAttribute('aria-valuetext', '0:02.00');

  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  onRender.mockClear();

  const step = (ms) => {
    now += ms;
    const tick = requestFrame.mock.lastCall[0];
    act(() => tick(now));
  };

  step(250); // t = 2.25
  step(250); // t = 2.50
  expect(onRender).not.toHaveBeenCalled();
  expect(props.playheadRef.current).toBeCloseTo(2.5);
  expect(screen.getByTestId('playhead')).toHaveStyle({ transform: 'translateX(150px)' });
  expect(slider).toHaveValue('2.5');
  expect(screen.getByText('0:02.50')).toBeInTheDocument();
  expect(ruler).toHaveAttribute('aria-valuenow', '2.5');
  expect(ruler).toHaveAttribute('aria-valuetext', '0:02.50');
  expect(splitBtn).not.toHaveAttribute('aria-disabled');
  expect(splitBtn).toHaveAttribute('title', 'Two clips that meet at this picture (S)');
  expect(Number(screen.getByTestId('fade-scrim').style.opacity)).toBeCloseTo(0.5);
  expect(Number(caption.style.opacity)).toBeCloseTo(0.4);
  expect(video.volume).toBeCloseTo(0.2);
  expect(audio.volume).toBeCloseTo(0.6);

  step(600); // t = 3.10 (past fade-in and past bed end at 3.0)
  expect(onRender).not.toHaveBeenCalled();
  expect(screen.getByTestId('playhead')).toHaveStyle({ transform: 'translateX(186px)' });
  expect(slider).toHaveValue('3.1');
  expect(screen.getByText('0:03.10')).toBeInTheDocument();
  expect(ruler).toHaveAttribute('aria-valuenow', '3.1');
  expect(ruler).toHaveAttribute('aria-valuetext', '0:03.10');
  expect(Number(screen.getByTestId('fade-scrim').style.opacity)).toBeCloseTo(0);
  expect(Number(caption.style.opacity)).toBeCloseTo(0.8);
  expect(video.volume).toBeCloseTo(0.4);
  expect(audio.volume).toBe(0);
});

it('commits React state on segment boundary, hold-tail transition, pause, and seek-to-same-t', () => {
  const held = { _key: 'held', type: 'clip', clipId: 'clip-1', inSec: 0, outSec: 2, holdSec: 2 };
  const props = { ...fixture(), lanes: { segments: [still, held], overlays: [], audio: { clipVolume: 1, tracks: [] } }, playSegments: [still, held], playTracks: [], total: 6 };
  const onRender = vi.fn();
  const { container } = render(
    <Profiler id="workspace" onRender={onRender}>
      <VideoTimelineWorkspace {...props} />
    </Profiler>,
  );
  const video = container.querySelector('video');
  const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });

  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  onRender.mockClear();

  const step = (ms) => {
    now += ms;
    const tick = requestFrame.mock.lastCall[0];
    act(() => tick(now));
  };

  // Within segment 0 (still 0..2s): zero React renders.
  step(500);
  step(500);
  expect(onRender).not.toHaveBeenCalled();

  // Seek back to 0 (same React `t` as before playback started) must reset DOM refs.
  fireEvent.keyDown(ruler, { key: 'Home' });
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('0');
  expect(screen.getByTestId('playhead')).toHaveStyle({ transform: 'translateX(0px)' });
  expect(screen.getByText('0:00.00')).toBeInTheDocument();

  // Play across segment boundary (still -> held clip at 2s).
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  onRender.mockClear();
  step(1000);
  expect(onRender).not.toHaveBeenCalled();
  step(1200); // Past 2s: segment 1 starts on the cut.
  expect(onRender).toHaveBeenCalled();
  expect(screen.getByTestId('playing-clip')).toHaveStyle({ left: '120px', width: '240px' });
  expect(ruler).toHaveAttribute('aria-valuenow', '2');
  expect(ruler).toHaveAttribute('aria-valuetext', '0:02.00');
  fireEvent.loadedMetadata(video);
  onRender.mockClear();
  step(800); // t = 3.0s -> still in played portion of segment 1
  expect(onRender).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Split' })).not.toHaveAttribute('aria-disabled');

  // Cross into held tail (playedDuration = 2s, so within >= 2s at t = 4.2s).
  HTMLMediaElement.prototype.pause.mockClear();
  step(1200); // t = 4.2s
  expect(onRender).toHaveBeenCalled();
  expect(HTMLMediaElement.prototype.pause.mock.contexts).toContain(video);
  expect(video.currentTime).toBeCloseTo(1.999, 9);

  // Within held tail: zero React renders until Pause.
  onRender.mockClear();
  step(500); // t = 4.7s
  expect(onRender).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  expect(onRender).toHaveBeenCalled();
  expect(ruler).toHaveAttribute('aria-valuenow', '4.7');
  expect(props.playheadRef.current).toBeCloseTo(4.7);
});

it('evaluates cutClip against live playheadRef.current when clicking Split during active playback', () => {
  const fullClip = { _key: 'clip', type: 'clip', clipId: 'clip-1', inSec: 0, outSec: 4, volume: 1 };
  const props = {
    ...fixture(),
    cutSegment: vi.fn(applyAtOnce),
    lanes: { segments: [fullClip], overlays: [], audio: { clipVolume: 1, tracks: [] } },
    playSegments: [fullClip],
    playTracks: [],
    total: 4,
  };
  render(<VideoTimelineWorkspace {...props} />);
  const splitBtn = screen.getByRole('button', { name: 'Split' });
  expect(splitBtn).toHaveAttribute('aria-disabled', 'true');
  expect(splitBtn).toHaveAttribute('title', expect.stringMatching(/past the start/));

  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  now += 1500;
  act(() => requestFrame.mock.lastCall[0](now));

  expect(splitBtn).not.toHaveAttribute('aria-disabled');
  expect(splitBtn).toHaveAttribute('title', 'Two clips that meet at this picture (S)');

  fireEvent.click(splitBtn);
  expect(props.cutSegment).toHaveBeenCalledOnce();
  const [key, parts, what] = props.cutSegment.mock.lastCall;
  expect([key, what, parts.map((part) => [part.inSec, part.outSec])]).toEqual(['clip', 'split', [[0, 1.5], [1.5, 4]]]);
  expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  expect(screen.getByRole('slider', { name: 'Playhead position' })).toHaveValue('1.5');
});

it('updates selected overlay visibility and pointer ownership when crossing in and out within a single clip', () => {
  const longStill = { ...still, _key: 'long-still', durationSec: 10 };
  const midOverlay = {
    _key: 'overlay', type: 'image', assetKind: 'images', assetFile: 'caption.png',
    startSec: 2, durationSec: 2, x: 0.1, y: 0.2, width: 0.3, opacity: 0.8,
  };
  const props = {
    ...fixture(),
    lanes: { segments: [longStill], overlays: [midOverlay], audio: { clipVolume: 1, tracks: [] } },
    playSegments: [longStill],
    playTracks: [],
    total: 10,
    selection: { lane: 'overlay', key: 'overlay' },
    patchLane: vi.fn(),
  };
  const onRender = vi.fn();
  render(
    <Profiler id="workspace" onRender={onRender}>
      <VideoTimelineWorkspace {...props} />
    </Profiler>,
  );
  const caption = screen.getByTestId('overlay-preview');
  vi.spyOn(caption.parentElement, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 300, height: 400 });

  // Before overlay window: invisible and pointer-events-none.
  expect(caption).toHaveStyle({ opacity: '0' });
  expect(caption).toHaveClass('pointer-events-none');
  fireEvent.pointerDown(caption, { pointerId: 1, button: 0, clientX: 50, clientY: 100 });
  fireEvent.pointerMove(caption, { pointerId: 1, clientX: 110, clientY: 200 });
  fireEvent.pointerUp(caption, { pointerId: 1 });
  expect(props.patchLane).not.toHaveBeenCalled();

  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  onRender.mockClear();

  const step = (ms) => {
    now += ms;
    const tick = requestFrame.mock.lastCall[0];
    act(() => tick(now));
  };

  // Still before overlay window (t = 1.0s): zero React renders.
  step(1000);
  expect(onRender).not.toHaveBeenCalled();
  expect(caption).toHaveClass('pointer-events-none');

  // Cross into overlay window (t = 2.5s): discrete React commit enables pointer drag.
  step(1500);
  expect(onRender).toHaveBeenCalled();
  expect(Number(caption.style.opacity)).toBeCloseTo(0.8);
  expect(caption).not.toHaveClass('pointer-events-none');
  fireEvent.pointerDown(caption, { pointerId: 2, button: 0, clientX: 50, clientY: 100 });
  fireEvent.pointerMove(caption, { pointerId: 2, clientX: 110, clientY: 200 });
  fireEvent.pointerUp(caption, { pointerId: 2 });
  expect(props.patchLane).toHaveBeenCalledExactlyOnceWith('overlay', 'overlay', expect.any(Function), 'position change');

  // Remaining inside overlay window (t = 3.2s): zero React renders.
  onRender.mockClear();
  step(700);
  expect(onRender).not.toHaveBeenCalled();
  expect(caption).not.toHaveClass('pointer-events-none');

  // Cross out of overlay window (t = 4.5s): discrete React commit restores pointer-events-none and stops intercepting drag.
  props.patchLane.mockClear();
  step(1300);
  expect(onRender).toHaveBeenCalled();
  expect(Number(caption.style.opacity)).toBe(0);
  expect(caption).toHaveClass('pointer-events-none');
  fireEvent.pointerDown(caption, { pointerId: 3, button: 0, clientX: 50, clientY: 100 });
  fireEvent.pointerMove(caption, { pointerId: 3, clientX: 110, clientY: 200 });
  fireEvent.pointerUp(caption, { pointerId: 3 });
  expect(props.patchLane).not.toHaveBeenCalled();

  // Remaining after overlay window (t = 6.0s): zero React renders.
  onRender.mockClear();
  step(1500);
  expect(onRender).not.toHaveBeenCalled();
});

it('re-syncs video metadata and bed audio seeks on same-project reload while paused and during playback', () => {
  const props = fixture();
  const { container, rerender } = render(<VideoTimelineWorkspace {...props} />);

  // Paused reload at t = 2.5s (clip source 3.5s, bed source 4.5s).
  seekTo(2.5);
  fireEvent.loadedMetadata(container.querySelector('video'));
  expect(container.querySelector('video').currentTime).toBe(3.5);
  expect(container.querySelector('audio').currentTime).toBe(4.5);

  rerender(<VideoTimelineWorkspace {...props} visible={false} />);
  expect(container.querySelector('video')).toBeNull();
  expect(container.querySelector('audio')).toBeNull();

  rerender(<VideoTimelineWorkspace {...props} visible />);
  const reloadedVideo = container.querySelector('video');
  const reloadedAudio = container.querySelector('audio');
  expect(reloadedVideo).toHaveAttribute('src', '/data/videos/clip.mp4');
  fireEvent.loadedMetadata(reloadedVideo);
  expect(reloadedVideo.currentTime).toBe(3.5);
  expect(reloadedVideo.volume).toBeCloseTo(0.2);
  expect(reloadedAudio.currentTime).toBe(4.5);
  expect(reloadedAudio.volume).toBeCloseTo(0.6);

  // Live playback reload: start at t = 2.0s, advance via rAF to live 2.75s, then reload.
  seekTo(2);
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  now += 750;
  act(() => requestFrame.mock.lastCall[0](now));
  expect(props.playheadRef.current).toBeCloseTo(2.75);

  rerender(<VideoTimelineWorkspace {...props} visible={false} />);
  HTMLMediaElement.prototype.play.mockClear();
  rerender(<VideoTimelineWorkspace {...props} visible />);

  const liveVideo = container.querySelector('video');
  const liveAudio = container.querySelector('audio');
  fireEvent.loadedMetadata(liveVideo);
  expect(liveVideo.currentTime).toBeCloseTo(3.75);
  expect(liveVideo.volume).toBeCloseTo(0.3);
  expect(HTMLMediaElement.prototype.play.mock.contexts).toContain(liveVideo);
  expect(liveAudio.currentTime).toBeCloseTo(4.75);
  expect(liveAudio.volume).toBeCloseTo(0.6);
  expect(HTMLMediaElement.prototype.play.mock.contexts).toContain(liveAudio);
});

it('auto-scrolls lanes during rAF playback without React re-renders and cuts 600-frame renders by >= 95%', () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const segments = Array.from({ length: 20 }, (_, i) => ({
    _key: `seg-${i}`,
    type: 'still',
    assetKind: 'images',
    assetFile: 'opening.png',
    durationSec: 2.5,
  }));
  const props = {
    ...fixture(),
    lanes: { segments, overlays: [overlay], audio: { clipVolume: 0.8, tracks: [bed] } },
    playSegments: segments,
    total: 50,
  };
  const onRender = vi.fn();
  render(
    <Profiler id="workspace" onRender={onRender}>
      <VideoTimelineWorkspace {...props} />
    </Profiler>,
  );

  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  onRender.mockClear();

  // Simulate 10 seconds at 60fps (600 frames across 4 segments of 2.5s each).
  const frameMs = 1000 / 60;
  for (let i = 0; i < 600; i += 1) {
    now += frameMs;
    const tick = requestFrame.mock.lastCall[0];
    act(() => tick(now));
  }

  // Only segment boundary crossings trigger React renders (>= 95% reduction from 600).
  expect(onRender.mock.calls.length).toBeLessThanOrEqual(5);
  // At t = 10s, playhead is at 10 * 60 + 8 = 608px > clientWidth (600px), so auto-scroll moved lanes.
  expect(lanesOf().scrollLeft).toBeGreaterThan(0);
});

describe('keys that step, jump and cut', () => {
  const playhead = () => screen.getByRole('slider', { name: 'Playhead position' });
  const press = (key, options, target = document.body) => fireEvent.keyDown(target, { key, ...options });

  it.each([24, 30])('steps one frame or one second at %i fps, and stops at both ends', (fps) => {
    const props = { ...fixture(), metaFor: () => ({ ...meta, fps }) };
    render(<VideoTimelineWorkspace {...props} />);
    expect(Number(playhead().step)).toBeCloseTo(1 / fps, 10);
    press('ArrowLeft');
    expect(props.playheadRef.current).toBe(0);
    for (const key of ['ArrowRight', '.']) press(key);
    expect(props.playheadRef.current).toBeCloseTo(2 / fps);
    press(',');
    press('ArrowRight', { shiftKey: true, repeat: true });
    expect(props.playheadRef.current).toBeCloseTo(1 + 1 / fps);
    for (let i = 0; i < 5; i += 1) press('ArrowRight', { shiftKey: true });
    expect(props.playheadRef.current).toBe(4);
  });

  it('jumps to the previous and next cut with Up and Down', () => {
    const props = fixture();
    render(<VideoTimelineWorkspace {...props} />);
    for (const at of [2, 4, 4]) {
      press('ArrowDown');
      expect(props.playheadRef.current).toBe(at);
    }
    for (const at of [2, 0, 0]) {
      press('ArrowUp');
      expect(props.playheadRef.current).toBe(at);
    }
  });

  it.each([
    ['q', 'start change', 'Start here'],
    ['s', 'split', 'Split'],
    ['w', 'end change', 'End here'],
  ])('%s does what the button does, once per press', (key, what, label) => {
    const props = fixture();
    render(<VideoTimelineWorkspace {...props} />);
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-keyshortcuts', key);
    seekTo(3);
    press(key);
    press(key, { repeat: true });
    expect(props.cutSegment).toHaveBeenCalledTimes(1);
    expect(props.cutSegment).toHaveBeenCalledWith('clip', expect.any(Array), what, expect.any(Function));
  });

  it('refuses a split at a cut with the button’s message, once', () => {
    const props = fixture();
    render(<VideoTimelineWorkspace {...props} />);
    press('ArrowDown');
    const reason = screen.getByRole('button', { name: 'Split' }).title;
    press('s');
    press('s', { repeat: true });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(reason);
    expect(props.cutSegment).not.toHaveBeenCalled();
  });

  it('leaves modified keys, fields, menus and the arrows of sliders alone', () => {
    const props = fixture();
    const { container } = render(
      <>
        <VideoTimelineWorkspace {...props} />
        <input aria-label="Name" />
        <input type="number" aria-label="Count" />
        <textarea aria-label="Note" />
        <select aria-label="Pick"><option>one</option></select>
        <div contentEditable suppressContentEditableWarning data-testid="rich">text</div>
        <button type="button" aria-haspopup="menu">More</button>
      </>,
    );
    seekTo(3);
    const fields = ['Name', 'Count', 'Note', 'Pick'].map((name) => screen.getByLabelText(name));
    fields.push(screen.getByTestId('rich'));
    // jsdom does not derive this from the attribute.
    Object.defineProperty(screen.getByTestId('rich'), 'isContentEditable', { value: true });
    for (const target of fields) {
      for (const key of ['s', 'q', 'w', ',', '.', 'ArrowUp', 'ArrowDown']) press(key, {}, target);
    }
    // The ruler's own arrows would move the playhead, so only the page's other keys go there.
    for (const target of [screen.getByLabelText('zoom'), playhead()]) {
      for (const key of [',', '.', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) press(key, {}, target);
    }
    for (const key of [',', '.', 'ArrowUp', 'ArrowDown']) press(key, {}, screen.getByRole('slider', { name: 'Timeline ruler' }));
    for (const key of ['s', 'ArrowRight', 'ArrowUp']) {
      for (const modifier of ['metaKey', 'ctrlKey', 'altKey']) press(key, { [modifier]: true });
    }
    press('S', { shiftKey: true });
    press('ArrowUp', { shiftKey: true });
    press('ArrowUp', {}, screen.getByRole('button', { name: 'More' }));
    const menu = container.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    press('s');
    press('ArrowRight');
    expect(props.playheadRef.current).toBe(3);
    expect(props.cutSegment).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });
});
