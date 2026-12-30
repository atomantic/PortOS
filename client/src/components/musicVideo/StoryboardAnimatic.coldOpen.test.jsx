import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import toast from '../ui/Toast.jsx';

vi.mock('../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  mixMusicVideoColdOpenAudio: vi.fn(async () => ({ name: 'cold-open-example.wav' })),
  getMusicVideoLyricOverlayPreview: vi.fn(async () => ({ html: '<html></html>' })),
}));
vi.mock('../../services/apiImageVideo.js', () => ({
  getVideoHistoryItem: vi.fn(async (id) => ({ id, filename: `${id}.webm` })),
  uploadGalleryImage: vi.fn(async () => ({ filename: 'frame.png' })),
}));
vi.mock('../../lib/musicVideoFrameCapture.js', async original => ({
  ...await original(), capturePreviewFrame: vi.fn(async () => new Blob(['fixture'], { type: 'image/png' })),
}));

const { default: StoryboardAnimatic } = await import('./StoryboardAnimatic.jsx');
const { mixMusicVideoColdOpenAudio } = await import('../../services/apiMusicVideo.js');

const project = { id: 'p', scenes: [
  { sceneId: 'song', order: 2, label: 'Rink', startSec: 0, endSec: 10, visualIntent: 'Skaters under the lights' },
  { sceneId: 'booth', order: 1, label: 'Booth', startSec: 30, endSec: 33, visualIntent: 'He presses play', preMusic: { durationSec: 2 } },
  { sceneId: 'bench', order: 0, label: 'Bench', visualIntent: 'She laces her skates', preMusic: { durationSec: 3 } },
] };

const song = () => screen.getByLabelText('Song for the storyboard animatic');
const mix = () => screen.getByLabelText('Sound before the song');
const slider = () => screen.getByLabelText('Preview time');
const button = name => screen.getByRole('button', { name });
const clock = () => {
  const active = document.querySelectorAll('[data-song-clock]');
  expect(active).toHaveLength(1);
  return active[0];
};

afterEach(() => { vi.restoreAllMocks(); });

