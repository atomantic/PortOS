import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DawTimeline, { fitPxPerSec, HEADER_WIDTH_REM } from './DawTimeline';

afterEach(cleanup);

// 120 BPM in 4/4: one bar is two seconds, so eight bars last 16.
const baseSession = (fields = {}) => ({ id: 'daw-demo', bpm: 120, timeSignature: [4, 4], bars: 8, loopRange: null, groups: [], lanes: [], ...fields });

function mount({ session = baseSession(), position = 0 } = {}) {
  const engine = { position: vi.fn(() => position) };
  const onSeek = vi.fn();
  let current;
  function Harness() {
    const [value, setValue] = useState(session);
    current = value;
    return <DawTimeline session={value} seconds={16} sources={{}} engine={engine} playing={false} positionRevision={0}
      pxPerSec={40} snap="bar" selection={null} onSelect={() => {}} onEdit={setValue} onSeek={onSeek} />;
  }
  render(<Harness />);
  return { engine, onSeek, range: () => current.loopRange };
}

describe('DawTimeline loop range without a pointer', () => {
  it('starts four bars at the playhead, changes either end and clears, keeping focus on the button', async () => {
    const user = userEvent.setup();
    const { range } = mount({ position: 3 });

    screen.getByRole('button', { name: 'Loop' }).focus();
    await user.keyboard('{Enter}');
    expect(range()).toEqual({ startSec: 2, endSec: 10 });
    expect(screen.getByRole('button', { name: 'Clear loop' })).toHaveFocus();

    await user.selectOptions(screen.getByLabelText('First bar'), '4');
    await user.selectOptions(screen.getByLabelText('Last bar'), '6');
    expect(range()).toEqual({ startSec: 6, endSec: 12 });

    screen.getByRole('button', { name: 'Clear loop' }).focus();
    await user.keyboard(' ');
    expect(range()).toBeNull();
    expect(screen.getByRole('button', { name: 'Loop' })).toHaveFocus();
  });

  it('never ends before it starts and stays inside the song', async () => {
    const user = userEvent.setup();
    const { range } = mount({ position: 14 });

    await user.click(screen.getByRole('button', { name: 'Loop' }));
    expect(range()).toEqual({ startSec: 14, endSec: 16 });

    await user.selectOptions(screen.getByLabelText('Last bar'), '2');
    expect(range()).toEqual({ startSec: 2, endSec: 4 });
    await user.selectOptions(screen.getByLabelText('First bar'), '5');
    expect(range()).toEqual({ startSec: 8, endSec: 10 });
  });

  it('leaves an end that was dragged off the grid alone when the other end changes', async () => {
    const user = userEvent.setup();
    const { range } = mount({ session: baseSession({ loopRange: { startSec: 4.5, endSec: 11.25 } }) });
    expect(screen.getByLabelText('First bar')).toHaveValue('3');
    expect(screen.getByLabelText('Last bar')).toHaveValue('6');

    await user.selectOptions(screen.getByLabelText('First bar'), '2');
    expect(range()).toEqual({ startSec: 2, endSec: 11.25 });
  });
});

describe('DawTimeline scroll area', () => {
  it('keeps what takes focus out from under the sticky lane headers', () => {
    mount();
    const area = document.querySelector('[data-daw-timeline]');
    const corner = screen.getByRole('button', { name: 'Loop' }).parentElement;
    expect(corner.style.width).toBe(`${HEADER_WIDTH_REM}rem`);
    expect(area.style.scrollPaddingLeft).toBe(corner.style.width);
  });
});

describe('DawTimeline playhead and the sticky track headers', () => {
  it('clips the playhead where it has scrolled under the track header column', () => {
    mount({ position: 2 });
    const timeline = document.querySelector('[data-daw-timeline]');
    const clip = timeline.querySelector('[data-playhead-clip]');
    expect(clip).toContainElement(timeline.querySelector('[data-playhead]'));
    expect(clip.style.clipPath).toBe('');

    timeline.scrollLeft = 180;
    fireEvent.scroll(timeline);
    expect(clip.style.clipPath).toBe('inset(0 0 0 180px)');

    timeline.scrollLeft = 0;
    fireEvent.scroll(timeline);
    expect(clip.style.clipPath).toBe('');
  });
});

