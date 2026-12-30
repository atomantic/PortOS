import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import StoryboardPlayer from './StoryboardPlayer';

const panel = (id, action, seconds) => ({ id, action, dialogue: '', seconds, takes: [], selectedTakeId: null });
const board = {
  aspectRatio: '16:9',
  tempTrack: null,
  beats: [
    { id: 'beat-booth', title: 'Booth', beforeSong: true, musicalRole: null, panels: [panel('p1', 'He presses play', 2), panel('p2', 'The reels turn', 1.5)] },
    { id: 'beat-floor', title: 'Floor', musicalRole: 'verse', panels: [panel('p3', 'Skaters circle the rink', 10)] },
  ],
};
const song = { src: '/data/music/example.mp3', name: 'Example Song', lines: [{ id: 'c1', text: 'Here we go', at: 1 }] };

function renderPlayerWithMobileAudio(nextUnlock) {
  let now = 0;
  let frame;
  let paused = true;
  const unlock = Promise.withResolvers();
  const { container } = render(<StoryboardPlayer board={board} song={song} onTempTrack={() => {}} />);
  const audio = container.querySelector('audio');
  Object.defineProperty(audio, 'duration', { configurable: true, value: 30 });
  fireEvent.loadedMetadata(audio);
  vi.spyOn(audio, 'paused', 'get').mockImplementation(() => paused);
  const play = vi.spyOn(audio, 'play').mockImplementation(() => {
    paused = false;
    return Promise.resolve();
  });
  for (const pending of [unlock, nextUnlock].filter(Boolean)) {
    play.mockImplementationOnce(() => {
      paused = false;
      return pending.promise;
    });
  }
  vi.spyOn(audio, 'pause').mockImplementation(() => { paused = true; });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { frame = callback; return 1; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = null; });
  const tick = (ms) => act(() => {
    now = ms;
    frame(now);
  });
  const finishUnlock = () => act(async () => { unlock.resolve(); });
  return { audio, play, tick, finishUnlock };
}

