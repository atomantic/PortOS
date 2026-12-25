import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DawClipTrack from './DawClipTrack';

const lane = { id: 'lane-1', kind: 'audio', clips: [{
  id: 'clip-1', label: 'Take', audioFilename: 'take.wav', startSec: 0, durationSec: 180, inSec: 0, outSec: 180,
  playbackRate: 1, loop: false, fadeInSec: 0, fadeOutSec: 0, gainDb: 0,
}] };
const session = { bpm: 95, timeSignature: [4, 4] };
// 2000 min/max buckets over a 180 s source: the whole clip spans every bucket.
const sources = { 'take.wav': { seconds: 180, peaks: new Float32Array(4000).map((_, i) => (i % 2 ? 0.5 : -0.5)) } };

describe('DawClipTrack waveform canvas', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 18000; } });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 80; } });
    Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 2 });
  });
  afterEach(() => {
    cleanup();
    delete HTMLElement.prototype.clientWidth;
    delete HTMLElement.prototype.clientHeight;
    delete globalThis.devicePixelRatio;
  });

  it('caps the backing width to the peak buckets a clip spans so a long clip at high zoom stays drawable', () => {
    // 180 s at 100 px/s on a 2x screen asks for 36,000 px, past Chromium's 32,767 canvas limit.
    const { container } = render(<DawClipTrack lane={lane} color="#fff" session={session} sources={sources} width={18000}
      pxPerSec={100} snap="off" selectedClipId={null} onSelect={() => {}} onEdit={() => {}} onSeek={() => {}} />);
    const canvas = container.querySelector('canvas');
    expect(canvas).not.toBeNull();
    expect(canvas.width).toBe(2000);
    expect(canvas.width).toBeLessThanOrEqual(8192);
  });
});

describe('DawClipTrack clip activation', () => {
  afterEach(cleanup);

  const mount = () => {
    const onSelect = vi.fn();
    const onEdit = vi.fn();
    render(<DawClipTrack lane={lane} color="#fff" session={session} sources={{}} width={1800}
      pxPerSec={10} snap="off" selectedClipId={null} onSelect={onSelect} onEdit={onEdit} onSeek={() => {}} />);
    return { clip: screen.getByRole('button', { name: /^Clip Take, bar / }), onSelect, onEdit };
  };

  it('tells clips with the same label apart by the bar they start in', () => {
    // Bar 5 at 95 BPM starts at 10.105263…, which is stored rounded down to a sample.
    const starts = [0, 10.10525, 13];
    render(<DawClipTrack lane={{ ...lane, clips: starts.map((startSec, index) => ({ ...lane.clips[0], id: `clip-${index}`, startSec, durationSec: 1 })) }}
      color="#fff" session={session} sources={{}} width={1800} pxPerSec={10} snap="off" selectedClipId={null} onSelect={() => {}} onEdit={() => {}} onSeek={() => {}} />);
    expect(screen.getAllByRole('button').map((clip) => clip.getAttribute('aria-label'))).toEqual(['Clip Take, bar 1', 'Clip Take, bar 5', 'Clip Take, bar 6']);
  });

  it.each([
    ['Space', async (clip) => { clip.focus(); await userEvent.keyboard(' '); }],
    ['Enter', async (clip) => { clip.focus(); await userEvent.keyboard('{Enter}'); }],
    ['click(), as assistive technology sends it', async (clip) => act(() => clip.click())],
  ])('selects a clip once with %s', async (_label, activate) => {
    const { clip, onSelect } = mount();
    await activate(clip);
    expect(onSelect.mock.calls).toEqual([['clip-1']]);
  });

  it('selects once at the end of a mouse drag, not again on the click that follows', () => {
    const { clip, onSelect, onEdit } = mount();
    fireEvent.pointerDown(clip, { button: 0, clientX: 0 });
    fireEvent.pointerMove(clip, { clientX: 40 });
    fireEvent.pointerUp(clip, { clientX: 40 });
    fireEvent.click(clip, { detail: 1 });
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls).toEqual([['clip-1']]);
  });
});