describe('StoryboardAnimatic on the film timeline', () => {
  it('starts on the first picture, advances on the mix, then plays the song once from its first note', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" />);
    await waitFor(() => expect(mixMusicVideoColdOpenAudio).toHaveBeenCalledWith('p', { silent: true }));
    expect(screen.getByText('She laces her skates')).toBeTruthy();
    expect(screen.getByText('Shot 1 / 3')).toBeTruthy();
    expect(slider().max).toBe('15');
    expect(slider().value).toBe('0');
    expect(clock()).toBe(mix());
    expect(clock().dataset).toMatchObject({ songClock: '-5', songStart: '-5', songEnd: '10' });
    expect(song().controls).toBe(false);
    expect(mix().getAttribute('src')).toBe('/api/music-video/p/cold-open/cold-open-example.wav');
    fireEvent.click(button('Play preview'));
    expect(play.mock.instances).toEqual([mix()]);
    fireEvent.play(mix());
    mix().currentTime = 3.5;
    fireEvent.timeUpdate(mix());
    expect(screen.getByText('He presses play')).toBeTruthy();
    expect(screen.getByText('Shot 2 / 3')).toBeTruthy();
    expect(slider().value).toBe('3.5');
    // The browser pauses an ended file immediately before emitting ended.
    Object.defineProperty(mix(), 'ended', { value: true, configurable: true });
    fireEvent.pause(mix());
    fireEvent.ended(mix());
    fireEvent.ended(mix());
    fireEvent.play(song());
    expect(clock()).toBe(song());
    expect(clock().dataset).toMatchObject({ songClock: '0', songStart: '-5', songEnd: '10' });
    expect(play.mock.instances).toEqual([mix(), song()]);
    expect(song().currentTime).toBe(0);
    expect(button('Pause preview')).toBeTruthy();
    expect(screen.getByText('Skaters under the lights')).toBeTruthy();
    expect(screen.getByText('Shot 3 / 3')).toBeTruthy();
    expect(slider().value).toBe('5');
    expect(screen.getByRole('spinbutton', { name: 'Frame' }).value).toBe('120');
  });

  it('edits the actual opening shot on the last frame before the cue and steps both ways while paused', async () => {
    const edit = vi.fn();
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" onEditShot={edit} />);
    await waitFor(() => expect(mix().src).toContain('cold-open'));
    fireEvent.click(button('Next shot'));
    expect(mix().currentTime).toBe(3);
    fireEvent.click(button('Next shot'));
    expect(clock()).toBe(song());
    expect(song().currentTime).toBe(0);
    fireEvent.click(button('Back 1 frame'));
    expect(mix().currentTime).toBeCloseTo(119.5 / 24);
    expect(clock()).toBe(mix());
    expect(screen.getByRole('spinbutton', { name: 'Frame' }).value).toBe('119');
    expect(screen.getByText('Shot 2 / 3')).toBeTruthy();
    pause.mockClear();
    fireEvent.click(button('Edit shot'));
    expect(edit).toHaveBeenLastCalledWith('booth');
    expect(pause.mock.instances).toEqual([mix()]);
    fireEvent.click(button('Forward 1 frame'));
    expect(clock()).toBe(song());
    expect(song().currentTime).toBeCloseTo(0.5 / 24);
    expect(screen.getByRole('spinbutton', { name: 'Frame' }).value).toBe('120');
    fireEvent.click(button('Previous shot'));
    expect(clock()).toBe(mix());
    expect(mix().currentTime).toBe(3);
    fireEvent.click(button('Jump to start'));
    expect(slider().value).toBe('0');
    expect(screen.getByText('She laces her skates')).toBeTruthy();
    expect(play).not.toHaveBeenCalled();
  });

  it('preserves play or pause across scrubber jumps and reveals timed lyrics only at the song cue', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const timed = { ...project, audioAnalysis: { durationSec: 12 }, lyricCues: [{ startSec: 0, endSec: 1, text: 'Fixture' }] };
    render(<StoryboardAnimatic project={timed} audioUrl="/song.mp3" />);
    await waitFor(() => expect(mix().src).toContain('cold-open'));
    expect(slider().max).toBe('17');
    expect(screen.queryByTestId('animatic-lyrics')).toBeNull();
    fireEvent.change(slider(), { target: { value: '4' } });
    fireEvent.click(button('Play preview'));
    expect(mix().currentTime).toBe(4);
    fireEvent.change(slider(), { target: { value: '8' } });
    expect(song().currentTime).toBe(3);
    expect(await screen.findByTestId('animatic-lyrics')).toBeTruthy();
    fireEvent.change(slider(), { target: { value: '2' } });
    expect(mix().currentTime).toBe(2);
    expect(screen.queryByTestId('animatic-lyrics')).toBeNull();
    expect(play.mock.instances).toEqual([mix(), song(), mix()]);
    fireEvent.click(button('Pause preview'));
    fireEvent.click(button('Song at 0:05'));
    expect(clock()).toBe(song());
    expect(song().currentTime).toBe(0);
    expect(play).toHaveBeenCalledTimes(3);
  });

  it('honors editor seeks on either side of zero without a delayed mix taking over', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    let ready;
    mixMusicVideoColdOpenAudio.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
    const preview = (seekRequest) => <StoryboardAnimatic project={project} audioUrl="/song.mp3" seekRequest={seekRequest} />;
    const { rerender } = render(preview({ t: -1, n: 1, play: true }));
    expect(clock()).toBe(mix());
    expect(mix().currentTime).toBe(4);
    expect(screen.getByText('He presses play')).toBeTruthy();
    rerender(preview({ t: 0, n: 2, play: true }));
    await act(async () => { ready({ name: 'opening.wav' }); });
    fireEvent.ended(mix());
    expect(clock()).toBe(song());
    expect(song().currentTime).toBe(0);
    expect(play.mock.instances).toEqual([song()]);
    rerender(preview({ t: -4, n: 3, pause: true }));
    expect(clock()).toBe(mix());
    expect(mix().currentTime).toBe(1);
    expect(slider().value).toBe('1');
    expect(play).toHaveBeenCalledTimes(1);
    rerender(preview({ t: 0, n: 4, songOnly: true, play: true }));
    expect(play.mock.instances).toEqual([song(), song()]);
  });

  it('does not restart a paused opening when the request to mix its sound finishes', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    let ready;
    mixMusicVideoColdOpenAudio.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
    render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" />);
    fireEvent.click(button('Play preview'));
    fireEvent.change(slider(), { target: { value: '3.75' } });
    fireEvent.click(button('Pause preview'));
    await act(async () => { ready({ name: 'opening.wav' }); });
    expect(play).not.toHaveBeenCalled();
    expect(mix().currentTime).toBe(3.75);
    fireEvent.click(button('Play preview'));
    expect(play.mock.instances).toEqual([mix()]);
    expect(mix().currentTime).toBe(3.75);
  });

  it('keeps the first song clip mounted and ready across the handoff', async () => {
    const withVideo = { ...project, scenes: project.scenes.map(scene => ({ ...scene, videoHistoryId: scene.sceneId })) };
    render(<StoryboardAnimatic project={withVideo} audioUrl="/song.mp3" />);
    const first = await screen.findByLabelText('Clip for Bench');
    expect(first.getAttribute('aria-hidden')).toBeNull();
    expect(first.dataset.documentScene).toBe('bench');
    fireEvent.click(button('Next shot'));
    const preload = await screen.findByLabelText('Clip for Rink');
    expect(preload.preload).toBe('auto');
    expect(preload.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(button('Next shot'));
    expect(screen.getByLabelText('Clip for Rink')).toBe(preload);
    expect(preload.getAttribute('aria-hidden')).toBeNull();
  });

  it('saves opening frames without a song overlay and song frames with the global frame number', async () => {
    const success = vi.spyOn(toast, 'success');
    render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" />);
    fireEvent.click(button('Next shot'));
    fireEvent.click(button('Save frame'));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Saved Shot 2 · Booth · frame 72 to the image gallery'));
    fireEvent.click(button('Next shot'));
    fireEvent.click(button('Save frame'));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Saved Shot 3 · Rink · frame 120 to the image gallery'));
  });

  it('retries the failed mix from the selected opening frame and never falls through to the song', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const failure = vi.spyOn(toast, 'error');
    mixMusicVideoColdOpenAudio
      .mockRejectedValueOnce(new Error('Unavailable mix'))
      .mockRejectedValueOnce(new Error('Try the mix again'));
    render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" />);
    await act(async () => {});
    fireEvent.change(slider(), { target: { value: '4.5' } });
    fireEvent.click(button('Play preview'));
    await waitFor(() => expect(failure).toHaveBeenCalledWith('Try the mix again'));
    expect(play).not.toHaveBeenCalled();
    expect(clock()).toBe(mix());
    fireEvent.click(button('Play preview'));
    await waitFor(() => expect(play.mock.instances).toEqual([mix()]));
    expect(mix().currentTime).toBe(4.5);
  });

  it('keeps a fractional song cut on the incoming picture after subtracting the cue', async () => {
    const board = { ...project, scenes: [
      ...project.scenes,
      { sceneId: 'detail', order: 3, label: 'Detail', startSec: 0.1, endSec: 10, visualIntent: 'A close shot' },
    ] };
    render(<StoryboardAnimatic project={board} audioUrl="/song.mp3" />);
    await waitFor(() => expect(mix().src).toContain('cold-open'));
    fireEvent.change(slider(), { target: { value: '5.1' } });
    expect(song().currentTime).toBe(0.1);
    expect(screen.getByText('A close shot')).toBeTruthy();
    expect(screen.getByText('Shot 4 / 4')).toBeTruthy();
  });

  it('restores the native song controls if the last opening shot is removed', async () => {
    const { rerender } = render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" />);
    await waitFor(() => expect(mix().src).toContain('cold-open'));
    rerender(<StoryboardAnimatic project={{ ...project, scenes: [project.scenes[0]] }} audioUrl="/song.mp3" />);
    expect(clock()).toBe(song());
    expect(clock().dataset.songClock).toBe('0');
    expect(song().controls).toBe(true);
    expect(screen.queryByLabelText('Preview time')).toBeNull();
    expect(screen.queryByLabelText('Sound before the song')).toBeNull();
    expect(screen.getByText('Shot 1 / 1')).toBeTruthy();
  });

  it('mixes again after a playback edit and keeps the newer mix when the older one answers late', async () => {
    const answers = [];
    mixMusicVideoColdOpenAudio.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const { rerender } = render(<StoryboardAnimatic project={project} audioUrl="/song.mp3" />);
    await waitFor(() => expect(answers).toHaveLength(1));
    const faster = { ...project, scenes: project.scenes.map((sc) => (sc.preMusic ? { ...sc, speedFps: 48 } : sc)) };
    rerender(<StoryboardAnimatic project={faster} audioUrl="/song.mp3" />);
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]({ name: 'cold-open-new.wav' }); });
    await act(async () => { answers[0]({ name: 'cold-open-old.wav' }); });
    fireEvent.click(button('Play preview'));
    expect(mix().getAttribute('src')).toBe('/api/music-video/p/cold-open/cold-open-new.wav');
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const louder = { ...faster, scenes: faster.scenes.map((sc) => (sc.preMusic ? { ...sc, preMusic: { ...sc.preMusic, clipVolume: 0.5 } } : sc)) };
    rerender(<StoryboardAnimatic project={louder} audioUrl="/song.mp3" />);
    await waitFor(() => expect(pause).toHaveBeenCalled());
    expect(button('Play preview')).toBeTruthy();
    expect(answers).toHaveLength(3);
  });
});
