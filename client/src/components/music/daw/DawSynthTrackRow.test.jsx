import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../studio/trackWindows', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, writeTrackWindows: vi.fn(actual.writeTrackWindows) };
});

import { writeTrackWindows } from '../studio/trackWindows';
import DawSynthTrackRow from './DawSynthTrackRow';
import DawTimeline from './DawTimeline';

const SYNTH_SOURCE = [
  'const kick = sound("bd").during("0-4");',
  'const bass = sound("sawtooth").during("0-8");',
].join('\n');

const makeSynthLane = (overrides = {}) => ({
  id: 'synth-1',
  name: 'Synth',
  kind: 'synth',
  gainDb: 0,
  pan: 0,
  muted: false,
  solo: false,
  eq: { lowDb: 0, midDb: 0, highDb: 0 },
  groupId: null,
  duckByLaneId: null,
  duckAmount: 0,
  clips: [],
  synthSource: SYNTH_SOURCE,
  ...overrides,
});

const makeSynthScore = () => ({
  bpm: 120,
  bars: 8,
  seconds: 16,
  tracks: [
    { name: 'kick', windows: [[0, 4]] },
    { name: 'bass', windows: [[0, 8]] },
  ],
});

describe('DawSynthTrackRow writeTrackWindows memoization', () => {
  beforeEach(() => {
    writeTrackWindows.mockClear();
  });

  afterEach(cleanup);

  it('calls writeTrackWindows once on initial render and zero additional times on unrelated prop updates', () => {
    const lane = makeSynthLane();
    const score = makeSynthScore();
    const track = score.tracks[0];
    const allTrackNames = score.tracks.map((item) => item.name);
    const engine = { position: () => 0, synthTrackPeak: () => 0 };
    const onSelect = vi.fn();
    const onEdit = vi.fn();
    const onSeek = vi.fn();

    const { rerender } = render(
      <DawSynthTrackRow
        lane={lane}
        track={track}
        trackIndex={0}
        allTrackNames={allTrackNames}
        score={score}
        peaks={null}
        width={640}
        pxPerSec={40}
        headerWidthRem={14}
        engine={engine}
        playing={false}
        selected={false}
        onSelect={onSelect}
        onEdit={onEdit}
        onSeek={onSeek}
      />,
    );

    expect(writeTrackWindows).toHaveBeenCalledTimes(1);

    // Rerendering with unrelated prop changes (selected, playing, width, pxPerSec) must not re-run writeTrackWindows.
    rerender(
      <DawSynthTrackRow
        lane={lane}
        track={track}
        trackIndex={0}
        allTrackNames={allTrackNames}
        score={score}
        peaks={null}
        width={800}
        pxPerSec={50}
        headerWidthRem={14}
        engine={engine}
        playing
        selected
        onSelect={onSelect}
        onEdit={onEdit}
        onSeek={onSeek}
      />,
    );

    expect(writeTrackWindows).toHaveBeenCalledTimes(1);

    // Updating lane.synthSource must recompute canEditWindows.
    rerender(
      <DawSynthTrackRow
        lane={{ ...lane, synthSource: `${SYNTH_SOURCE}\n// edited` }}
        track={track}
        trackIndex={0}
        allTrackNames={allTrackNames}
        score={score}
        peaks={null}
        width={800}
        pxPerSec={50}
        headerWidthRem={14}
        engine={engine}
        playing
        selected
        onSelect={onSelect}
        onEdit={onEdit}
        onSeek={onSeek}
      />,
    );

    expect(writeTrackWindows).toHaveBeenCalledTimes(2);
  });

  it('calls writeTrackWindows zero additional times during DawTimeline rangePreview drags', () => {
    const lane = makeSynthLane();
    const score = makeSynthScore();
    const session = {
      id: 'daw-synth',
      bpm: 120,
      timeSignature: [4, 4],
      bars: 8,
      loopRange: null,
      groups: [],
      returns: [],
      lanes: [lane],
    };
    const live = { [lane.id]: { validated: { engineScore: score } } };
    const engine = { position: () => 0, synthTrackPeak: () => 0 };
    const onTimeSelection = vi.fn();

    const { container } = render(
      <DawTimeline
        session={session}
        seconds={16}
        sources={{}}
        live={live}
        engine={engine}
        playing={false}
        positionRevision={0}
        pxPerSec={40}
        snap="bar"
        selection={null}
        onSelect={vi.fn()}
        onEdit={vi.fn()}
        onSeek={vi.fn()}
        onTimeSelection={onTimeSelection}
      />,
    );

    // Once per synth track on initial mount.
    expect(writeTrackWindows).toHaveBeenCalledTimes(2);

    const timeline = container.querySelector('[data-daw-timeline]');
    const laneEl = container.querySelector('[data-daw-lane-id="synth-1"]');
    const trackEl = container.querySelector('[data-daw-range-track="kick"]');
    laneEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 200, width: 800, height: 200 });
    trackEl.getBoundingClientRect = () => ({ left: 200, top: 40, right: 840, bottom: 104, width: 640, height: 64 });

    writeTrackWindows.mockClear();

    // Drag across multiple bars so DawTimeline updates rangePreview several times.
    fireEvent.pointerDown(trackEl, { button: 0, pointerId: 1, clientX: 200, clientY: 60 });
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 280, clientY: 60 });
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 360, clientY: 60 });
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 440, clientY: 60 });
    expect(container.querySelector('[data-time-selection]')).not.toBeNull();
    fireEvent.pointerUp(timeline, { pointerId: 1, clientX: 440, clientY: 60 });

    expect(onTimeSelection).toHaveBeenCalledWith({ laneIds: ['synth-1'], startSec: 0, endSec: 6 });
    expect(writeTrackWindows).not.toHaveBeenCalled();
  });
});

describe('DawSynthTrackRow level reset', () => {
  afterEach(cleanup);

  it('double-clicking the track level slider commits 100% (1)', () => {
    const lane = makeSynthLane({ synthMix: { levels: { kick: 0.4 } } });
    const score = makeSynthScore();
    const engine = { position: () => 0, synthTrackPeak: () => 0 };
    const onEdit = vi.fn();
    render(
      <DawSynthTrackRow lane={lane} track={score.tracks[0]} trackIndex={0} allTrackNames={['kick', 'bass']} score={score}
        peaks={null} width={640} pxPerSec={40} headerWidthRem={14} engine={engine} playing={false} selected={false}
        onSelect={vi.fn()} onEdit={onEdit} onSeek={vi.fn()} />,
    );
    fireEvent.doubleClick(screen.getByRole('slider', { name: 'kick level' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    const next = onEdit.mock.calls[0][0]({ lanes: [lane] });
    expect(next.lanes[0].synthMix?.levels?.kick).toBeUndefined(); // 1 is the default and is omitted
  });
});