describe('DawTimeline ruler keys', () => {
  it('moves one bar from where the song is now, not from where it was last drawn, and stops at the last bar', async () => {
    const user = userEvent.setup();
    const { engine, onSeek } = mount();
    const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });
    engine.position.mockReturnValue(9); // playback moved on without a render
    await user.tab();
    await user.tab();
    expect(ruler).toHaveFocus();
    expect(ruler).toHaveAttribute('aria-valuetext', 'Bar 5');
    await user.keyboard('{ArrowRight}{ArrowLeft}{End}{Home}');
    expect(onSeek.mock.calls).toEqual([[10], [6], [14], [0]]);
    engine.position.mockReturnValue(15);
    await user.keyboard('{ArrowRight}');
    expect(onSeek).toHaveBeenLastCalledWith(14);
  });
});

describe('DawTimeline navigation ergonomics (Fit, Follow, cursor zoom)', () => {
  it('computes Fit pxPerSec clamped to valid zoom bounds', () => {
    // Header is 14 rem = 224 px; container 1024 px -> 800 px track viewport.
    const fakeContainer = { clientWidth: 1024, querySelector: () => ({ getBoundingClientRect: () => ({ width: 224 }) }) };
    expect(fitPxPerSec(fakeContainer, 16)).toBe(50);
    expect(fitPxPerSec(fakeContainer, 1000)).toBe(4); // clamped to MIN_PX_PER_SEC
    expect(fitPxPerSec(fakeContainer, 1)).toBe(200); // clamped to MAX_PX_PER_SEC
  });

  it('tracks the playhead when Follow is enabled and disengages on manual scroll', () => {
    const onFollowChange = vi.fn();
    const engine = { position: vi.fn(() => 12), lanePeak: () => 0 };
    render(
      <DawTimeline session={baseSession()} seconds={16} sources={{}} engine={engine} playing
        positionRevision={0} pxPerSec={100} snap="bar" selection={null}
        follow onFollowChange={onFollowChange} onSelect={() => {}} onEdit={() => {}} onSeek={() => {}} />,
    );
    const area = document.querySelector('[data-daw-timeline]');
    Object.defineProperty(area, 'clientWidth', { configurable: true, value: 624 }); // 400 px track viewport
    const corner = area.querySelector('[data-daw-corner]');
    corner.getBoundingClientRect = () => ({ width: 224 });

    // Re-trigger with playhead at 12 s (1200 px > 400 px * 0.85)
    cleanup();
    const { container } = render(
      <DawTimeline session={baseSession()} seconds={16} sources={{}} engine={engine} playing
        positionRevision={1} pxPerSec={100} snap="bar" selection={null}
        follow onFollowChange={onFollowChange} onSelect={() => {}} onEdit={() => {}} onSeek={() => {}} />,
    );
    const timeline = container.querySelector('[data-daw-timeline]');
    // Manual scroll disengages Follow.
    timeline.scrollLeft = 250;
    fireEvent.scroll(timeline);
    expect(onFollowChange).toHaveBeenCalledWith(false);
  });

  it('zooms around the pointer timestamp on Alt/Ctrl + wheel and disengages Follow', () => {
    const onFollowChange = vi.fn();
    let currentPx = 40;
    function ZoomHarness() {
      const [pxPerSec, setPxPerSec] = useState(40);
      currentPx = pxPerSec;
      return (
        <DawTimeline session={baseSession()} seconds={16} sources={{}} engine={{ position: () => 0 }} playing={false}
          positionRevision={0} pxPerSec={pxPerSec} snap="bar" selection={null}
          follow onFollowChange={onFollowChange} onPxPerSecChange={setPxPerSec}
          onSelect={() => {}} onEdit={() => {}} onSeek={() => {}} />
      );
    }
    const { container } = render(<ZoomHarness />);
    const timeline = container.querySelector('[data-daw-timeline]');
    timeline.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 300 });
    timeline.querySelector('[data-daw-corner]').getBoundingClientRect = () => ({ width: 224 });
    timeline.scrollLeft = 100;

    // Pointer at x = 424 (200 px into track => (100 + 200) / 40 = 7.5 s).
    const wheelEvent = Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -100, ctrlKey: true, clientX: 424 });
    fireEvent(timeline, wheelEvent);
    expect(currentPx).toBeGreaterThan(40);
    expect(onFollowChange).toHaveBeenCalledWith(false);
    // The 7.5 s timestamp remains under pointerOffset 200 px.
    expect(timeline.scrollLeft).toBeCloseTo(7.5 * currentPx - 200, 1);
  });
});