describe('DawClipTrack Option-free drag and double-click split', () => {
  afterEach(cleanup);

  // 120 BPM in 4/4: 1 beat = 0.5 s, 1 bar = 2 s.
  const gridSession = { bpm: 120, timeSignature: [4, 4] };
  const makeLane = (clipOverrides = {}) => ({
    id: 'lane-1',
    kind: 'audio',
    clips: [{
      id: 'clip-1', label: 'Take', audioFilename: 'take.wav', startSec: 2, durationSec: 4, inSec: 0, outSec: 4,
      playbackRate: 1, loop: false, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, ...clipOverrides,
    }],
  });

  it('bypasses grid snapping while Alt/Option is held during move and trim', () => {
    const currentLane = makeLane();
    let edited = { lanes: [currentLane] };
    const onEdit = vi.fn((fn) => { edited = fn(edited); });
    const { container } = render(
      <DawClipTrack lane={currentLane} color="#fff" session={gridSession} sources={{}} width={800}
        pxPerSec={40} snap="bar" selectedClipId={null} onSelect={() => {}} onEdit={onEdit} onSeek={() => {}} />,
    );
    const clipBtn = screen.getByRole('button', { name: /^Clip Take, bar / });

    // Move by +10 px (+0.25 s at 40 px/s) with altKey: bar snap would stay at 2 s, altKey keeps 2.25 s.
    fireEvent.pointerDown(clipBtn, { button: 0, clientX: 80 });
    fireEvent.pointerMove(clipBtn, { clientX: 90, altKey: true });
    fireEvent.pointerUp(clipBtn, { clientX: 90, altKey: true });
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(edited.lanes[0].clips[0].startSec).toBeCloseTo(2.25, 3);

    // Trim right edge by -10 px (-0.25 s) with altKey: bar snap would keep 4 s, altKey trims to 3.75 s.
    const rightEdge = container.querySelector('.right-0');
    fireEvent.pointerDown(rightEdge, { button: 0, clientX: 240 });
    fireEvent.pointerMove(rightEdge, { clientX: 230, altKey: true });
    fireEvent.pointerUp(rightEdge, { clientX: 230, altKey: true });
    expect(onEdit).toHaveBeenCalledTimes(2);
    expect(edited.lanes[0].clips[0].durationSec).toBeCloseTo(3.75, 3);
  });

  it('splits a non-looped clip on double-click (snapped unless Alt is held) and ignores looped clips', () => {
    const currentLane = makeLane();
    let edited = { lanes: [currentLane] };
    const onEdit = vi.fn((fn) => { edited = fn(edited); });
    render(
      <DawClipTrack lane={currentLane} color="#fff" session={gridSession} sources={{}} width={800}
        pxPerSec={40} snap="beat" selectedClipId={null} onSelect={() => {}} onEdit={onEdit} onSeek={() => {}} />,
    );
    const clipBtn = screen.getByRole('button', { name: /^Clip Take, bar / });
    clipBtn.getBoundingClientRect = () => ({ left: 100, top: 0, width: 160, height: 72, right: 260, bottom: 72 });

    // Click at +66 px (+1.65 s into clip => 3.65 s timeline) with beat snap (0.5 s) -> snaps to 3.5 s.
    fireEvent.doubleClick(clipBtn, { clientX: 166 });
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(edited.lanes[0].clips).toHaveLength(2);
    expect(edited.lanes[0].clips[0].durationSec).toBeCloseTo(1.5, 3);
    expect(edited.lanes[0].clips[1].startSec).toBeCloseTo(3.5, 3);

    // Looped clip cannot be split.
    cleanup();
    const loopedLane = makeLane({ loop: true });
    const onLoopedEdit = vi.fn();
    render(
      <DawClipTrack lane={loopedLane} color="#fff" session={gridSession} sources={{}} width={800}
        pxPerSec={40} snap="beat" selectedClipId={null} onSelect={() => {}} onEdit={onLoopedEdit} onSeek={() => {}} />,
    );
    const loopedBtn = screen.getByRole('button', { name: /^Clip Take, bar / });
    loopedBtn.getBoundingClientRect = () => ({ left: 100, top: 0, width: 160, height: 72, right: 260, bottom: 72 });
    fireEvent.doubleClick(loopedBtn, { clientX: 166 });
    expect(onLoopedEdit).not.toHaveBeenCalled();
  });
});
