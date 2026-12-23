import { describe, expect, it } from 'vitest';
import { filmShotSourceWindow } from './shotSourceWindow.js';

const shot = { startSec: 10, endSec: 14 };
const at = (finishing, over = {}) => filmShotSourceWindow(shot, finishing, { durationSec: 30, fps: 24, ...over });

describe('filmShotSourceWindow', () => {
  it('reads a normal-speed shot forward from its start offset', () => {
    expect(at({ clipStartSec: 1 })).toEqual({ startSec: 1, endSec: 5, requiredEndSec: 5, rate: 1, reversed: false, firstFrameSec: 1, lastFrameSec: 4.958 });
    expect(at(undefined)).toMatchObject({ startSec: 0, endSec: 4 });
  });

  it('spans length times speed', () => {
    expect(at({ speedFps: 24 })).toMatchObject({ rate: 2, endSec: 8, lastFrameSec: 7.958 });
    expect(at({ speedFps: -12, clipStartSec: 1 })).toMatchObject({ rate: 0.5, endSec: 3, lastFrameSec: 2.958 });
  });

  it('rounds seek times down so a 30 fps frame is not skipped', () => {
    expect(at({}, { fps: 30 })).toMatchObject({ lastFrameSec: 3.966 });
    expect(at({ reverse: true }, { fps: 30 })).toMatchObject({ firstFrameSec: 3.966, lastFrameSec: 0 });
    expect(at({ speedFps: 24 }, { fps: 30, durationSec: 8 })).toMatchObject({ lastFrameSec: 7.966 });
  });

  it('opens a sped-up window on the frame the cut\'s resample keeps', () => {
    expect(at({ speedFps: 24 })).toMatchObject({ firstFrameSec: 0.041, lastFrameSec: 7.958 });
    expect(at({ speedFps: 24, reverse: true })).toMatchObject({ firstFrameSec: 7.916, lastFrameSec: 0 });
    expect(at({ speedFps: 48 })).toMatchObject({ firstFrameSec: 0.083 });
  });

  it('keeps a window under one source frame at its start offset', () => {
    const window = filmShotSourceWindow({ startSec: 0, endSec: 0.1 }, { clipStartSec: 1, speedFps: -18 }, { durationSec: 30, fps: 24 });
    expect(window).toMatchObject({ firstFrameSec: 1, lastFrameSec: 1 });
  });

  it('plays a reversed window from its far end back to the offset', () => {
    expect(at({ reverse: true, clipStartSec: 2 })).toMatchObject({ reversed: true, firstFrameSec: 5.958, lastFrameSec: 2 });
  });

  it('stops at the end of a take shorter than the window and still reports what it needs', () => {
    expect(at({ speedFps: 24 }, { durationSec: 3 })).toMatchObject({ endSec: 3, requiredEndSec: 8, lastFrameSec: 2.958 });
    expect(at({ reverse: true }, { durationSec: 3 })).toMatchObject({ firstFrameSec: 2.958, lastFrameSec: 0 });
    expect(at({ clipStartSec: 9 }, { durationSec: 3 })).toMatchObject({ startSec: 3, firstFrameSec: 2.958, lastFrameSec: 2.958 });
  });
});