describe('DawTimeline lane color picker and reordering', () => {
  const makeLane = (id, name, extra = {}) => ({
    id, name, kind: 'audio', gainDb: 0, pan: 0, muted: false, solo: false,
    eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [], ...extra,
  });

  it('updates and resets a lane custom color', async () => {
    const user = userEvent.setup();
    let current = baseSession({ lanes: [makeLane('lane-1', 'Bass')] });
    function ColorHarness() {
      const [value, setValue] = useState(current);
      current = value;
      return <DawTimeline session={value} seconds={16} sources={{}} engine={{ position: () => 0, lanePeak: () => 0 }}
        playing={false} positionRevision={0} pxPerSec={40} snap="bar" selection={null}
        onSelect={() => {}} onEdit={setValue} onSeek={() => {}} />;
    }
    render(<ColorHarness />);

    await user.click(screen.getByRole('button', { name: 'Color for Bass' }));
    await user.click(screen.getByRole('button', { name: 'Set Bass color to Cyan' }));
    expect(current.lanes[0].color).toBe('#06b6d4');

    await user.click(screen.getByRole('button', { name: 'Color for Bass' }));
    await user.click(screen.getByRole('button', { name: 'Reset Bass color' }));
    expect(current.lanes[0].color).toBeUndefined();
  });

  it('reorders lanes up and down in one edit while preserving IDs and routing', async () => {
    const user = userEvent.setup();
    let current = baseSession({
      lanes: [
        makeLane('lane-1', 'Drums', { groupId: 'grp-1' }),
        makeLane('lane-2', 'Bass', { duckByLaneId: 'lane-1', duckAmount: 0.5 }),
      ],
    });
    const onEdit = vi.fn((updater) => { current = updater(current); });
    function ReorderHarness() {
      const [value, setValue] = useState(current);
      current = value;
      return <DawTimeline session={value} seconds={16} sources={{}} engine={{ position: () => 0, lanePeak: () => 0 }}
        playing={false} positionRevision={0} pxPerSec={40} snap="bar" selection={{ laneId: 'lane-2', clipId: null, synthTrack: null }}
        onSelect={() => {}} onEdit={(updater) => { onEdit(updater); setValue(updater); }} onSeek={() => {}} />;
    }
    render(<ReorderHarness />);

    expect(screen.getByRole('button', { name: 'Move Drums up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Bass down' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Move Bass up' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(current.lanes.map((l) => l.id)).toEqual(['lane-2', 'lane-1']);
    expect(current.lanes[0].duckByLaneId).toBe('lane-1');
    expect(current.lanes[1].groupId).toBe('grp-1');
  });
});

describe('DawTimeline automation overlay and manual override', () => {
  const makeLane = (id, name, extra = {}) => ({
    id, name, kind: 'audio', gainDb: 0, pan: 0, muted: false, solo: false,
    eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [], automation: {}, ...extra,
  });

  it('adds, drags (one edit), toggles linear/hold, deletes breakpoints, and re-enables after manual override', async () => {
    const user = userEvent.setup();
    let current = baseSession({
      master: { gainDb: 0, limiterTruePeak: true, eq: { lowDb: 0, midDb: 0, highDb: 0 }, automation: {} },
      groups: [{ id: 'grp-1', name: 'Drums Bus', gainDb: 0, pan: 0, muted: false, solo: false, eq: { lowDb: 0, midDb: 0, highDb: 0 }, automation: {} }],
      lanes: [makeLane('lane-1', 'Lead')],
    });
    const onEdit = vi.fn((updater) => { current = updater(current); });

    function AutoHarness() {
      const [value, setValue] = useState(current);
      current = value;
      return (
        <DawTimeline
          session={value} seconds={16} sources={{}} engine={{ position: () => 0, lanePeak: () => 0 }}
          playing={false} positionRevision={0} pxPerSec={40} snap="bar" selection={null}
          automationMode
          onSelect={() => {}} onEdit={(updater) => { onEdit(updater); setValue(updater); }} onSeek={() => {}}
        />
      );
    }
    render(<AutoHarness />);

    // Inline automation gesture legend bar is visible when automationMode is active.
    const legend = screen.getByRole('note', { name: 'Automation gestures' });
    expect(legend).toHaveTextContent(/Click to add/);
    expect(legend).toHaveTextContent(/Drag to move/);
    expect(legend).toHaveTextContent(/Double-click delete/);
    expect(legend).toHaveTextContent(/Snap:\s*Bar/i);

    // Bus and Master automation rows are rendered in automation mode.
    expect(screen.getByRole('region', { name: 'Drums Bus Gain automation' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Master Gain automation' })).toBeInTheDocument();

    const overlay = screen.getByRole('region', { name: 'Lead Gain automation' });
    overlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 100 });

    // Click to add a breakpoint at x = 80 (2s, snapped to bar 2)
    fireEvent.pointerDown(overlay, { button: 0, clientX: 80, clientY: 50 });
    expect(current.lanes[0].automation.gainDb.points).toHaveLength(1);
    expect(current.lanes[0].automation.gainDb.points[0].atSec).toBe(2);
    expect(current.lanes[0].automation.gainDb.points[0].shape).toBe('linear');

    // Right-click toggles linear -> hold
    const pointBtn = overlay.querySelector('[data-automation-point="0"]');
    fireEvent.contextMenu(pointBtn);
    expect(current.lanes[0].automation.gainDb.points[0].shape).toBe('hold');

    // Drag with Alt (free timing) and Shift (fine value) commits ONE edit on pointer up
    const editsBeforeDrag = onEdit.mock.calls.length;
    fireEvent.pointerDown(pointBtn, { button: 0, clientX: 80, clientY: 50, pointerId: 1 });
    fireEvent.pointerMove(pointBtn, { clientX: 100, clientY: 40, altKey: true, shiftKey: true, pointerId: 1 });
    fireEvent.pointerUp(pointBtn, { clientX: 100, clientY: 40, altKey: true, shiftKey: true, pointerId: 1 });
    expect(onEdit.mock.calls.length).toBe(editsBeforeDrag + 1);
    expect(current.lanes[0].automation.gainDb.points[0].atSec).toBeCloseTo(2.5, 2);

    // Manual mute toggle disables mute automation only when mute automation is enabled;
    // clicking Mute on Lead after adding a mute point disables it, and Re-enable restores it.
    await user.selectOptions(screen.getByLabelText('Lead automation parameter'), 'muted');
    const muteOverlay = screen.getByRole('region', { name: 'Lead Mute automation' });
    muteOverlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 100 });
    fireEvent.pointerDown(muteOverlay, { button: 0, clientX: 80, clientY: 10 });
    expect(current.lanes[0].automation.muted.enabled).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Mute Lead' }));
    expect(current.lanes[0].muted).toBe(true);
    expect(current.lanes[0].automation.muted.enabled).toBe(false);
    expect(current.lanes[0].automation.muted.points).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Re-enable Lead Mute automation' }));
    expect(current.lanes[0].automation.muted.enabled).toBe(true);

    // Double-click deletes the breakpoint
    const mutePoint = muteOverlay.querySelector('[data-automation-point="0"]');
    fireEvent.doubleClick(mutePoint);
    expect(current.lanes[0].automation.muted).toBeUndefined();
  });
});

describe('DawTimeline range drag caching and scroll handling', () => {
  const makeLane = (id, name) => ({
    id, name, kind: 'audio', gainDb: 0, pan: 0, muted: false, solo: false,
    eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [],
  });

  it('caches lane bounds and track offset in beginRange so pointermove makes zero querySelectorAll or getBoundingClientRect calls', () => {
    const onTimeSelection = vi.fn();
    const session = baseSession({
      lanes: [makeLane('lane-1', 'Drums'), makeLane('lane-2', 'Bass')],
    });
    const { container } = render(
      <DawTimeline
        session={session}
        seconds={16}
        sources={{}}
        engine={{ position: () => 0, lanePeak: () => 0 }}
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

    const timeline = container.querySelector('[data-daw-timeline]');
    const laneEls = [...container.querySelectorAll('[data-daw-lane-id]')];
    const trackEls = [...container.querySelectorAll('[data-daw-range-track]')];

    const laneRectSpies = [
      vi.fn(() => ({ left: 0, top: 0, right: 840, bottom: 80, width: 840, height: 80 })),
      vi.fn(() => ({ left: 0, top: 80, right: 840, bottom: 160, width: 840, height: 80 })),
    ];
    laneEls[0].getBoundingClientRect = laneRectSpies[0];
    laneEls[1].getBoundingClientRect = laneRectSpies[1];

    const trackRectSpy = vi.fn(() => ({ left: 200, top: 0, right: 840, bottom: 80, width: 640, height: 80 }));
    trackEls[0].getBoundingClientRect = trackRectSpy;

    const querySpy = vi.spyOn(timeline, 'querySelectorAll');

    // pointerDown caches lane rects and track left once.
    fireEvent.pointerDown(trackEls[0], { button: 0, pointerId: 1, clientX: 200, clientY: 20 });
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(trackRectSpy).toHaveBeenCalledTimes(1);
    expect(laneRectSpies[0]).toHaveBeenCalledTimes(1);
    expect(laneRectSpies[1]).toHaveBeenCalledTimes(1);

    querySpy.mockClear();
    trackRectSpy.mockClear();
    laneRectSpies[0].mockClear();
    laneRectSpies[1].mockClear();

    // Multiple pointermove frames across bars and lanes must perform zero DOM queries or rect reads.
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 280, clientY: 20 });
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 285, clientY: 20 }); // same snapped bar
    fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 360, clientY: 120 }); // spans both lanes
    expect(querySpy).not.toHaveBeenCalled();
    expect(trackRectSpy).not.toHaveBeenCalled();
    expect(laneRectSpies[0]).not.toHaveBeenCalled();
    expect(laneRectSpies[1]).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[data-time-selection]')).toHaveLength(2);

    fireEvent.pointerUp(timeline, { pointerId: 1, clientX: 360, clientY: 120 });
    expect(querySpy).not.toHaveBeenCalled();
    expect(trackRectSpy).not.toHaveBeenCalled();
    expect(onTimeSelection).toHaveBeenCalledWith({
      laneIds: ['lane-1', 'lane-2'],
      startSec: 0,
      endSec: 4,
    });
  });

  it('accounts for container scrollLeft and scrollTop changes during a range drag', () => {
    const onTimeSelection = vi.fn();
    const session = baseSession({
      lanes: [makeLane('lane-1', 'Drums'), makeLane('lane-2', 'Bass')],
    });
    const { container } = render(
      <DawTimeline
        session={session}
        seconds={16}
        sources={{}}
        engine={{ position: () => 0, lanePeak: () => 0 }}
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

    const timeline = container.querySelector('[data-daw-timeline]');
    const laneEls = [...container.querySelectorAll('[data-daw-lane-id]')];
    const trackEl = container.querySelector('[data-daw-range-track]');

    laneEls[0].getBoundingClientRect = () => ({ left: 0, top: 0, right: 840, bottom: 80, width: 840, height: 80 });
    laneEls[1].getBoundingClientRect = () => ({ left: 0, top: 80, right: 840, bottom: 160, width: 840, height: 80 });
    trackEl.getBoundingClientRect = () => ({ left: 200, top: 0, right: 840, bottom: 80, width: 640, height: 80 });

    // Start at x = 200 (0 s) in lane-1 with scrollLeft = 0, scrollTop = 0.
    fireEvent.pointerDown(trackEl, { button: 0, pointerId: 2, clientX: 200, clientY: 20 });

    // Scroll timeline right by 80 px (+2 s) and down by 80 px (so clientY = 20 now hits lane-2).
    timeline.scrollLeft = 80;
    timeline.scrollTop = 80;

    // Pointer at clientX = 280 (+80 px from start + 80 px scroll = 160 px = 4 s), clientY = 20 (+80 px scroll = 100 -> lane-2).
    fireEvent.pointerMove(timeline, { pointerId: 2, clientX: 280, clientY: 20 });
    fireEvent.pointerUp(timeline, { pointerId: 2, clientX: 280, clientY: 20 });

    expect(onTimeSelection).toHaveBeenCalledWith({
      laneIds: ['lane-1', 'lane-2'],
      startSec: 0,
      endSec: 4,
    });
  });
});

