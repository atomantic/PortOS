import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, within, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { MemoryRouter } from '../../../lib/router/index.js';
import * as musicVideoApi from '../../../services/apiMusicVideo.js';
import ShotTimeline from './ShotTimeline.jsx';
import { ArrowLeftToLine, Trash2 } from '../../icons';

// The effect tiles paint with the render's canvas painter, which needs a real 2D canvas.
vi.mock('../../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({ createMusicVideoGlitchPainter: () => () => {} }));

const project = {
  id: 'mv-1',
  audioAnalysis: { durationSec: 20, sections: [{ label: 'Verse', startSec: 0, endSec: 10 }] },
  lyricCues: [{ id: 'c1', text: 'An example line', startSec: 1, endSec: 3 }],
  scenes: [
    { sceneId: 's2', order: 1, startSec: 4, endSec: 12 },
    { sceneId: 's1', order: 0, startSec: 0, endSec: 4, referenceImageId: 'frame-a.png' },
    { sceneId: 's3', order: 2, startSec: null, endSec: null },
  ],
};
const shotName = (scene) => `Shot ${scene.sceneId}`;
const clips = () => within(screen.getByRole('group', { name: 'Shots' })).getAllByRole('button');
const widthOf = (el) => parseFloat(el.style.width);

// The view is 400 px wide, so 20 s fits at 20 px a second.
let clientWidth;
beforeEach(() => {
  clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
});
afterEach(() => {
  vi.useRealTimers();
  clientWidth.mockRestore();
});

describe('ShotTimeline', () => {
  it('shows distinct starts in the same clip, falls back on error and replaces a retimed frame', () => {
    const first = '/data/video-poster-thumbnails/clip.at-15.webp';
    const second = '/data/video-poster-thumbnails/clip.at-25.webp';
    const posters = new Map([['s1', first], ['s2', second]]);
    const { rerender } = render(<ShotTimeline project={project} posters={posters} />);
    const images = () => clips().map((clip) => clip.querySelector('img'));
    expect(images().map((image) => image.getAttribute('src'))).toEqual([first, second]);
    fireEvent.error(images()[1]);
    expect(images()[1]).toHaveAttribute('src', '/data/video-thumbnails/clip.jpg');
    const moved = '/data/video-poster-thumbnails/clip.at-28.webp';
    rerender(<ShotTimeline project={project} posters={new Map([['s1', first], ['s2', moved]])} />);
    expect(images()[1]).toHaveAttribute('src', moved);
  });

  // Uniquely catches a clip drawn out of song order or off its span, and a tap that stops opening the shot.
  it('lays the shots out in song order, as wide as they run, and opens one on tap', () => {
    const onOpenShot = vi.fn();
    render(<ShotTimeline project={project} activeSceneId="s2" shotName={shotName} onOpenShot={onOpenShot} onSeek={() => {}} />);
    const [first, second] = clips();
    expect(first).toHaveAccessibleName('Open Shot s1, 0:00.00 to 0:04.00');
    expect([first.style.left, widthOf(first)]).toEqual(['0px', 80]);
    expect([second.style.left, widthOf(second)]).toEqual(['80px', 160]);
    expect(first.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/frame-a.webp');
    expect(first.querySelector('img')).toHaveAttribute('loading', 'lazy');
    fireEvent.error(first.querySelector('img'));
    expect(first.querySelector('img')).toHaveAttribute('src', '/data/images/frame-a.png');
    expect(second).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(first);
    expect(onOpenShot).toHaveBeenCalledWith(project.scenes[1]);
    // A shot with no time is still reachable, apart from the clock.
    fireEvent.click(within(screen.getByRole('group', { name: 'Shots off the timeline' })).getByRole('button', { name: 'Shot s3' }));
    expect(onOpenShot).toHaveBeenLastCalledWith(project.scenes[2]);
  });

  // #27408: compact toolbars hide some action labels. All actions keep their accessible names and tooltips.
  it('keeps merge labels visible and destructive toolbar actions named', () => {
    const shotActions = [
      { id: 'merge-previous', label: 'Merge with previous', icon: ArrowLeftToLine, tone: 'danger', title: 'Shot s2: Remove the previous shot', onSelect: () => {} },
      { id: 'merge-next', label: 'Merge with next', icon: ArrowLeftToLine, tone: 'danger', title: 'Shot s2: No next shot', disabled: true, onSelect: () => {} },
      { id: 'remove', label: 'Remove shot', icon: Trash2, tone: 'danger', title: 'Shot s2: delete it', onSelect: () => {} },
    ];
    render(<ShotTimeline project={project} activeSceneId="s2" shotName={shotName} onOpenShot={() => {}} onSeek={() => {}}
      shotActions={shotActions} onReorder={() => {}} />);
    const previous = screen.getByRole('button', { name: 'Merge with previous' });
    expect(previous).toHaveAttribute('title', 'Shot s2: Remove the previous shot');
    expect(previous).toHaveClass('text-port-error');
    expect(within(previous).getByText('Merge', { exact: true })).not.toHaveClass('@max-[60rem]:sr-only');
    const next = screen.getByRole('button', { name: 'Merge with next' });
    expect(next).toBeDisabled();
    expect(next).toHaveClass('text-port-error');
    expect(within(next).getByText('Merge', { exact: true })).not.toHaveClass('@max-[60rem]:sr-only');
    expect(screen.getByRole('button', { name: 'Remove shot' })).toHaveClass('text-port-error');
    expect(screen.getByRole('button', { name: 'Move earlier' })).toHaveAttribute('title', 'Move shot earlier in the timeline');
    expect(screen.getByRole('button', { name: 'Move later' })).toHaveAttribute('title', 'Move shot later in the timeline');
    for (const name of ['Move earlier', 'Move later']) {
      expect(within(screen.getByRole('button', { name })).getByText('Move', { exact: true })).toBeVisible();
    }
    expect(screen.getByRole('group', { name: 'Reorder shot' })).toBeInTheDocument();
  });

  // Uniquely catches the ruler seeking to the wrong song time at a zoom, and a zoom that loses the playhead.
  it('moves named tracks as a saved display order without editing the project', () => {
    const fixture = { ...project, id: 'track-order-fixture' };
    const onReorder = vi.fn();
    const onEditAudioLayers = vi.fn();
    const trackIds = () => [...document.querySelectorAll('[data-timeline-track-label]')].map(row => row.dataset.timelineTrackLabel);
    const props = { project: fixture, onReorder, onEditAudioLayers };
    const { unmount } = render(<ShotTimeline {...props} />);
    expect(trackIds()).toEqual(['time', 'sections', 'shots', 'cue:Lyrics:0']);
    fireEvent.click(screen.getByRole('button', { name: 'Track order' }));
    const drawer = within(screen.getByRole('dialog', { name: 'Arrange timeline tracks' }));
    expect(drawer.queryByText('Time')).not.toBeInTheDocument();
    fireEvent.click(drawer.getByRole('button', { name: 'Move Shots up' }));
    expect(trackIds()).toEqual(['time', 'shots', 'sections', 'cue:Lyrics:0']);
    expect(drawer.getByRole('button', { name: 'Move Shots up' })).toHaveAttribute('aria-disabled', 'true');
    expect(onReorder).not.toHaveBeenCalled();
    expect(onEditAudioLayers).not.toHaveBeenCalled();
    fireEvent.click(drawer.getByRole('button', { name: 'Done' }));
    unmount();

    render(<ShotTimeline {...props} />);
    expect(trackIds()).toEqual(['time', 'shots', 'sections', 'cue:Lyrics:0']);
    fireEvent.click(screen.getByRole('button', { name: 'Track order' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset track order' }));
    expect(trackIds()).toEqual(['time', 'sections', 'shots', 'cue:Lyrics:0']);
    cleanup();
  });

  it('flips a mirrored shot\'s picture on its filmstrip tile, as the render does', () => {
    const mirrored = { ...project, scenes: project.scenes.map((scene) => (scene.sceneId === 's1' ? { ...scene, mirror: true } : scene)) };
    render(<ShotTimeline project={mirrored} activeSceneId="s2" shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} />);
    const [first] = clips();
    expect(first.querySelector('img').style.transform).toBe('scaleX(-1)');
  });

  it('seeks the player where the ruler is tapped, at the current zoom', () => {
    const onSeek = vi.fn();
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={onSeek} />);
    const ruler = screen.getByRole('slider', { name: 'Seek' });
    fireEvent.pointerDown(ruler, { clientX: 100, pointerId: 1, button: 0 });
    expect(onSeek).toHaveBeenLastCalledWith(5);
    fireEvent.pointerUp(ruler, { pointerId: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    // The zoom kept 0:05 under the playhead (100 px into the view), so the view now starts 50 px in.
    expect(screen.getByTestId('shot-timeline-scroller').scrollLeft).toBe(50);
    fireEvent.pointerDown(ruler, { clientX: 90, pointerId: 2, button: 0 });
    expect(onSeek).toHaveBeenLastCalledWith(4.667);
  });

  // Uniquely catches zoom not rescaling the clips, or running past its two ends.
  it('zooms in and out between the whole song and a frame per 10 px', () => {
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} />);
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    const zoomOut = screen.getByRole('button', { name: 'Zoom out' });
    expect(zoomOut).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fit the whole song' })).toBeDisabled();
    fireEvent.click(zoomIn);
    expect(widthOf(clips()[0])).toBe(120);
    fireEvent.click(zoomOut);
    expect(widthOf(clips()[0])).toBe(80);
    expect(zoomOut).toBeDisabled();
    for (let i = 0; i < 8; i += 1) fireEvent.click(zoomIn);
    expect(widthOf(clips()[0])).toBe(960);
    expect(zoomIn).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Fit the whole song' }));
    expect(widthOf(clips()[0])).toBe(80);
  });

  // Uniquely catches the playhead losing the player's clock (position, readout, the shot on screen).
  it('follows the player clock with the playhead, the readout and the shot on screen', async () => {
    let t = 0;
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} songClock={() => ({ t, playing: true })} />);
    t = 6;
    await waitFor(() => expect(screen.getByTestId('shot-timeline-playhead').style.transform).toBe('translateX(120px)'));
    expect(screen.getByLabelText('Playhead time')).toHaveTextContent('0:06.00');
    await waitFor(() => expect(clips()[1]).toHaveAttribute('aria-current', 'true'));
    expect(clips()[0]).not.toHaveAttribute('aria-current');
  });

  it('shows the playhead shot number even when the filmstrip is too narrow to label it', async () => {
    clientWidth.mockReturnValue(80);
    let t = 1;
    let unknownSongOffset = false;
    const props = { project, activeSceneId: 's2', songClock: () => ({ t, playing: false, unknownSongOffset }) };
    const { rerender } = render(<ShotTimeline {...props} />);
    const badge = screen.getByTitle('Shot at the playhead');
    await waitFor(() => expect(badge).toHaveTextContent(/^Shot 1$/));
    expect(clips()[0]).not.toHaveTextContent('1');

    t = 6;
    await waitFor(() => expect(badge).toHaveTextContent(/^Shot 2$/));
    unknownSongOffset = true;
    await waitFor(() => expect(badge).toHaveTextContent('No shot'));
    unknownSongOffset = false;
    await waitFor(() => expect(badge).toHaveTextContent(/^Shot 2$/));

    const edited = { ...project, scenes: project.scenes.map((shot) => (
      shot.sceneId === 's2' ? { ...shot, startSec: 8 } : shot
    )) };
    rerender(<ShotTimeline {...props} project={edited} />);
    await waitFor(() => expect(badge).toHaveTextContent('No shot'));
  });

  it('loops at a media end, rearms on landing, and restores play from the playhead when off', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const frame = () => act(() => { vi.advanceTimersToNextFrame(); });
    const onPreview = vi.fn();
    const range = { start: 2.125, end: 9, loop: true };
    let reading = { t: 8.999, playing: true, start: 2, end: 9 };
    const props = { project, onPreview, songClock: () => reading };
    const { rerender } = render(<ShotTimeline {...props} range={range} />);
    frame();
    expect(onPreview).not.toHaveBeenCalled();
    reading = { ...reading, t: 9, playing: false, ended: true };
    frame();
    frame();
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(2.125, true, true);
    reading = { ...reading, t: 2.125, playing: true, ended: false };
    frame();
    reading = { ...reading, t: 9 };
    frame();
    expect(onPreview).toHaveBeenCalledTimes(2);
    rerender(<ShotTimeline {...props} range={{ ...range, loop: false }} />);
    reading = { ...reading, playing: false };
    frame();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(onPreview).toHaveBeenLastCalledWith(9, true);
  });

  // A status row that waits for the next frame moves the range handles under a pointer.
  it('reports the missing song preview in the same render a range becomes valid', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const props = { project, onRangeChange: () => {} };
    const { rerender } = render(<MemoryRouter><ShotTimeline {...props} range={{ start: 6, end: 6 }} /></MemoryRouter>);
    act(() => { vi.advanceTimersToNextFrame(); });
    rerender(<MemoryRouter><ShotTimeline {...props} range={{ start: 6, end: 6.2 }} /></MemoryRouter>);
    expect(screen.getByText('Open a song preview to loop the range.')).toBeInTheDocument();
  });

  // Uniquely catches a dragged cut saving the wrong shot, edge or time, or snapping back before its save lands.
  it('drags a cut to a frame, shows both shots meeting there, and saves it', async () => {
    let settle;
    const onMoveCut = vi.fn(() => new Promise((resolve) => { settle = resolve; }));
    const onSeek = vi.fn();
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={onSeek} onMoveCut={onMoveCut} />);
    // At the fit zoom (20 px a second) both shots are wide enough to grab the cut between them.
    const cut = screen.getByRole('slider', { name: 'Cut after Shot s1' });
    expect(cut).toHaveAttribute('aria-valuenow', '4');
    fireEvent.pointerDown(cut, { clientX: 80, pointerId: 1, button: 0 });
    fireEvent.pointerMove(cut, { clientX: 101, pointerId: 1 });
    expect(screen.getByText('Cut 0:05.04 (+1.04s)')).toBeInTheDocument();
    expect(clips().map(widthOf)).toEqual([100.84, 139.16]);
    fireEvent.pointerUp(cut, { pointerId: 1 });
    expect(onMoveCut).toHaveBeenCalledWith('s1', 'end', 5.042);
    expect(onSeek).toHaveBeenLastCalledWith(5.042);
    // Until the save lands the cut stays where it was dropped.
    expect(widthOf(clips()[0])).toBe(100.84);
    settle();
    await waitFor(() => expect(widthOf(clips()[0])).toBe(80));
  });

  it('nudges a focused cut a frame with the arrow keys, and offers no cut handles without a save action', () => {
    const onMoveCut = vi.fn(() => Promise.resolve());
    const { unmount } = render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} onMoveCut={onMoveCut} />);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Cut after Shot s1' }), { key: 'ArrowLeft' });
    expect(onMoveCut).toHaveBeenCalledWith('s1', 'end', 3.958);
    unmount();
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} />);
    expect(screen.queryByRole('slider', { name: /^Cut after/ })).not.toBeInTheDocument();
  });

  it('navigates timed shots from the playhead without reordering, even when another shot is selected', async () => {
    const onReorder = vi.fn();
    let t = 1;
    const onOpenShot = vi.fn((shot) => { t = shot.startSec; });
    render(<ShotTimeline project={project} activeSceneId="s2" shotName={shotName}
      onOpenShot={onOpenShot} onReorder={onReorder} songClock={() => ({ t, playing: false })} />);
    const navigation = within(screen.getByRole('group', { name: 'Timeline shot navigation' }));
    const previous = navigation.getByRole('button', { name: 'Previous shot on timeline' });
    const next = navigation.getByRole('button', { name: 'Next shot on timeline' });
    await waitFor(() => expect(clips()[0]).toHaveAttribute('aria-current', 'true'));
    expect(previous).toBeDisabled();
    fireEvent.click(next);
    expect(onOpenShot).toHaveBeenLastCalledWith(project.scenes[0]);
    await waitFor(() => expect(next).toBeDisabled());
    fireEvent.click(previous);
    expect(onOpenShot).toHaveBeenLastCalledWith(project.scenes[1]);
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('seeks without auto-opening the shot editor when onSeek and onOpenShot are provided without onNavigateShot', async () => {
    let t = 1;
    const onSeek = vi.fn((sec) => { t = sec; });
    const onOpenShot = vi.fn();
    render(<ShotTimeline project={project} activeSceneId="s1" shotName={shotName}
      onSeek={onSeek} onOpenShot={onOpenShot} songClock={() => ({ t, playing: false })} />);
    const navigation = within(screen.getByRole('group', { name: 'Timeline shot navigation' }));
    const previous = navigation.getByRole('button', { name: 'Previous shot on timeline' });
    const next = navigation.getByRole('button', { name: 'Next shot on timeline' });
    await waitFor(() => expect(clips()[0]).toHaveAttribute('aria-current', 'true'));
    expect(previous).toBeDisabled();
    fireEvent.click(next);
    expect(onSeek).toHaveBeenLastCalledWith(4);
    expect(onOpenShot).not.toHaveBeenCalled();
    await waitFor(() => expect(clips()[1]).toHaveAttribute('aria-current', 'true'));
    expect(next).toBeDisabled();
    fireEvent.click(previous);
    expect(onSeek).toHaveBeenLastCalledWith(0);
    expect(onOpenShot).not.toHaveBeenCalled();
  });

  it('labels reordering separately from playback and moves the selected shot in either direction', () => {
    const onReorder = vi.fn();
    const onSeek = vi.fn();
    const onOpenShot = vi.fn();
    const props = { project, shotName, onOpenShot, onSeek, onReorder, onPreview: vi.fn() };
    const { rerender } = render(<ShotTimeline {...props} activeSceneId="s2" />);
    const controls = within(screen.getByRole('group', { name: 'Reorder shot' }));
    expect(controls.getByText('Reorder shot')).toBeVisible();
    expect(controls.getByRole('button', { name: 'Move later' })).toBeDisabled();
    fireEvent.click(controls.getByRole('button', { name: 'Move earlier' }));
    expect(onReorder).toHaveBeenLastCalledWith(1, 0);

    rerender(<ShotTimeline {...props} activeSceneId="s1" />);
    expect(controls.getByRole('button', { name: 'Move earlier' })).toBeDisabled();
    fireEvent.click(controls.getByRole('button', { name: 'Move later' }));
    expect(onReorder).toHaveBeenLastCalledWith(0, 1);
    expect(onSeek).not.toHaveBeenCalled();
    expect(onOpenShot).not.toHaveBeenCalled();
    expect(props.onPreview).not.toHaveBeenCalled();
  });

  it('reorders a clip dragged onto another without opening it', () => {
    const onReorder = vi.fn();
    const onOpenShot = vi.fn();
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={onOpenShot} onSeek={() => {}} onReorder={onReorder} />);
    const [first] = clips();
    fireEvent.pointerDown(first, { clientX: 40, pointerId: 3, button: 0, pointerType: 'mouse' });
    fireEvent.pointerMove(first, { clientX: 200, pointerId: 3, pointerType: 'mouse' });
    fireEvent.pointerUp(first, { clientX: 200, pointerId: 3, pointerType: 'mouse' });
    fireEvent.click(first);
    expect(onReorder).toHaveBeenLastCalledWith(0, 1);
    expect(onOpenShot).not.toHaveBeenCalled();
    // A touch press never starts a reorder: it pans the view, and a tap still opens the shot.
    fireEvent.pointerDown(first, { clientX: 40, pointerId: 4, button: 0, pointerType: 'touch' });
    fireEvent.pointerMove(first, { clientX: 200, pointerId: 4, pointerType: 'touch' });
    fireEvent.pointerUp(first, { clientX: 200, pointerId: 4, pointerType: 'touch' });
    expect(onReorder).toHaveBeenCalledTimes(1);
  });

  // Uniquely catches an effect drawn off its moment, a drag saving song seconds or losing the shot's other effects, and a tap that stops opening the controls.
  it('shows each shot\'s effects on a track, drags an in-shot effect along its shot, and configures them in place', () => {
    const onEditShot = vi.fn();
    const withEffects = { ...project, scenes: project.scenes.map((scene) => (scene.sceneId === 's2'
      ? { ...scene, transitionIn: 'light-leak', glitches: [{ atSec: 2, style: 'gate-jump' }, { atSec: 6, style: 'color-block', strength: 0.5 }] } : scene)) };
    render(<ShotTimeline project={withEffects} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} effectOptions={{}} onEditShot={onEditShot} />);
    const track = screen.getByRole('group', { name: 'In-shot effects' });
    expect(within(track).getByRole('button', { name: 'In-shot effects of Shot s1: none' })).toBeInTheDocument();
    const lane = within(track).getByRole('button', { name: /^In-shot effects of Shot s2: .+, .+$/ });
    // Each kind of effect has its own labeled row; a kind the video never uses has none.
    expect(within(screen.getByRole('group', { name: 'Transitions' })).getByRole('button', { name: /into Shot s2$/ })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Cut effects' })).not.toBeInTheDocument();
    const [first] = within(track).getAllByRole('slider');
    // Shot s2 starts at 0:04, so its effect 2 s in sits at 0:06: 120 px at 20 px a second.
    expect(first.style.left).toBe('120px');
    fireEvent.pointerDown(first, { clientX: 120, pointerId: 1, button: 0 });
    fireEvent.pointerMove(first, { clientX: 150, pointerId: 1 });
    expect(first.style.left).toBe('150px');
    fireEvent.pointerUp(first, { clientX: 150, pointerId: 1 });
    expect(onEditShot).toHaveBeenLastCalledWith('s2', { glitches: [{ atSec: 3.5, style: 'gate-jump' }, { atSec: 6, style: 'color-block', strength: 0.5 }] });
    expect(screen.queryByRole('region', { name: 'Effects of Shot s2' })).not.toBeInTheDocument();
    // A press that never moves is a tap: it opens the shot's effect controls under the timeline.
    fireEvent.pointerDown(first, { clientX: 120, pointerId: 2, button: 0 });
    fireEvent.pointerUp(first, { clientX: 120, pointerId: 2 });
    // Tapping a marker again keeps them open; only the lane closes them.
    fireEvent.pointerDown(first, { clientX: 120, pointerId: 3, button: 0 });
    fireEvent.pointerUp(first, { clientX: 120, pointerId: 3 });
    const panel = screen.getByRole('region', { name: 'Effects of Shot s2' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove effect 1' }));
    expect(onEditShot).toHaveBeenLastCalledWith('s2', { glitches: [{ atSec: 6, style: 'color-block', strength: 0.5 }] });
    fireEvent.click(lane);
    expect(screen.queryByRole('region', { name: 'Effects of Shot s2' })).not.toBeInTheDocument();
  });

  // Uniquely catches a new effect landing on the wrong shot or at song time instead of shot time.
  it('adds an effect at the playhead to the shot on screen', async () => {
    const onEditShot = vi.fn();
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} effectOptions={{}} onEditShot={onEditShot}
      songClock={() => ({ t: 7, playing: false })} />);
    const add = screen.getByRole('button', { name: 'Add an effect at the playhead' });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    expect(onEditShot).toHaveBeenCalledWith('s2', { glitches: [{ atSec: 3, style: 'color-block' }] });
    expect(screen.getByRole('region', { name: 'Effects of Shot s2' })).toBeInTheDocument();
  });

  // Uniquely catches a paused playhead that runs up to a new effect, over the cut and into the shot before (#28721).
  it('adds effects to the shot and frame on screen from a playhead paused just after a cut, and rests on a selected one', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    let clock;
    const pauseAt = (t) => { clock = { t, playing: false }; act(() => { vi.advanceTimersByTime(100); }); };
    const edits = [];
    function Board() {
      const [scenes, setScenes] = useState(project.scenes);
      return <ShotTimeline project={{ ...project, scenes }} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} effectOptions={{}} songClock={() => clock}
        onEditShot={(sceneId, patch) => {
          edits.push([sceneId, patch.glitches.at(-1).atSec]);
          setScenes((list) => list.map((scene) => (scene.sceneId === sceneId ? { ...scene, ...patch } : scene)));
        }} onPreview={(t, playing) => { clock = { t, playing }; }} />;
    }
    pauseAt(4.2);
    render(<Board />);
    const add = () => { fireEvent.click(screen.getByRole('button', { name: 'Add an effect at the playhead' })); pauseAt(clock.t); };
    pauseAt(4.2);
    add();
    add();
    // 4.2 s is in film frame 100, the fifth of the shot: the effects start there and the playhead stays on it.
    expect(edits).toEqual([['s2', 0.167], ['s2', 0.167]]);
    expect(clock).toEqual({ t: 4.2, playing: false });

    // Selected from the shot before, an effect brings the playhead to its first frame, and one added there joins it.
    pauseAt(1);
    const marker = document.querySelector('[data-effect-id="s2:0"]');
    fireEvent.pointerDown(marker, { clientX: 84, pointerId: 1, button: 0 });
    fireEvent.pointerUp(marker, { clientX: 84, pointerId: 1 });
    expect([Math.floor(clock.t * 24), clock.playing]).toEqual([100, false]);
    pauseAt(clock.t);
    add();
    expect(edits.at(-1)).toEqual(['s2', 0.167]);
  });

  // Uniquely catches a dragged end saving the wrong field (or moving the start), and a selection that autoplays, a play/pause control that misses the loop, and a loop that never jumps back.
  it('trims an in-shot effect by its end, swaps its style in place, cues it without playing, and loops it once played', () => {
    // The playhead loop runs on animation frames and times its loop-back jump with performance.now(); both are driven by hand so no wall-clock or machine load decides the outcome (#16580).
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    const frames = (ms) => act(() => { vi.advanceTimersByTime(ms); });
    const onEditShot = vi.fn();
    const onPreview = vi.fn();
    let clock = { t: 0, playing: false };
    const withEffect = { ...project, scenes: project.scenes.map((scene) => (scene.sceneId === 's2'
      ? { ...scene, glitches: [{ atSec: 2, style: 'gate-jump', lengthSec: 1 }] } : scene)) };
    render(<ShotTimeline project={withEffect} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} effectOptions={{}}
      onEditShot={onEditShot} onPreview={onPreview} songClock={() => clock} />);
    // At 20 px a second the 1 s effect at 0:06 runs from 120 px to 140 px; its end drags 20 px (1 s) later.
    const end = screen.getByRole('slider', { name: /^End of .+ in Shot s2$/ });
    expect(end.style.left).toBe('140px');
    fireEvent.pointerDown(end, { clientX: 140, pointerId: 1, button: 0 });
    fireEvent.pointerMove(end, { clientX: 160, pointerId: 1 });
    fireEvent.pointerUp(end, { clientX: 160, pointerId: 1 });
    expect(onEditShot).toHaveBeenLastCalledWith('s2', { glitches: [{ atSec: 2, style: 'gate-jump', lengthSec: 2 }] });

    const body = document.querySelector('[data-effect-id="s2:0"]');
    fireEvent.pointerDown(body, { clientX: 125, pointerId: 2, button: 0 });
    fireEvent.pointerUp(body, { clientX: 125, pointerId: 2 });
    // Selecting it while paused rests on its first frame, without playing.
    expect(onPreview).toHaveBeenLastCalledWith(6.021, false);
    expect(screen.getByLabelText('Effect 1 style').closest('li')).toHaveAttribute('aria-current', 'true');
    const styles = screen.getByRole('group', { name: 'Style of effect 1' });
    expect(within(styles).getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent)).toEqual([
      'VHS and tape', 'Light leaks and film', 'Camera and optics', 'CRT display',
    ]);
    const other = within(styles).getByRole('button', { name: 'Beam slit', pressed: false });
    fireEvent.click(other);
    expect(onEditShot).toHaveBeenLastCalledWith('s2', { glitches: [{ atSec: 2, style: 'beam-slit', lengthSec: 1 }] });
    expect(onPreview).toHaveBeenCalledTimes(2);
    // Play from a playhead outside the loop starts the loop; Space does the same as the button.
    fireEvent.keyDown(window, { code: 'Space', key: ' ' });
    expect(onPreview).toHaveBeenLastCalledWith(5.25, true);
    // Playing past the effect (0:06 + 1 s + the lead) jumps back before it.
    clock = { t: 7.9, playing: true };
    frames(100);
    expect(onPreview).toHaveBeenCalledTimes(4);
    expect(onPreview).toHaveBeenLastCalledWith(5.25, true);
    // While it plays the button pauses where the playhead is.
    clock = { t: 6.5, playing: true };
    frames(100);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(onPreview).toHaveBeenLastCalledWith(6.5, false);
  });

  it('keeps a whole-shot signal on screen, locking its marker and looping from the shot boundary', () => {
    const onEditShot = vi.fn();
    const onPreview = vi.fn();
    const t = 1;
    const scene = { ...project.scenes[0], glitches: [{ atSec: 2, style: 'signal-tune', wholeShot: true }] };
    render(<ShotTimeline project={{ ...project, scenes: [scene, project.scenes[1]] }} shotName={shotName}
      effectOptions={{}} onEditShot={onEditShot} onPreview={onPreview} songClock={() => ({ t, playing: false })} />);
    const marker = screen.getByRole('button', { name: 'Signal tuning in Shot s2, whole shot' });
    expect([marker.style.left, widthOf(marker)]).toEqual(['80px', 160]);
    expect(document.querySelectorAll('[role="slider"][aria-label*="Signal tuning"]')).toHaveLength(0);
    fireEvent.click(marker);
    expect(onPreview).toHaveBeenLastCalledWith(4, false);
    expect(screen.getByLabelText('Effect 1 Whole shot')).toBeChecked();
    fireEvent.keyDown(window, { code: 'Space', key: ' ' });
    expect(onPreview).toHaveBeenLastCalledWith(4, true);
    fireEvent.change(screen.getByLabelText('Effect 1 Intensity'), { target: { value: '42' } });
    expect(onEditShot).not.toHaveBeenCalled();
    fireEvent.pointerUp(screen.getByLabelText('Effect 1 Intensity'));
    expect(onEditShot).toHaveBeenCalledExactlyOnceWith('s2', { glitches: [{
      ...scene.glitches[0], tuning: expect.objectContaining({ amount: 42 }),
    }] });
  });

  it('cues a fractional cut on its first rendered signal frame, even at the shot start', () => {
    const onPreview = vi.fn();
    const scene = { ...project.scenes[0], startSec: 4.2, glitches: [{ atSec: 1, style: 'signal-tune', wholeShot: true }] };
    render(<ShotTimeline project={{ ...project, scenes: [scene, project.scenes[1]] }} shotName={shotName}
      effectOptions={{}} onEditShot={() => {}} onPreview={onPreview} songClock={() => ({ t: 4.2, playing: false })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Signal tuning in Shot s2, whole shot' }));
    expect(onPreview).toHaveBeenLastCalledWith(4.209, false);
  });

  it('disables a full shot’s library and offers to manage its effects, including those at zero strength', async () => {
    const panel = document.createElement('div');
    document.body.append(panel);
    const onEditShot = vi.fn();
    const glitches = Array.from({ length: MUSIC_VIDEO_SHOT_GLITCH_LIMIT }, (_, atSec) => ({ style: 'camera-flash', atSec, strength: 0 }));
    const scenes = [{ ...project.scenes[0], glitches }, project.scenes[1]];
    try {
      render(<ShotTimeline project={{ ...project, scenes }} shotName={shotName} effectOptions={{}} onEditShot={onEditShot}
        onPreview={() => {}} songClock={() => ({ t: 6, playing: false })} libraryEl={panel} />);
      const library = within(panel);
      expect(await library.findByText(/Remove one to add another/)).toHaveTextContent('Shot s2');
      expect(library.getByRole('button', { name: 'Add Camera flash at the playhead' })).toBeDisabled();
      fireEvent.click(library.getByRole('button', { name: 'Manage effects' }));
      expect(library.getByText(/Zero strength/)).toBeVisible();
      fireEvent.click(library.getByRole('button', { name: 'Remove effect 1' }));
      expect(onEditShot).toHaveBeenCalledExactlyOnceWith('s2', { glitches: glitches.slice(1) });
    } finally {
      panel.remove();
    }
  });

  // Uniquely catches the library adding to the wrong shot or time, and the selected effect's settings failing to take the library's place (and give it back).
  it('fills the page\'s side panel with the effects library, and swaps in the selected effect\'s settings', async () => {
    const onEditShot = vi.fn();
    const panel = document.createElement('div');
    document.body.append(panel);
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} effectOptions={{}} onEditShot={onEditShot}
      onPreview={() => {}} songClock={() => ({ t: 6, playing: false })} libraryEl={panel} />);
    const addButtons = within(panel).getAllByRole('button', { name: /^Add .+ at the playhead$/ });
    expect(addButtons).toHaveLength(29);
    expect(within(panel).getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent)).toEqual([
      'VHS and tape', 'Light leaks and film', 'Camera and optics', 'CRT display',
    ]);
    const add = within(panel).getByRole('button', { name: 'Add Field stack at the playhead' });
    expect(add).toHaveAccessibleDescription(/same shot wraps vertically/);
    await waitFor(() => expect(add).toBeEnabled());
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillStyle: '', fillRect() {}, drawImage() {}, createLinearGradient: () => ({ addColorStop() {} }),
    });
    try {
      rafSpy.mockClear();
      fireEvent.pointerEnter(add);
      expect(rafSpy).toHaveBeenCalled();
      fireEvent.pointerLeave(add);
      rafSpy.mockClear();
      fireEvent.focus(add);
      expect(rafSpy).toHaveBeenCalled();
      fireEvent.blur(add);
    } finally {
      ctxSpy.mockRestore();
      rafSpy.mockRestore();
    }
    expect(within(panel).getByText(/to Shot s2 at the playhead/)).toBeInTheDocument();
    fireEvent.click(add);
    expect(onEditShot).toHaveBeenCalledWith('s2', { glitches: [{ atSec: 2, style: 'field-stack' }] });
    expect(within(panel).getByRole('region', { name: 'Effects of Shot s2' })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /^Add .+ at the playhead$/ })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Back to the effects library' }));
    expect(within(panel).getAllByRole('button', { name: /^Add .+ at the playhead$/ }).length).toBeGreaterThan(0);
    panel.remove();
  });

  it('disables Split on a shot edge and follows the playhead into the shot', async () => {
    let t = 0;
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} onSplitShot={() => {}}
      songClock={() => ({ t, playing: false })} />);
    const split = screen.getByRole('button', { name: 'Split the shot at the playhead' });
    await screen.findByText('Shot 1');
    expect(split).toBeDisabled();
    expect(split).toHaveAttribute('title', 'Move the playhead inside the shot to split it');
    t = 1;
    await waitFor(() => expect(split).toBeEnabled());
    t = 0.05;
    await waitFor(() => expect(split).toBeDisabled());
  });

  // Uniquely catches the scissors splitting the wrong shot or off a frame, and the song's loudness row going missing.
  it('splits the shot under the playhead and draws the song as a waveform row', async () => {
    const onSplitShot = vi.fn();
    const analyzed = { ...project, audioAnalysis: { ...project.audioAnalysis, features: { envelopes: { fps: 1, rms: [0.2, 0.8, 0.4] } } } };
    render(<ShotTimeline project={analyzed} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} onSplitShot={onSplitShot}
      songClock={() => ({ t: 6.01, playing: false })} />);
    const split = screen.getByRole('button', { name: 'Split the shot at the playhead' });
    await waitFor(() => expect(split).toBeEnabled());
    fireEvent.click(split);
    expect(onSplitShot).toHaveBeenCalledWith('s2', 6);
    expect(screen.getByTestId('shot-timeline-waveform').querySelector('path').getAttribute('d')).toMatch(/^M0 0\.5L0 0\.4L1 0\.1/);
    expect(screen.getByText('Song')).toBeInTheDocument();
  });

  // Uniquely catches the page's own shot actions not reaching the toolbar, or a blocked one staying clickable.
  it('shows the page\'s shot actions as toolbar buttons', () => {
    const onSelect = vi.fn();
    const Icon = () => null;
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}}
      shotActions={[{ id: 'go', label: 'Merge with next', icon: Icon, title: 'Merge', disabled: false, onSelect }, { id: 'no', label: 'Remove shot', icon: Icon, title: 'Only shot', disabled: true, tone: 'danger', onSelect }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge with next' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Remove shot' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove shot' }).className).toContain('text-port-error');
  });

  // Uniquely catches the sticky left rail dropping the Clip sound label its right-hand row has.
  it('labels the Clip sound row in the left rail, and Undo in the toolbar', () => {
    const onUndoBoardEdit = vi.fn();
    const scenes = project.scenes.map((scene) => (scene.sceneId === 's2' ? { ...scene, videoHistoryId: 'vh-1', clipSound: { volume: 1, musicLevel: 0.5 } } : scene));
    render(<ShotTimeline project={{ ...project, scenes }} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}}
      boardUndo={{ count: 2, label: 'cut move' }} onUndoBoardEdit={onUndoBoardEdit} />);
    expect(screen.getByRole('group', { name: 'Clip sound' })).toBeInTheDocument();
    expect(screen.getByText('Clip sound')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo cut move' }));
    expect(onUndoBoardEdit).toHaveBeenCalledTimes(1);
  });
});

