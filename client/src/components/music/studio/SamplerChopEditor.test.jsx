import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import SamplerChopEditor, { computeZoomWindow, divideSample, mergeCutAt, moveCutAt, splitCutsAt } from './SamplerChopEditor';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BASE_SAMPLE = { origin: 'import', id: 'a'.repeat(64), root: 60, start: 0, end: 1, stretch: 1, grain: 0 };
const FAKE_PCM = Float32Array.from({ length: 48_000 }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / 48_000));

function renderHarness(initial = BASE_SAMPLE, props = {}) {
  const onChange = vi.fn();
  const onAudition = vi.fn();
  function Harness() {
    const [sample, setSample] = useState(initial);
    return (
      <SamplerChopEditor
        sample={sample}
        pcm={FAKE_PCM}
        onAudition={onAudition}
        onChange={(next) => { setSample(next); onChange(next); }}
        {...props}
      />
    );
  }
  const view = render(<Harness />);
  return { ...view, onChange, onAudition };
}

describe('SamplerChopEditor pure helpers', () => {
  it('divides into equal chops, defaults chop root to C3 (48), and clamps root + sliceCount <= 128', () => {
    const four = divideSample(BASE_SAMPLE, 4);
    expect(four.cuts).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(four.root).toBe(48);

    const clamped = divideSample({ ...BASE_SAMPLE, root: 110 }, 32);
    expect(clamped.cuts).toHaveLength(33);
    expect(clamped.root).toBe(96);
    expect(clamped.root + (clamped.cuts.length - 1)).toBe(128);

    const reset = divideSample(four, 1);
    expect(reset.cuts).toBeUndefined();
    expect(reset.start).toBe(0);
    expect(reset.end).toBe(1);
  });

  it('splits, moves within strict neighbor bounds, and merges cuts cleanly', () => {
    const split = splitCutsAt([0, 1], 0.4, 48_000);
    expect(split).toEqual({ cuts: [0, 0.4, 1], focused: 1 });

    // Refuses to exceed 32 chops.
    const full = Array.from({ length: 33 }, (_, i) => i / 32);
    expect(splitCutsAt(full, 0.51, 48_000)).toBeNull();

    // Moving clamps strictly between neighbor cuts.
    const moved = moveCutAt([0, 0.25, 0.5, 1], 1, 0.9, 48_000);
    expect(moved[1]).toBeGreaterThan(0);
    expect(moved[1]).toBeLessThan(0.5);

    // Merging down to 1 slice clears cuts (undefined).
    expect(mergeCutAt([0, 0.4, 1], 1)).toBeUndefined();
    expect(mergeCutAt([0, 0.25, 0.5, 1], 1)).toEqual([0, 0.5, 1]);
  });

  it('computes Full, Slice, and ~800-frame Attack zoom windows', () => {
    const cuts = [0, 0.25, 0.5, 0.75, 1];
    expect(computeZoomWindow('full', cuts, 1, 48_000)).toEqual({ start: 0, end: 1 });
    const sliceWin = computeZoomWindow('slice', cuts, 1, 48_000);
    expect(sliceWin.start).toBeLessThanOrEqual(0.25);
    expect(sliceWin.end).toBeGreaterThanOrEqual(0.5);
    const attackWin = computeZoomWindow('attack', cuts, 0, 48_000);
    expect(attackWin.start).toBe(0);
    expect(attackWin.end).toBeCloseTo(800 / 48_000, 6);
  });
});