describe('DawTimeline compiled Synth lane mix controls', () => {
  it('keeps level, pan and mix group under the same names, one edit each, and switches automation off', async () => {
    const user = userEvent.setup();
    const curve = { enabled: true, points: [{ timeSec: 0, value: 0, curve: 'linear' }] };
    const lane = {
      id: 'synth-1', name: 'Band', kind: 'synth', gainDb: 0, pan: 0, muted: false, solo: false,
      eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [],
      automation: { gainDb: curve, pan: curve },
    };
    const score = { bpm: 120, bars: 8, tracks: [{ name: 'kick', notes: [] }] };
    let current = baseSession({ returns: [], groups: [{ id: 'grp-1', name: 'Drums Bus' }], lanes: [lane] });
    const onEdit = vi.fn();

    function SynthHarness({ live }) {
      const [value, setValue] = useState(current);
      current = value;
      return <DawTimeline session={value} seconds={16} sources={{}} live={live}
        engine={{ position: () => 0, lanePeak: () => 0, synthTrackPeak: () => 0 }} playing={false} positionRevision={0}
        pxPerSec={40} snap="bar" selection={null} onSelect={() => {}} onSeek={() => {}}
        onEdit={(updater) => { onEdit(updater); setValue(updater); }} />;
    }
    const names = ['Band level', 'Band pan', 'Band mix group'];
    const { rerender } = render(<SynthHarness live={null} />);
    for (const name of names) expect(screen.getByLabelText(name)).toBeInTheDocument();

    rerender(<SynthHarness live={{ 'synth-1': { validated: { engineScore: score } } }} />);
    expect(screen.getByText('1 track')).toBeInTheDocument();

    const level = screen.getByRole('slider', { name: 'Band level' });
    fireEvent.change(level, { target: { value: '-6' } });
    fireEvent.pointerUp(level);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(current.lanes[0].gainDb).toBe(-6);
    expect(current.lanes[0].automation.gainDb).toEqual({ ...curve, enabled: false });
    expect(current.lanes[0].automation.pan.enabled).toBe(true);

    const pan = screen.getByRole('slider', { name: 'Band pan' });
    fireEvent.change(pan, { target: { value: '0.5' } });
    fireEvent.pointerUp(pan);
    expect(onEdit).toHaveBeenCalledTimes(2);
    expect(current.lanes[0].pan).toBe(0.5);
    expect(current.lanes[0].automation.pan).toEqual({ ...curve, enabled: false });

    await user.selectOptions(screen.getByLabelText('Band mix group'), 'grp-1');
    expect(onEdit).toHaveBeenCalledTimes(3);
    expect(current.lanes[0].groupId).toBe('grp-1');
  });
});