describe('StoryboardPlayer', () => {
  afterEach(() => vi.restoreAllMocks());

  // Uniquely catches the song starting under the prelude, or a seek landing on the wrong song time.
  it("plays a music video's own song, starting it after the beats before the song", async () => {
    const play = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    const { container } = render(<StoryboardPlayer board={board} song={song} onTempTrack={() => {}} />);
    const audio = container.querySelector('audio');
    expect(audio.getAttribute('src')).toBe(song.src);
    expect(screen.getByText('starts at 0:03.50')).toBeTruthy();
    // No temp track controls: the song is the video's.
    expect(screen.queryByText('Add temp track')).toBeNull();
    Object.defineProperty(audio, 'duration', { configurable: true, value: 30 });
    await act(async () => { fireEvent.loadedMetadata(audio); });

    const scrub = screen.getByLabelText('Playhead');
    await act(async () => { fireEvent.change(scrub, { target: { value: '1' } }); });
    expect(screen.getByText('He presses play')).toBeTruthy();
    expect(audio.currentTime).toBe(0);
    expect(screen.queryByText('Here we go')).toBeNull();

    await act(async () => { fireEvent.change(scrub, { target: { value: '5' } }); });
    expect(audio.currentTime).toBeCloseTo(1.5, 5);
    expect(screen.getByText('Here we go')).toBeTruthy();
    // The animatic runs to the song's end, after the prelude.
    expect(screen.getByText('0:05.00 / 0:33.50')).toBeTruthy();
    expect(play).not.toHaveBeenCalled();
  });

  it('advances the prelude on the wall clock while mobile audio silently unlocks', async () => {
    const { audio, play, tick, finishUnlock } = renderPlayerWithMobileAudio();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(audio.muted).toBe(true);
    expect(audio.paused).toBe(false);

    audio.currentTime = 0.2;
    tick(1000);
    expect(screen.getByLabelText('Playhead').value).toBe('1');
    expect(screen.getByText('He presses play')).toBeTruthy();
    await finishUnlock();
    expect(audio.paused).toBe(true);
    expect(audio.muted).toBe(false);
    expect(audio.currentTime).toBe(0);

    tick(2500);
    expect(screen.getByText('The reels turn')).toBeTruthy();
    tick(3500);
    expect(screen.getByText('Skaters circle the rink')).toBeTruthy();
    expect(play).toHaveBeenCalledTimes(2);
    expect(audio.paused).toBe(false);
    expect(audio.muted).toBe(false);
  });

  it.each([
    ['reaching the song boundary', 0, (tick) => tick(3500)],
    ['scrubbing into the song', 1.5, () => fireEvent.change(screen.getByLabelText('Playhead'), { target: { value: '5' } })],
  ])('hands pending mobile audio to audible playback when %s', async (_action, songTime, enterSong) => {
    const { audio, tick, finishUnlock } = renderPlayerWithMobileAudio();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    enterSong(tick);
    expect(audio.currentTime).toBe(songTime);
    expect(audio.muted).toBe(false);

    await finishUnlock();
    expect(audio.currentTime).toBe(songTime);
    expect(audio.paused).toBe(false);
    audio.currentTime = songTime + 1;
    tick(4500);
    expect(screen.getByLabelText('Playhead').value).toBe(String(4.5 + songTime));
  });

  it('keeps a stale unlock from interrupting playback after Pause and Play', async () => {
    const nextUnlock = Promise.withResolvers();
    const { audio, finishUnlock } = renderPlayerWithMobileAudio(nextUnlock);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(audio.muted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await finishUnlock();
    expect(audio.muted).toBe(true);
    expect(audio.paused).toBe(false);
    await act(async () => { nextUnlock.resolve(); });
    expect(audio.paused).toBe(true);
    expect(audio.muted).toBe(false);
  });

  it('keeps intra-panel animation frames out of React state while updating DOM playhead and SongMarkers', () => {
    let now = 0;
    let frame = null;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frame = cb; return 1; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = null; });
    vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const tempBoard = {
      aspectRatio: '16:9',
      tempTrack: {
        filename: 'demo.wav',
        name: 'Demo Track',
        sections: [{ id: 'sec-1', label: 'Verse', at: 0 }],
        lines: [
          { id: 'l1', text: 'First lyric', at: 1 },
          { id: 'l2', text: 'Second lyric', at: 3 },
        ],
      },
      beats: [
        { id: 'b0', title: 'Prelude', beforeSong: true, musicalRole: null, panels: [panel('p0', 'Intro beat', 2)] },
        { id: 'b1', title: 'Main', musicalRole: 'verse', panels: [panel('p1', 'Panel one', 4), panel('p2', 'Panel two', 4)] },
      ],
    };

    const onRender = vi.fn();
    const { container } = render(
      <Profiler id="storyboard-player" onRender={onRender}>
        <StoryboardPlayer board={tempBoard} onTempTrack={() => {}} />
      </Profiler>,
    );
    const stage = within(container.querySelector('.bg-black'));

    const tick = (ms) => act(() => {
      now = ms;
      frame(now);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    onRender.mockClear();

    // Multiple frames inside the prelude panel: zero React commits, DOM updates, SongMarkers clamped to 0:00.00.
    for (const ms of [250, 500, 1000, 1500]) tick(ms);
    expect(onRender).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Playhead').value).toBe('1.5');
    expect(screen.getByText('0:01.50 / 0:10.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:00.00');

    // Cross into panel 1 (t=2.5s, songTime=0.5s): exactly one commit for panel transition.
    tick(2500);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(stage.getByText('Panel one')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:00.50');

    // Stay in panel 1 before lyric 1 (songTime=0.75s): zero additional commits.
    onRender.mockClear();
    tick(2750);
    expect(onRender).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:00.75');

    // Cross lyric 1 (t=3.0s, songTime=1.0s): commits for lyric transition.
    tick(3000);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(stage.getByText('First lyric')).toBeTruthy();

    // Multiple frames within panel 1 and lyric 1: zero commits.
    onRender.mockClear();
    for (const ms of [3200, 3600, 4200, 4800]) tick(ms);
    expect(onRender).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Playhead').value).toBe('4.8');
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:02.80');

    // Cross lyric 2 (t=5.0s, songTime=3.0s) and then panel 2 (t=6.0s): one commit each.
    tick(5000);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(stage.getByText('Second lyric')).toBeTruthy();

    onRender.mockClear();
    tick(6000);
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(stage.getByText('Panel two')).toBeTruthy();
    expect(screen.getByLabelText('Playhead').value).toBe('6');
  });

  it('handles duplicate lyric timestamps, zero-duration panel boundaries, and scrubbing', () => {
    const edgeBoard = {
      aspectRatio: '16:9',
      tempTrack: {
        filename: 'edge.wav',
        name: 'Edge Track',
        sections: [{ id: 'sec-zero', label: 'Start', at: 0 }],
        lines: [
          { id: 'l-a', text: 'First at two', at: 2 },
          { id: 'l-b', text: 'Last at two', at: 2 },
          { id: 'l-c', text: 'Earlier unsorted', at: 1 },
          { id: 'l-d', text: 'Unstamped', at: null },
        ],
      },
      beats: [
        // Unpinned beat before a beat pinned at 0 produces zero-duration panels at t=0.
        { id: 'b-zero', title: 'Zero', musicalRole: null, panels: [panel('pz', 'Skipped zero panel', 3)] },
        { id: 'b-live', title: 'Live', pin: 'sec-zero', musicalRole: 'chorus', panels: [panel('pl1', 'Active at zero', 4), panel('pl2', 'Second live panel', 4)] },
      ],
    };

    const { container } = render(<StoryboardPlayer board={edgeBoard} onTempTrack={() => {}} />);
    const stage = within(container.querySelector('.bg-black'));

    // Zero-duration panel at t=0 is skipped; first panel with end > 0 is active.
    expect(stage.getByText('Active at zero')).toBeTruthy();
    expect(stage.queryByText('Skipped zero panel')).toBeNull();

    const scrub = screen.getByLabelText('Playhead');
    fireEvent.change(scrub, { target: { value: '1' } });
    expect(scrub.value).toBe('1');
    expect(stage.getByText('Earlier unsorted')).toBeTruthy();

    // Duplicate timestamps at t=2 select the last matching entry in lines order.
    fireEvent.change(scrub, { target: { value: '2' } });
    expect(scrub.value).toBe('2');
    expect(stage.getByText('Last at two')).toBeTruthy();
    expect(stage.queryByText('First at two')).toBeNull();

    // Scrubbing to exact panel boundary t=4 advances to the second live panel.
    fireEvent.change(scrub, { target: { value: '4' } });
    expect(stage.getByText('Second live panel')).toBeTruthy();
    expect(screen.getByText('0:04.00 / 0:08.00')).toBeTruthy();

    // Scrubbing to end t=8 shows End.
    fireEvent.change(scrub, { target: { value: '8' } });
    expect(stage.getByText('End')).toBeTruthy();
  });

  it('preserves authoritative playhead and marks across paused temp-track replacement and constrains only after metadata resolves or errors', async () => {
    const onTempTrack = vi.fn(() => Promise.resolve());
    const makeBoard = (filename, name) => ({
      aspectRatio: '16:9',
      tempTrack: {
        filename,
        name,
        sections: [{ id: 'sec-chorus', label: 'Chorus', at: 6 }],
        lines: [{ id: 'l1', text: 'Tail lyric', at: 7 }],
      },
      beats: [
        { id: 'b1', title: 'Opening', musicalRole: 'verse', panels: [panel('p1', 'Short panel', 4)] },
      ],
    });

    const { container, rerender } = render(<StoryboardPlayer board={makeBoard('mix-v1.mp3', 'Mix v1')} onTempTrack={onTempTrack} />);
    const audio = container.querySelector('audio');
    Object.defineProperty(audio, 'duration', { configurable: true, value: 12 });
    fireEvent.loadedMetadata(audio);

    const scrub = screen.getByLabelText('Playhead');
    fireEvent.change(scrub, { target: { value: '8' } });
    expect(scrub.value).toBe('8');
    expect(screen.getByText('0:08.00 / 0:12.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:08.00');

    // Replace with another 12s mix (keeping section and lyric marks): slider clamps
    // provisionally to 4s while metadata loads, but authoritative playhead stays at 8s.
    rerender(<StoryboardPlayer board={makeBoard('mix-v2.mp3', 'Mix v2')} onTempTrack={onTempTrack} />);
    expect(scrub.max).toBe('4');
    expect(scrub.value).toBe('4');
    expect(screen.getByText('0:08.00 / 0:04.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:08.00');
    expect(screen.getByDisplayValue('Chorus')).toBeTruthy();

    // Restoring 12s metadata brings the slider back to 8s without losing position.
    Object.defineProperty(audio, 'duration', { configurable: true, value: 12 });
    fireEvent.loadedMetadata(audio);
    expect(scrub.max).toBe('12');
    expect(scrub.value).toBe('8');
    expect(screen.getByText('0:08.00 / 0:12.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:08.00');

    // Stamping a new section uses the preserved 8s playhead and retains existing marks.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Mark section at/ }));
    });
    expect(onTempTrack).toHaveBeenCalledWith(expect.objectContaining({
      filename: 'mix-v2.mp3',
      sections: expect.arrayContaining([
        expect.objectContaining({ id: 'sec-chorus', label: 'Chorus', at: 6 }),
        expect.objectContaining({ at: 8 }),
      ]),
      lines: [expect.objectContaining({ id: 'l1', text: 'Tail lyric', at: 7 })],
    }));

    // Replacing with a shorter 6s mix constrains playhead only after metadata resolves.
    rerender(<StoryboardPlayer board={makeBoard('mix-short.mp3', 'Short Mix')} onTempTrack={onTempTrack} />);
    expect(scrub.value).toBe('4');
    expect(screen.getByText('0:08.00 / 0:04.00')).toBeTruthy();
    Object.defineProperty(audio, 'duration', { configurable: true, value: 6 });
    fireEvent.loadedMetadata(audio);
    expect(scrub.max).toBe('6');
    expect(scrub.value).toBe('6');
    expect(screen.getByText('0:06.00 / 0:06.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:06.00');

    // Replacing with an unplayable mix constrains playhead to panelsEnd (4s) only after onError.
    rerender(<StoryboardPlayer board={makeBoard('mix-broken.mp3', 'Broken Mix')} onTempTrack={onTempTrack} />);
    expect(screen.getByText('0:06.00 / 0:04.00')).toBeTruthy();
    fireEvent.error(audio);
    expect(scrub.max).toBe('4');
    expect(scrub.value).toBe('4');
    expect(screen.getByText('0:04.00 / 0:04.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:04.00');
  });

  it('preserves playback and playhead through playing temp-track replacement and stops only if resolved metadata is shorter', () => {
    let now = 0;
    let frame = null;
    let paused = true;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frame = cb; return 1; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = null; });

    const makeBoard = (filename, name) => ({
      aspectRatio: '16:9',
      tempTrack: {
        filename,
        name,
        sections: [{ id: 'sec-chorus', label: 'Chorus', at: 6 }],
        lines: [{ id: 'l1', text: 'Tail lyric', at: 7 }],
      },
      beats: [
        { id: 'b1', title: 'Opening', musicalRole: 'verse', panels: [panel('p1', 'Short panel', 4)] },
      ],
    });

    const { container, rerender } = render(<StoryboardPlayer board={makeBoard('mix-v1.mp3', 'Mix v1')} onTempTrack={() => {}} />);
    const audio = container.querySelector('audio');
    Object.defineProperty(audio, 'duration', { configurable: true, value: 12 });
    vi.spyOn(audio, 'paused', 'get').mockImplementation(() => paused);
    const play = vi.spyOn(audio, 'play').mockImplementation(() => {
      paused = false;
      return Promise.resolve();
    });
    vi.spyOn(audio, 'pause').mockImplementation(() => { paused = true; });
    fireEvent.loadedMetadata(audio);

    const tick = (ms) => act(() => {
      now = ms;
      frame(now);
    });

    const scrub = screen.getByLabelText('Playhead');
    fireEvent.change(scrub, { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(play).toHaveBeenCalledTimes(1);
    expect(audio.currentTime).toBe(8);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();

    audio.currentTime = 8.2;
    tick(200);
    expect(scrub.value).toBe('8.2');
    expect(screen.getByText('0:08.20 / 0:12.00')).toBeTruthy();

    // Replace audio source while playing in the audio tail: playback stays active
    // and authoritative playhead advances across pending frames without clamping to 4s.
    rerender(<StoryboardPlayer board={makeBoard('mix-v2.mp3', 'Mix v2')} onTempTrack={() => {}} />);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    expect(scrub.value).toBe('4');
    expect(screen.getByText('0:08.20 / 0:04.00')).toBeTruthy();

    tick(500);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    expect(scrub.value).toBe('4');
    expect(screen.getByText('0:08.50 / 0:04.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:08.50');

    // Once replacement metadata resolves at 12s, slider restores and new audio cues at 8.5s.
    Object.defineProperty(audio, 'duration', { configurable: true, value: 12 });
    fireEvent.loadedMetadata(audio);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    expect(scrub.max).toBe('12');
    expect(scrub.value).toBe('8.5');
    expect(screen.getByText('0:08.50 / 0:12.00')).toBeTruthy();
    expect(audio.currentTime).toBeCloseTo(8.5, 5);
    expect(play).toHaveBeenCalledTimes(2);

    audio.currentTime = 9;
    tick(1000);
    expect(scrub.value).toBe('9');
    expect(screen.getByText('0:09.00 / 0:12.00')).toBeTruthy();

    // Replacing while playing with a shorter 6s mix stops playback and constrains to 6s once metadata resolves.
    rerender(<StoryboardPlayer board={makeBoard('mix-short.mp3', 'Short Mix')} onTempTrack={() => {}} />);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    Object.defineProperty(audio, 'duration', { configurable: true, value: 6 });
    fireEvent.loadedMetadata(audio);
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    expect(scrub.max).toBe('6');
    expect(scrub.value).toBe('6');
    expect(screen.getByText('0:06.00 / 0:06.00')).toBeTruthy();
  });

  it('keeps Pause enabled during playing temp-track replacement on an audio-only board with provisional duration 0', () => {
    let now = 0;
    let frame = null;
    let paused = true;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frame = cb; return 1; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = null; });

    const makeAudioOnlyBoard = (filename, name) => ({
      aspectRatio: '16:9',
      tempTrack: {
        filename,
        name,
        sections: [{ id: 'sec-intro', label: 'Intro', at: 2 }],
        lines: [],
      },
      beats: [],
    });

    const { container, rerender } = render(<StoryboardPlayer board={makeAudioOnlyBoard('audio-v1.mp3', 'Audio v1')} onTempTrack={() => {}} />);
    const audio = container.querySelector('audio');
    Object.defineProperty(audio, 'duration', { configurable: true, value: 12 });
    vi.spyOn(audio, 'paused', 'get').mockImplementation(() => paused);
    const play = vi.spyOn(audio, 'play').mockImplementation(() => {
      paused = false;
      return Promise.resolve();
    });
    vi.spyOn(audio, 'pause').mockImplementation(() => { paused = true; });
    fireEvent.loadedMetadata(audio);

    const tick = (ms) => act(() => {
      now = ms;
      frame(now);
    });

    const scrub = screen.getByLabelText('Playhead');
    fireEvent.change(scrub, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(play).toHaveBeenCalledTimes(1);

    audio.currentTime = 5.4;
    tick(400);
    expect(screen.getByText('0:05.40 / 0:12.00')).toBeTruthy();

    // Replace temp track while playing on an empty-panel board: provisional duration is 0,
    // playback continues, and Pause must stay enabled so the user can pause immediately.
    rerender(<StoryboardPlayer board={makeAudioOnlyBoard('audio-v2.mp3', 'Audio v2')} onTempTrack={() => {}} />);
    const pauseButton = screen.getByRole('button', { name: 'Pause' });
    expect(pauseButton.disabled).toBe(false);
    expect(scrub.max).toBe('0');
    expect(screen.getByText('0:05.40 / 0:00.00')).toBeTruthy();

    // Advance one pending frame, then click Pause before replacement metadata arrives.
    tick(700);
    expect(screen.getByText('0:05.70 / 0:00.00')).toBeTruthy();
    fireEvent.click(pauseButton);

    const playButton = screen.getByRole('button', { name: 'Play' });
    expect(playButton.disabled).toBe(true);
    expect(frame).toBeNull();

    // Once replacement metadata resolves at 12s, playhead restores at 5.7s, Play re-enables,
    // and playback stays paused instead of auto-resuming.
    Object.defineProperty(audio, 'duration', { configurable: true, value: 12 });
    fireEvent.loadedMetadata(audio);
    expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false);
    expect(scrub.max).toBe('12');
    expect(scrub.value).toBe('5.7');
    expect(screen.getByText('0:05.70 / 0:12.00')).toBeTruthy();
    expect(play).toHaveBeenCalledTimes(1);
  });
});