describe('<SamplerChopEditor>', () => {
  it('supports one-click equal divisions (Reset/4/8/16/32), zoom presets, display gain, and choke toggle', () => {
    const { onChange } = renderHarness();

    fireEvent.click(screen.getByRole('button', { name: '8' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      root: 48,
      cuts: [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1],
    }));
    expect(screen.getByText(/8 chops · C3–G3/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '32' }));
    expect(onChange.mock.calls.at(-1)[0].cuts).toHaveLength(33);

    // Zoom presets reveal horizontal pan when zoomed in and hide it on Full.
    expect(screen.queryByLabelText('Pan waveform')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Slice' }));
    expect(screen.getByLabelText('Pan waveform')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Attack' }));
    expect(screen.getByLabelText('Pan waveform')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Full' }));
    expect(screen.queryByLabelText('Pan waveform')).toBeNull();

    // Display-only waveform gain does not mutate the sample descriptor.
    const callsBeforeGain = onChange.mock.calls.length;
    fireEvent.change(screen.getByLabelText(/Waveform gain/), { target: { value: '3.5' } });
    expect(screen.getByText('3.5×')).toBeInTheDocument();
    expect(onChange).toHaveBeenCalledTimes(callsBeforeGain);

    // Choke toggle sets/removes sample.choke.
    const choke = screen.getByLabelText('Choke');
    fireEvent.click(choke);
    expect(onChange.mock.calls.at(-1)[0].choke).toBe(true);
    fireEvent.click(choke);
    expect(onChange.mock.calls.at(-1)[0].choke).toBeUndefined();

    // Reset (1) returns to single-slice mode.
    fireEvent.click(screen.getByRole('button', { name: 'Reset (1)' }));
    expect(onChange.mock.calls.at(-1)[0].cuts).toBeUndefined();
  });

  it('supports Option-click split, marker drag, right-click merge, and click-to-audition', () => {
    const { onChange, onAudition } = renderHarness();
    const surface = screen.getByRole('button', { name: /Sample waveform/ });
    const container = surface.parentElement;
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      left: 0, right: 200, width: 200, top: 0, bottom: 100, height: 100, x: 0, y: 0, toJSON: () => {},
    });

    // Option-click at 50% splits into 2 chops and defaults root to C3 (48).
    fireEvent.click(surface, { altKey: true, clientX: 100 });
    expect(onChange.mock.calls.at(-1)[0]).toMatchObject({ root: 48, cuts: [0, 0.5, 1] });

    // Click inside chop 2 (at 75%) auditions chop index 1 (MIDI 49).
    fireEvent.click(surface, { clientX: 150 });
    expect(onAudition).toHaveBeenLastCalledWith({ index: 1, start: 0.5, end: 1, midi: 49 });

    // Drag cut marker 1 from 50% to 30% (clientX = 60).
    const marker = screen.getByRole('button', { name: 'Cut marker 1' });
    fireEvent.pointerDown(marker, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(marker, { pointerId: 1, clientX: 60 });
    fireEvent.pointerUp(marker, { pointerId: 1, clientX: 60 });
    expect(onChange.mock.calls.at(-1)[0].cuts).toEqual([0, 0.3, 1]);

    // Right-click cut marker 1 merges adjacent chops back to single-slice mode.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Cut marker 1' }));
    expect(onChange.mock.calls.at(-1)[0].cuts).toBeUndefined();
  });

  it('sets First key from selector and from Web MIDI via Use last key (clamped to 128 - sliceCount)', async () => {
    const midiInput = new EventTarget();
    vi.stubGlobal('navigator', {
      requestMIDIAccess: async () => ({ inputs: new Map([['k1', midiInput]]) }),
    });
    const { onChange } = renderHarness({ ...BASE_SAMPLE, root: 48, cuts: [0, 0.25, 0.5, 0.75, 1] });

    // Wait for passive MIDI listener to attach, then send note-on F2 (MIDI 41).
    await act(async () => { await Promise.resolve(); });
    act(() => {
      midiInput.dispatchEvent(Object.assign(new Event('midimessage'), { data: [144, 41, 100] }));
    });
    const useLast = screen.getByRole('button', { name: /Use last key/ });
    expect(useLast).not.toBeDisabled();
    fireEvent.click(useLast);
    expect(onChange.mock.calls.at(-1)[0].root).toBe(41);

    // Changing First key selector updates root.
    fireEvent.change(screen.getByLabelText('First key'), { target: { value: '36' } });
    expect(onChange.mock.calls.at(-1)[0].root).toBe(36);

    // A very high MIDI note clamps to 128 - sliceCount (124 for 4 chops).
    act(() => {
      midiInput.dispatchEvent(Object.assign(new Event('midimessage'), { data: [144, 127, 90] }));
    });
    fireEvent.click(screen.getByRole('button', { name: /Use last key/ }));
    expect(onChange.mock.calls.at(-1)[0].root).toBe(124);
  });
});