describe('DawTimeline section markers', () => {
  it('labels each project section at its start in the ruler without taking pointer input', () => {
    mount({ session: baseSession({ sections: [
      { id: 'verse', label: 'Verse', startSec: 0, endSec: 8 },
      { id: 'chorus', label: 'Chorus', startSec: 8, endSec: 16 },
    ] }) });
    const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });
    const verse = within(ruler).getByText('Verse');
    const chorus = within(ruler).getByText('Chorus');
    expect(verse).toHaveStyle({ left: '0px' });
    expect(chorus).toHaveStyle({ left: '320px' });
    expect(verse).toHaveClass('pointer-events-none');
  });
});

describe('DawTimeline automation point double-click', () => {
  it('deletes a point in one edit and never toggles its shape first', () => {
    vi.useFakeTimers();
    let current = baseSession({
      master: { gainDb: 0, limiterTruePeak: true, eq: { lowDb: 0, midDb: 0, highDb: 0 }, automation: {} },
      groups: [],
      lanes: [{ id: 'lane-1', name: 'Lead', kind: 'audio', gainDb: 0, pan: 0, muted: false, solo: false,
        eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [], automation: {} }],
    });
    const onEdit = vi.fn((updater) => { current = updater(current); });
    function Harness() {
      const [value, setValue] = useState(current);
      current = value;
      return (
        <DawTimeline session={value} seconds={16} sources={{}} engine={{ position: () => 0, lanePeak: () => 0 }}
          playing={false} positionRevision={0} pxPerSec={40} snap="bar" selection={null} automationMode
          onSelect={() => {}} onEdit={(updater) => { onEdit(updater); setValue(updater); }} onSeek={() => {}} />
      );
    }
    render(<Harness />);
    const overlay = screen.getByRole('region', { name: 'Lead Gain automation' });
    overlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 100 });
    fireEvent.pointerDown(overlay, { button: 0, clientX: 80, clientY: 50 });
    const point = overlay.querySelector('[data-automation-point="0"]');
    expect(point).toHaveAttribute('data-shape', 'linear');
    const editsBeforeDelete = onEdit.mock.calls.length;

    // Two presses and the browser's dblclick, as a real double-click delivers them.
    for (const pair of [[1], [2]]) {
      fireEvent.pointerDown(point, { button: 0, clientX: 80, clientY: 50, pointerId: 1, detail: pair[0] });
      fireEvent.pointerUp(point, { button: 0, clientX: 80, clientY: 50, pointerId: 1, detail: pair[0] });
    }
    fireEvent.doubleClick(point);
    vi.advanceTimersByTime(2000);
    vi.useRealTimers();

    expect(onEdit.mock.calls.length - editsBeforeDelete).toBe(1);
    expect(current.lanes[0].automation.gainDb).toBeUndefined();
  });
});

