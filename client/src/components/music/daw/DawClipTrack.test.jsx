import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import DawClipTrack from './DawClipTrack';

const lane = { id: 'lane-1', kind: 'audio', clips: [{
  id: 'clip-1', label: 'Take', audioFilename: 'take.wav', startSec: 0, durationSec: 180, inSec: 0, outSec: 180,
  playbackRate: 1, loop: false, fadeInSec: 0, fadeOutSec: 0, gainDb: 0,
}] };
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
    const { container } = render(<DawClipTrack lane={lane} color="#fff" session={{}} sources={sources} width={18000}
      pxPerSec={100} snap="off" selectedClipId={null} onSelect={() => {}} onEdit={() => {}} onSeek={() => {}} />);
    const canvas = container.querySelector('canvas');
    expect(canvas).not.toBeNull();
    expect(canvas.width).toBe(2000);
    expect(canvas.width).toBeLessThanOrEqual(8192);
  });
});
