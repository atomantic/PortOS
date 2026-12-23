import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import StudioDeck from './StudioDeck';
import { readScorePreview } from './scoreLanes';
import { studioColor } from './studioCode';

const TWO_PART = {
  bpm: 120,
  bars: 4,
  seconds: 8,
  tracks: [
    { name: 'kick' },
    { name: 'lead', intensity: 0.6 },
  ],
  events: [
    { t: 0.1, d: 0.2, track: 0 },
    { t: 2.1, d: 0.4, track: 0 },
    { t: 4.2, d: 2, track: 1 },
  ],
};

const controlsFor = (over = {}) => ({
  start: vi.fn(),
  stop: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  seek: vi.fn(),
  position: () => 0,
  loops: () => 0,
  setIntensity: vi.fn(),
  intensity: () => 0.7,
  setTrackLevel: vi.fn(),
  analyser: () => null,
  ...over,
});

const rect = () => ({ left: 0, top: 0, width: 200, height: 28, right: 200, bottom: 28, x: 0, y: 0, toJSON() { return {}; } });

describe('readScorePreview', () => {
  it('reads named lanes in source order', () => {
    const preview = readScorePreview(TWO_PART);
    expect(preview.readable).toBe(true);
    expect(preview.barCount).toBe(4);
    expect(preview.barSeconds).toBe(2);
    expect(preview.hasIntensity).toBe(true);
    expect(preview.lanes.map((lane) => lane.name)).toEqual(['kick', 'lead']);
  });

  it('does not invent lanes for an unnamed or unreadable score', () => {
    expect(readScorePreview({ bpm: 100, bars: 2, seconds: 4, tracks: [{ name: '  ' }, { intensity: 0.4 }] }).lanes).toEqual([]);
    expect(readScorePreview({ bpm: 100, bars: 2, seconds: 4, tracks: [{ name: '  ' }] }).hasIntensity).toBe(false);
    expect(readScorePreview({ tracks: [{ name: 'kick' }] }).readable).toBe(false);
    expect(readScorePreview({ tracks: [{ name: 'kick' }] }).lanes).toEqual([]);
    expect(readScorePreview(null).lanes).toEqual([]);
  });
});