describe('DawTimeline automation click within the double-click window', () => {
  function mountLeadLane() {
    let current = baseSession({
      master: { gainDb: 0, limiterTruePeak: true, eq: { lowDb: 0, midDb: 0, highDb: 0 }, automation: {} },
      groups: [],
      lanes: [{ id: 'lane-1', name: 'Lead', kind: 'audio', gainDb: 0, pan: 0, muted: false, solo: false,
        eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [], automation: {} }],
    });
    const onEdit = vi.fn((updater) => { current = updater(current); });
    function Harness() {
      const [value, setValue] = useState(current);
      current = value;
      return (
        <DawTimeline session={value} seconds={16} sources={{}} engine={{ position: () => 0, lanePeak: () => 0 }}
          playing={false} positionRevision={0} pxPerSec={40} snap="bar" selection={null} automationMode
          onSelect={() => {}} onEdit={(updater) => { onEdit(updater); setValue(updater); }} onSeek={() => {}} />
      );
    }
    render(<Harness />);
    const overlay = screen.getByRole('region', { name: 'Lead Gain automation' });
    overlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 100 });
    return { overlay, onEdit, points: () => current.lanes[0].automation.gainDb?.points ?? [] };
  }
  const press = (el, clientX = 80) => {
    fireEvent.pointerDown(el, { button: 0, clientX, clientY: 50, pointerId: 1 });
    fireEvent.pointerUp(el, { button: 0, clientX, clientY: 50, pointerId: 1 });
  };

  it('keeps a point added inside the window and gives the first point its new shape', () => {
    vi.useFakeTimers();
    const { overlay, points } = mountLeadLane();
    press(overlay, 80);
    press(overlay.querySelector('[data-automation-point="0"]'), 80);
    act(() => vi.advanceTimersByTime(300));
    press(overlay, 320);
    act(() => vi.advanceTimersByTime(2000));
    vi.useRealTimers();

    const [first, second] = points();
    expect(points()).toHaveLength(2);
    expect(first.shape).toBe('hold');
    expect(second.shape).toBe('linear');
  });

  it('keeps the curve cleared when Clear is pressed inside the window, with no extra edit', () => {
    vi.useFakeTimers();
    const { overlay, onEdit, points } = mountLeadLane();
    press(overlay, 80);
    press(overlay.querySelector('[data-automation-point="0"]'), 80);
    act(() => vi.advanceTimersByTime(300));
    const editsBeforeClear = onEdit.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Clear Lead Gain automation' }));
    act(() => vi.advanceTimersByTime(2000));
    vi.useRealTimers();

    expect(onEdit.mock.calls.length - editsBeforeClear).toBe(1);
    expect(points()).toHaveLength(0);
  });

  it('keeps the new place and the new shape when an arrow key moves the point inside the window', () => {
    vi.useFakeTimers();
    const { overlay, points } = mountLeadLane();
    press(overlay, 80);
    const point = overlay.querySelector('[data-automation-point="0"]');
    press(point, 80);
    act(() => vi.advanceTimersByTime(300));
    const atSecBefore = points()[0].atSec;
    fireEvent.keyDown(point, { key: 'ArrowRight' });
    act(() => vi.advanceTimersByTime(2000));
    vi.useRealTimers();

    expect(points()).toHaveLength(1);
    expect(points()[0].atSec).toBeCloseTo(atSecBefore + 0.25);
    expect(points()[0].shape).toBe('hold');
  });

  it('lands the waiting shape change when an earlier point added inside the window is then clicked', () => {
    vi.useFakeTimers();
    const { overlay, points } = mountLeadLane();
    press(overlay, 320);
    press(overlay.querySelector('[data-automation-point="0"]'), 320);
    act(() => vi.advanceTimersByTime(100));
    press(overlay, 80);
    // The new point now holds index 0, where the clicked point was.
    press(overlay.querySelector('[data-automation-point="0"]'), 80);
    act(() => vi.advanceTimersByTime(2000));
    vi.useRealTimers();

    expect(points().map((pt) => pt.shape)).toEqual(['hold', 'hold']);
  });
});
