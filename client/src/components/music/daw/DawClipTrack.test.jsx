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