describe('<StudioDeck>', () => {
  afterEach(() => cleanup());

  const renderPreview = (props = {}) => {
    const controls = props.controls || controlsFor();
    const view = render(
      <StudioDeck score={TWO_PART} playing={false} paused={false} controls={controls} {...props} controls={controls} />,
    );
    return { ...view, controls };
  };

  it('combines group audition with independent lane mutes', () => {
    const score = { ...TWO_PART, groupNames: ['Kit'], tracks: [{ name: 'kick', group: 0 }, { name: 'lead' }] };
    const controls = controlsFor({ setSilent: vi.fn(), setLoop: vi.fn() });
    renderPreview({ score, controls });
    fireEvent.click(screen.getByLabelText('Solo group Kit'));
    expect(controls.setSilent).toHaveBeenLastCalledWith(['lead']);
    fireEvent.click(screen.getByLabelText('Mute kick'));
    expect(controls.setSilent).toHaveBeenLastCalledWith(['kick', 'lead']);
    fireEvent.click(screen.getByLabelText('Solo group Kit'));
    expect(controls.setSilent).toHaveBeenLastCalledWith(['kick']);
  });

  it('loops a reverse ruler drag and solos without destroying the fader', () => {
    const controls = controlsFor({ setLoop: vi.fn(), setSilent: vi.fn() });
    renderPreview({ controls });
    const ruler = screen.getByLabelText('Song ruler');
    ruler.getBoundingClientRect = rect;
    fireEvent.pointerDown(ruler, { clientX: 140 });
    fireEvent.pointerUp(ruler, { clientX: 60 });
    fireEvent.click(ruler, { clientX: 60 });
    expect(controls.setLoop).toHaveBeenLastCalledWith([1, 3]);
    expect(controls.seek).toHaveBeenLastCalledWith(2);
    fireEvent.click(screen.getByLabelText('Solo kick'));
    expect(controls.setSilent).toHaveBeenLastCalledWith(['lead']);
    fireEvent.click(screen.getByLabelText('Mute kick'));
    expect(controls.setSilent).toHaveBeenLastCalledWith(['kick', 'lead']);
    expect(controls.setTrackLevel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Hide spectrum'));
    expect(screen.queryByLabelText('Live spectrum')).toBeNull();
  });

  it('moves the clock while playing and freezes it on pause', async () => {
    let position = 0;
    let loops = 0;
    const frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const controls = controlsFor({
      position: () => position,
      loops: () => loops,
    });
    const view = renderPreview({ playing: true, controls });
    expect(screen.getByLabelText('Elapsed time')).toHaveTextContent('0:00.00');

    position = 1.25;
    loops = 2;
    await act(async () => { frames.shift()?.(); });
    expect(screen.getByLabelText('Elapsed time')).toHaveTextContent('0:01.25');
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar 01.3');
    expect(screen.getByLabelText('Loop count')).toHaveTextContent('2');
    expect(screen.getByLabelText('Tempo')).toHaveTextContent('120');
    expect(screen.getByLabelText('Bar count')).toHaveTextContent('4');
    expect(screen.getByLabelText('Song length')).toHaveTextContent('0:08');

    view.rerender(<StudioDeck score={TWO_PART} playing={false} paused controls={controls} />);
    const queued = frames.length;
    position = 9;
    loops = 5;
    await act(async () => { frames.slice(queued).forEach((cb) => cb()); });
    expect(screen.getByLabelText('Elapsed time')).toHaveTextContent('0:01.25');
    expect(screen.getByLabelText('Loop count')).toHaveTextContent('2');
    vi.unstubAllGlobals();
  });

  it('seeks when a lane or the ruler is clicked and steps a bar from the keyboard', () => {
    const { controls } = renderPreview({ playing: true });
    const lane = screen.getByRole('slider', { name: 'kick lane' });
    lane.getBoundingClientRect = rect;
    fireEvent.click(lane, { clientX: 150, clientY: 4 });
    expect(controls.seek).toHaveBeenCalledWith(6);
    expect(screen.getByRole('slider', { name: 'kick lane' })).toHaveAttribute('aria-valuenow', '3');
    expect(screen.getByLabelText('Elapsed time')).toHaveTextContent('0:06.00');

    fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(controls.seek).toHaveBeenLastCalledWith(4);
    fireEvent.keyDown(window, { key: 'Home', code: 'Home' });
    expect(controls.seek).toHaveBeenLastCalledWith(0);
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar 01.1');

    fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(controls.seek).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(controls.seek).toHaveBeenLastCalledWith(2);

    const ruler = screen.getByRole('slider', { name: 'Song ruler' });
    ruler.getBoundingClientRect = rect;
    fireEvent.click(ruler, { clientX: 50, clientY: 2 });
    expect(controls.seek).toHaveBeenLastCalledWith(2);
  });

  it('plays, pauses, resumes and stops from the transport and from Space, and leaves a textarea alone', () => {
    const { controls, rerender } = renderPreview({ score: null });
    expect(screen.getByText('Play the song to see its tracks.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(controls.start).toHaveBeenCalledTimes(1);

    rerender(<StudioDeck score={TWO_PART} playing controls={controls} />);
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(controls.pause).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(controls.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Pause' })).toHaveFocus();

    rerender(<StudioDeck score={TWO_PART} paused controls={controls} />);
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(controls.resume).toHaveBeenCalledTimes(1);

    const area = document.createElement('textarea');
    document.body.appendChild(area);
    fireEvent.keyDown(area, { key: ' ', code: 'Space' });
    fireEvent.keyDown(area, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(controls.resume).toHaveBeenCalledTimes(1);
    expect(controls.seek).not.toHaveBeenCalled();
    area.remove();

    rerender(<StudioDeck score={TWO_PART} canPlay={false} controls={controls} />);
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    // An unready deck leaves Space to the app-wide handlers: the event is neither acted on nor cancelled.
    expect(fireEvent.keyDown(window, { key: ' ', code: 'Space' })).toBe(true);
    expect(controls.start).toHaveBeenCalledTimes(1);

    rerender(<StudioDeck score={null} busy controls={controls} />);
    expect(fireEvent.keyDown(window, { key: ' ', code: 'Space' })).toBe(true);
    rerender(<StudioDeck score={null} controls={controls} />);
    expect(fireEvent.keyDown(window, { key: ' ', code: 'Space' })).toBe(false);
    expect(controls.start).toHaveBeenCalledTimes(2);
  });

  it('shows an intensity slider only for songs with a group and resets it on double-click', () => {
    const { controls } = renderPreview();
    const slider = screen.getByLabelText('Intensity');
    expect(slider).toHaveValue('0.7');
    fireEvent.change(slider, { target: { value: '0.9' } });
    expect(controls.setIntensity).toHaveBeenCalledWith(0.9);
    fireEvent.doubleClick(slider);
    expect(controls.setIntensity).toHaveBeenLastCalledWith(0.7);
    expect(slider).toHaveValue('0.7');
    cleanup();

    const plain = {
      bpm: 90,
      bars: 2,
      seconds: 4,
      tracks: [{ name: 'kick' }, { name: 'snare' }],
      events: [],
    };
    render(<StudioDeck score={plain} controls={controlsFor()} />);
    expect(screen.queryByLabelText('Intensity')).toBeNull();
    expect(screen.getAllByText('kick').length).toBeGreaterThan(0);
  });

  it('gives each track its own color, marks its intensity threshold, and changes level without a source rewrite', () => {
    const { controls } = renderPreview();
    const dots = [...document.querySelectorAll('[data-meter]')];
    expect(dots).toHaveLength(2);
    expect(dots[0].style.backgroundColor).not.toBe(dots[1].style.backgroundColor);
    expect(studioColor(0)).not.toBe(studioColor(1));
    expect(screen.getByText('≥60')).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'lead lane' })).toHaveAttribute('data-asleep', 'false');

    fireEvent.change(screen.getByLabelText('Intensity'), { target: { value: '0.5' } });
    expect(screen.getByRole('slider', { name: 'lead lane' })).toHaveAttribute('data-asleep', 'true');
    expect(screen.getByRole('slider', { name: 'kick lane' })).toHaveAttribute('data-asleep', 'false');

    fireEvent.change(screen.getByLabelText('lead level'), { target: { value: '0.4' } });
    expect(controls.setTrackLevel).toHaveBeenCalledWith('lead', 0.4);
    expect(controls.seek).not.toHaveBeenCalled();
  });

  it('keeps the last lanes when a compile error arrives and skips lanes when the score cannot be read', () => {
    renderPreview({ error: 'Line 3: unknown sound' });
    expect(screen.getByRole('alert')).toHaveTextContent('Line 3: unknown sound');
    expect(screen.getByText('kick')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();

    cleanup();
    render(<StudioDeck score={{ bpm: 'nope', tracks: [{ name: 'ghost' }] }} controls={controlsFor()} />);
    expect(screen.getByRole('region', { name: 'Song player' })).toBeTruthy();
    expect(screen.queryByText('ghost')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Song compiles');
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar —');
  });

  it('names the engine and keeps a spectrum picture ready before anything plays', () => {
    renderPreview({ engineInfo: 'Example Engine 1.0.0 · built-in sounds' });
    expect(screen.getByText('Example Engine 1.0.0 · built-in sounds')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Live spectrum' })).toBeTruthy();
    expect(screen.getByLabelText('Output level in decibels')).toHaveTextContent('-∞');
  });
  it('drags a lane region to move it and an edge to resize it, in whole bars, and leaves a plain click to seek', () => {
    const score = { ...TWO_PART, tracks: [{ name: 'kick', windows: [[0, 2]] }, { name: 'lead', intensity: 0.6, windows: [[2, 4]] }] };
    const onEditWindows = vi.fn();
    const controls = controlsFor();
    render(<StudioDeck score={score} controls={controls} onEditWindows={onEditWindows} canEditWindows={(name) => name === 'kick'} />);
    const regions = document.querySelector('[data-regions="kick"]');
    regions.getBoundingClientRect = rect;
    const region = regions.querySelector('[data-region="0"]');
    expect(region.style.width).toBe('50%');
    // The lead's code has no certain place for an edit: its region shows but has no handles.
    expect(document.querySelector('[data-regions="lead"] [data-edge]')).toBeNull();

    // 200px is four bars: 60px right is one bar after snapping.
    fireEvent.pointerDown(region, { clientX: 20, button: 0, pointerId: 1 });
    fireEvent.pointerMove(region, { clientX: 80, pointerId: 1 });
    expect(region.style.left).toBe('25%');
    fireEvent.pointerUp(region, { clientX: 80, pointerId: 1 });
    expect(onEditWindows).toHaveBeenLastCalledWith('kick', [[1, 3]]);

    fireEvent.pointerDown(region.querySelector('[data-edge="end"]'), { clientX: 100, button: 0, pointerId: 2 });
    fireEvent.pointerMove(region, { clientX: 200, pointerId: 2 });
    fireEvent.pointerUp(region, { clientX: 200, pointerId: 2 });
    expect(onEditWindows).toHaveBeenLastCalledWith('kick', [[0, 4]]);
    const lane = screen.getByRole('slider', { name: 'kick lane' });
    lane.getBoundingClientRect = rect;
    fireEvent.click(region, { clientX: 200 });
    expect(controls.seek).not.toHaveBeenCalled();

    fireEvent.pointerDown(region, { clientX: 20, button: 0, pointerId: 3 });
    fireEvent.pointerUp(region, { clientX: 21, pointerId: 3 });
    expect(onEditWindows).toHaveBeenCalledTimes(2);
    fireEvent.click(region, { clientX: 100 });
    expect(controls.seek).toHaveBeenCalledWith(4);
  });
});