describe('ShotTimeline opening shots and ending', () => {
  const withBands = {
    ...project,
    creditsOutro: { enabled: true, durationSec: 15, title: 'Example Song' },
    scenes: [{ sceneId: 'c1', order: 3, referenceImageId: 'opening.png', preMusic: { durationSec: 6 } }, ...project.scenes],
  };
  const group = () => screen.getByRole('group', { name: 'Shots' });

  it('starts the filmstrip at the first opening picture and keeps credits after the last song frame', () => {
    const onOpenShot = vi.fn();
    render(<ShotTimeline project={withBands} shotName={shotName} onOpenShot={onOpenShot} onSeek={() => {}} />);
    // 6 + 20 + 15 s fit the 400 px view: 400 / 41 px a second.
    const px = 400 / 41;
    const [lead, song] = clips();
    expect(lead).toHaveAccessibleName('Open Shot c1, 0:00.00 to 0:06.00');
    expect(lead.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/opening.webp');
    expect(within(screen.getByRole('group', { name: 'Shots off the timeline' })).getAllByRole('button')).toHaveLength(1);
    const ending = group().querySelector('[data-band="ending"]');
    expect(widthOf(lead)).toBeCloseTo(6 * px, 1);
    expect(lead.style.left).toBe('0px');
    expect(widthOf(ending)).toBeCloseTo(15 * px, 1);
    expect(parseFloat(ending.style.left)).toBeCloseTo(26 * px, 1);
    expect(screen.getByTestId('shot-timeline-total').textContent).toBe('Total 0:41');
    expect(parseFloat(song.style.left)).toBeCloseTo(6 * px, 1);
    expect(parseFloat(screen.getByText('Verse').parentElement.style.left)).toBeCloseTo(6 * px, 1);
    expect(parseFloat(screen.getByTitle('An example line').style.left)).toBeCloseTo(7 * px, 1);
    fireEvent.click(lead);
    expect(onOpenShot).toHaveBeenCalledWith(expect.objectContaining({ sceneId: 'c1' }));
  });

  const opening = {
    ...project,
    audioAnalysis: { ...project.audioAnalysis, beats: [5], features: { envelopes: { fps: 1, rms: [1, 0, 1] } } },
    scenes: [
      { sceneId: 'c1', order: 0, preMusic: { durationSec: 4 } },
      { sceneId: 'c2', order: 1, preMusic: { durationSec: 4 } },
      ...project.scenes,
    ],
  };

  it('seeks, steps, splits and adds effects on the same film clock from frame zero through the song cue', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const frame = () => act(() => vi.advanceTimersToNextFrame());
    clientWidth.mockReturnValue(560);
    let t = 0;
    const onSeek = vi.fn((sec) => { t = sec; });
    const onSplitShot = vi.fn();
    const onEditShot = vi.fn();
    render(<ShotTimeline project={opening} onSeek={onSeek} onSplitShot={onSplitShot} onEditShot={onEditShot}
      effectOptions={{}} songClock={() => ({ t, playing: false })} />);
    frame();
    const split = screen.getByRole('button', { name: 'Split the shot at the playhead' });
    const ruler = screen.getByRole('slider', { name: 'Seek' });
    expect(screen.getByTitle('Shot at the playhead')).toHaveTextContent('Shot 1');
    expect(clips()[0]).toHaveAttribute('aria-current', 'true');
    expect(split).toBeDisabled();
    expect(ruler).toHaveAttribute('aria-valuemax', '28');
    fireEvent.pointerDown(ruler, { pointerId: 1, clientX: 100, button: 0 });
    fireEvent.pointerUp(ruler, { pointerId: 1 });
    frame();
    expect(onSeek).toHaveBeenLastCalledWith(5);
    expect(screen.getByTestId('shot-timeline-playhead').style.transform).toBe('translateX(100px)');
    fireEvent.click(split);
    expect(onSplitShot).toHaveBeenCalledWith('c2', 5);
    fireEvent.click(screen.getByRole('button', { name: 'Add an effect at the playhead' }));
    expect(onEditShot).toHaveBeenCalledWith('c2', { glitches: [expect.objectContaining({ atSec: 1 })] });
    fireEvent.click(screen.getByRole('button', { name: 'Next shot on timeline' }));
    expect(onSeek).toHaveBeenLastCalledWith(8);
    frame();
    expect(screen.getByTitle('Shot at the playhead')).toHaveTextContent('Shot 3');
    expect(clips()[2]).toHaveAttribute('aria-current', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Previous shot on timeline' }));
    expect(onSeek).toHaveBeenLastCalledWith(4);
  });

  it('selects the displayed opening shot after a fractional seek round trip through the media clock', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    const onRangeChange = vi.fn();
    render(<MemoryRouter><ShotTimeline project={opening} onRangeChange={onRangeChange}
      songClock={() => ({ t: 3.9999999999999996, playing: false })} /></MemoryRouter>);
    act(() => vi.advanceTimersToNextFrame());
    expect(screen.getByTitle('Shot at the playhead')).toHaveTextContent('Shot 2');
    fireEvent.click(screen.getByRole('button', { name: 'Select Shot' }));
    expect(onRangeChange).toHaveBeenCalledWith({ start: 4, end: 8 });
  });

  it('moves all song rows together at the cue, snaps song cuts and disallows cross-cue reorders', async () => {
    clientWidth.mockReturnValue(560);
    const onMoveCut = vi.fn();
    const onReorder = vi.fn();
    const onSeek = vi.fn();
    render(<ShotTimeline project={opening} activeSceneId="c2" onMoveCut={onMoveCut} onReorder={onReorder} onSeek={onSeek} />);
    expect(screen.getByRole('button', { name: 'Move later' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Move earlier' }));
    expect(onReorder).toHaveBeenCalledExactlyOnceWith(1, 0);
    const last = clips()[1];
    fireEvent.pointerDown(last, { clientX: 120, pointerId: 1, button: 0, pointerType: 'mouse' });
    fireEvent.pointerMove(last, { clientX: 200, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(last, { clientX: 200, pointerId: 1, pointerType: 'mouse' });
    expect(onReorder).toHaveBeenCalledTimes(1);
    const wave = screen.getByTestId('shot-timeline-waveform');
    expect(wave.style.marginLeft).toBe('160px');
    expect(wave).toHaveAttribute('width', '400');
    const cue = screen.getByRole('slider', { name: 'Cut after shot 2' });
    fireEvent.pointerDown(cue, { clientX: 160, pointerId: 2, button: 0 });
    fireEvent.pointerMove(cue, { clientX: 180, pointerId: 2 });
    expect(clips().map((clip) => clip.style.left)).toEqual(['0px', '80px', '180px', '260px']);
    expect(widthOf(clips()[2])).toBe(80);
    expect(wave.style.marginLeft).toBe('180px');
    expect(screen.getByTitle('An example line').style.left).toBe('200px');
    fireEvent.pointerUp(cue, { pointerId: 2 });
    await act(async () => {});
    expect(onMoveCut).toHaveBeenCalledWith('c2', 'end', 9);
    expect(onSeek).toHaveBeenLastCalledWith(8); // The player's song zero until the new cue is saved.
    const songCut = screen.getByRole('slider', { name: 'Cut after shot 3' });
    fireEvent.pointerDown(songCut, { clientX: 240, pointerId: 3, button: 0 });
    fireEvent.pointerMove(songCut, { clientX: 257, pointerId: 3 });
    fireEvent.pointerUp(songCut, { pointerId: 3 });
    await act(async () => {});
    expect(onMoveCut).toHaveBeenLastCalledWith('s1', 'end', 13);
  });

  it('loops across the music cue but only submits song-relative ranges to drafts and removal', async () => {
    const onPreview = vi.fn();
    const onRangeChange = vi.fn();
    const startExcerpt = vi.fn();
    const props = { project: opening, onPreview, onRangeChange, excerpts: { startExcerpt }, rangeRemoval: {},
      songClock: () => ({ t: 5, start: 0, end: 28, playing: false }) };
    const view = (range) => <MemoryRouter><ShotTimeline {...props} range={range} /></MemoryRouter>;
    const { rerender } = render(view({ start: 4, end: 10, loop: true }));
    await waitFor(() => expect(clips()[1]).toHaveAttribute('aria-current', 'true'));
    const draft = screen.getByRole('button', { name: 'Render Draft' });
    const remove = () => screen.getByRole('button', { name: 'Remove and close the gap' });
    expect(draft).toBeDisabled();
    expect(remove()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(onPreview).toHaveBeenCalledWith(5, true, true);
    rerender(view(null));
    fireEvent.click(screen.getByRole('button', { name: 'Select Shot' }));
    expect(onRangeChange).toHaveBeenCalledWith({ start: 4, end: 8 });
    rerender(view({ start: 8, end: 24.125 }));
    fireEvent.click(draft);
    expect(startExcerpt).toHaveBeenCalledExactlyOnceWith(0, 16.125);
    const check = vi.spyOn(musicVideoApi, 'removeMusicVideoSongRange').mockResolvedValue({ canApply: false, blockers: ['Test preview'] });
    try {
      fireEvent.click(remove());
      await screen.findByRole('alert');
      expect(check).toHaveBeenCalledExactlyOnceWith(opening.id, { startSec: 0, endSec: 16.125, preview: true }, { silent: true });
    } finally {
      check.mockRestore();
    }
  });

  it('looks as it did for a project with neither', () => {
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} />);
    expect(group().querySelector('[data-band]')).toBeNull();
    expect(screen.queryByTestId('shot-timeline-total')).toBeNull();
    expect(widthOf(screen.getByRole('button', { name: /^Open Shot s1/ }))).toBeCloseTo(80, 1);
  });

  // #25113: a selectable cue row is a labelled group of buttons that keep their full name when too narrow for their text.
  it('names selectable cues for assistive tech and the keyboard, even when the timeline is too narrow for their text', async () => {
    const onSelect = vi.fn();
    const cueTracks = [{ label: 'Camera', cues: [
      { id: 'm1', startSec: 0, endSec: 4, text: 'Low POV', label: 'Shot s1 opens on Low POV', tone: 'cut', onSelect },
      { id: 'm2', startSec: 4, endSec: 4.5, text: 'No setup', label: 'Shot s2 has no camera setup', tone: 'warning', onSelect },
    ] }];
    render(<ShotTimeline project={{ ...project, lyricCues: [] }} activeSceneId="s2" shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} cueTracks={cueTracks} />);
    const row = screen.getByRole('group', { name: 'Camera' });
    expect(row).toHaveClass('h-7', 'pointer-coarse:h-12');
    const [open, missing] = within(row).getAllByRole('button');
    expect(open).toHaveAccessibleName('Shot s1 opens on Low POV');
    expect(open).toHaveTextContent('Low POV');
    expect(open).toHaveClass('min-h-6', 'min-w-6', 'pointer-coarse:min-h-11');
    // Half a second is 10 px here: too narrow for its words, still named.
    expect(missing).toHaveAccessibleName('Shot s2 has no camera setup');
    expect(missing).toHaveTextContent('');
    expect(missing.className).toContain('border-port-error');
    expect(missing).toHaveClass('min-h-6', 'min-w-6', 'pointer-coarse:min-h-11');
    missing.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps fine-pointer targets at least 24x24px on cut handles and range markers with disjoint 24px range lanes', () => {
    const { unmount } = render(
      <MemoryRouter>
        <ShotTimeline
          project={project}
          shotName={shotName}
          onOpenShot={() => {}}
          onSeek={() => {}}
          onMoveCut={() => Promise.resolve()}
          range={{ start: 0, end: 12 }}
          onRangeChange={() => {}}
        />
      </MemoryRouter>,
    );
    const cut = screen.getByRole('slider', { name: 'Cut after Shot s1' });
    expect(cut).toHaveClass('w-6', 'pointer-coarse:w-8');
    const ruler = screen.getByRole('slider', { name: 'Seek' });
    const timeLabel = document.querySelector('[data-timeline-track-label="time"]');
    expect(ruler).toHaveClass('h-12');
    expect(timeLabel).toHaveClass('h-12');
    const inMarker = screen.getByRole('slider', { name: 'In point' });
    const outMarker = screen.getByRole('slider', { name: 'Out point' });
    expect(inMarker).toHaveClass('h-6', 'w-6', 'pointer-coarse:w-8', 'top-0');
    expect(outMarker).toHaveClass('h-6', 'w-6', 'pointer-coarse:w-8', 'bottom-0');
    const lyricsLabel = document.querySelector('[data-timeline-track-label="cue:Lyrics:0"]');
    expect(lyricsLabel).toHaveClass('h-5');
    expect(lyricsLabel).not.toHaveClass('h-7');
    unmount();

    // Without range editing, the ruler and Time label stay compact on fine pointers.
    render(<ShotTimeline project={project} shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} />);
    expect(screen.getByRole('slider', { name: 'Seek' })).toHaveClass('h-7', 'pointer-coarse:h-12');
    expect(document.querySelector('[data-timeline-track-label="time"]')).toHaveClass('h-7', 'pointer-coarse:h-12');
  });

  it('packs adjacent short selectable cues into collision-aware lanes and collapses them when zoomed in', () => {
    const selected = [];
    // At 20 px/s (400 px / 20 s), 0.25 s cues are 5 px apart so their 24 px targets collide across 3 lanes;
    // the 4th cue at 1.2 s (24 px) fits back into lane 0.
    const cueTracks = [{
      label: 'Camera',
      cues: [
        { id: 'c1', startSec: 0, endSec: 0.25, text: 'Wide', label: 'Shot 1 Wide', tone: 'cut', onSelect: () => selected.push('c1') },
        { id: 'c2', startSec: 0.25, endSec: 0.5, text: 'Close', label: 'Shot 2 Close', tone: 'cut', onSelect: () => selected.push('c2') },
        { id: 'c3', startSec: 0.5, endSec: 0.75, text: 'POV', label: 'Shot 3 POV', tone: 'warning', onSelect: () => selected.push('c3') },
        { id: 'c4', startSec: 1.2, endSec: 1.45, text: 'Two-shot', label: 'Shot 4 Two-shot', tone: 'cut', onSelect: () => selected.push('c4') },
      ],
    }];
    render(<ShotTimeline project={{ ...project, lyricCues: [] }} activeSceneId="s1" shotName={shotName} onOpenShot={() => {}} onSeek={() => {}} cueTracks={cueTracks} />);
    const row = screen.getByRole('group', { name: 'Camera' });
    const label = document.querySelector('[data-timeline-track-label="cue:Camera:0"]');
    expect(row.style.getPropertyValue('--cue-lanes')).toBe('3');
    expect(label.style.getPropertyValue('--cue-lanes')).toBe('3');
    const buttons = within(row).getAllByRole('button');
    expect(buttons.map((btn) => btn.style.getPropertyValue('--cue-lane'))).toEqual(['0', '1', '2', '0']);
    for (const btn of buttons) fireEvent.click(btn);
    expect(selected).toEqual(['c1', 'c2', 'c3', 'c4']);

    // Zooming in far enough that 0.25 s >= 24 px (>= 96 px/s) collapses the row back to a single lane.
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 4; i += 1) fireEvent.click(zoomIn);
    expect(row).toHaveClass('h-7', 'pointer-coarse:h-12');
    expect(row.style.getPropertyValue('--cue-lanes')).toBe('');
    expect(label).toHaveClass('h-7', 'pointer-coarse:h-12');
  });
});
