import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import WalzerPreview from './WalzerPreview';
import { readWalzerPreview } from './walzerLanes';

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

describe('readWalzerPreview', () => {
  it('marks the bars each named part occupies, in source order', () => {
    const preview = readWalzerPreview(TWO_PART);
    expect(preview.readable).toBe(true);
    expect(preview.barCount).toBe(4);
    expect(preview.barSeconds).toBe(2);
    expect(preview.hasIntensity).toBe(true);
    expect(preview.lanes.map((lane) => lane.name)).toEqual(['kick', 'lead']);
    expect(preview.lanes[0].occupied).toEqual([true, true, false, false]);
    expect(preview.lanes[1].occupied).toEqual([false, false, true, true]);
    expect(preview.lanes[0].color).not.toBe(preview.lanes[1].color);
  });

  it('does not invent lanes for an unnamed or unreadable score', () => {
    expect(readWalzerPreview({ bpm: 100, bars: 2, seconds: 4, tracks: [{ name: '  ' }, { intensity: 0.4 }] }).lanes).toEqual([]);
    expect(readWalzerPreview({ bpm: 100, bars: 2, seconds: 4, tracks: [{ name: '  ' }] }).hasIntensity).toBe(false);
    expect(readWalzerPreview({ tracks: [{ name: 'kick' }] }).readable).toBe(false);
    expect(readWalzerPreview({ tracks: [{ name: 'kick' }] }).lanes).toEqual([]);
    expect(readWalzerPreview(null).lanes).toEqual([]);
  });
});

describe('<WalzerPreview>', () => {
  afterEach(() => cleanup());

  const renderPreview = (props = {}) => {
    const controls = props.controls || controlsFor();
    const view = render(
      <WalzerPreview score={TWO_PART} playing={false} paused={false} controls={controls} {...props} controls={controls} />,
    );
    return { ...view, controls };
  };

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
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar 0');
    expect(screen.getByLabelText('Loop count')).toHaveTextContent('Loop 2');
    expect(screen.getByLabelText('Tempo')).toHaveTextContent('120 BPM');
    expect(screen.getByLabelText('Bar count')).toHaveTextContent('4 bars');

    view.rerender(<WalzerPreview score={TWO_PART} playing={false} paused controls={controls} />);
    const queued = frames.length;
    position = 9;
    loops = 5;
    await act(async () => { frames.slice(queued).forEach((cb) => cb()); });
    expect(screen.getByLabelText('Elapsed time')).toHaveTextContent('0:01.25');
    expect(screen.getByLabelText('Loop count')).toHaveTextContent('Loop 2');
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
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar 0');

    fireEvent.keyDown(window, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(controls.seek).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(window, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(controls.seek).toHaveBeenLastCalledWith(2);

    const ruler = screen.getByRole('slider', { name: 'Song ruler' });
    ruler.getBoundingClientRect = rect;
    fireEvent.click(ruler, { clientX: 50, clientY: 2 });
    expect(controls.seek).toHaveBeenLastCalledWith(2);
  });

  it('pauses on Space outside the editor and leaves a textarea alone', () => {
    const { controls } = renderPreview({ playing: true });
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(controls.pause).toHaveBeenCalledTimes(1);

    const area = document.createElement('textarea');
    document.body.appendChild(area);
    fireEvent.keyDown(area, { key: ' ', code: 'Space' });
    fireEvent.keyDown(area, { key: 'ArrowRight', code: 'ArrowRight' });
    expect(controls.pause).toHaveBeenCalledTimes(1);
    expect(controls.seek).not.toHaveBeenCalled();
    area.remove();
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
    render(<WalzerPreview score={plain} controls={controlsFor()} />);
    expect(screen.queryByLabelText('Intensity')).toBeNull();
    expect(screen.getAllByText('kick').length).toBeGreaterThan(0);
  });

  it('gives each named part its own color and changes level without a source rewrite', () => {
    const { controls } = renderPreview();
    const kick = screen.getByText('kick');
    const lead = screen.getByText('lead');
    expect(kick.style.color).not.toBe(lead.style.color);
    const occupied = screen.getByRole('slider', { name: 'kick lane' }).querySelector('[data-occupied="true"]');
    expect(occupied.style.backgroundColor).toBe(kick.style.color);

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
    render(<WalzerPreview score={{ bpm: 'nope', tracks: [{ name: 'ghost' }] }} controls={controlsFor()} />);
    expect(screen.getByRole('region', { name: 'Walzer preview' })).toBeTruthy();
    expect(screen.queryByText('ghost')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Song compiles');
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar —');
  });

  it('draws a spectrum only when the player exposes an analyser', () => {
    const analyser = {
      frequencyBinCount: 4,
      getByteFrequencyData: (bins) => bins.fill(128),
    };
    renderPreview({ controls: controlsFor({ analyser: () => analyser }), playing: true });
    expect(screen.getByRole('img', { name: 'Live spectrum' })).toBeTruthy();
    cleanup();
    renderPreview();
    expect(screen.queryByRole('img', { name: 'Live spectrum' })).toBeNull();
  });
});
