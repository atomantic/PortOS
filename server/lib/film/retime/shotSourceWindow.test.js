import { describe, expect, it } from 'vitest';
import { filmShotSourceWindow, filmSourceFrameSec } from './shotSourceWindow.js';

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

// Every film frame is compared with a real cut in routes/writersRoom.filmHandoff.test.js.
describe('filmSourceFrameSec', () => {
  const frameAt = (finishing, withinSec, over = {}) => filmSourceFrameSec(shot, finishing, withinSec, { durationSec: 30, fps: 24, ...over }) * 24;

  it.each([11, 25, 37].flatMap((start) => [-12, 0, 12, 24].map((speedFps) => [start, speedFps])))(
    'opens a clip set to start on frame %i at %i fps faster on the frame the cut shows first', (start, speedFps) => {
      const finishing = { clipStartSec: Math.round((start / 24) * 1000) / 1000, speedFps };
      const first = Math.round(at(finishing).firstFrameSec * 24);
      expect([0, 0.041].map((sec) => Math.floor(frameAt(finishing, sec)))).toEqual([first, first]);
      expect(Math.floor(frameAt(finishing, 0, { playing: true }))).toBe(first);
    },
  );

  it('counts the frames of a shot that starts between two film frames as the cut does', () => {
    // The cut rounds a start at 10.03 s (frame 240.72) up to frame 241, so film frame 242 is the second of the shot.
    const second = filmSourceFrameSec({ startSec: 10.03, endSec: 14 }, { clipStartSec: 1 }, 242.5 / 24 - 10.03, { durationSec: 30, fps: 24 });
    expect(Math.floor(second * 24)).toBe(25);
  });

  it('lands well inside the frame, and near its top when the clip plays on', () => {
    expect(frameAt({ clipStartSec: 0.458 }, 0)).toBeCloseTo(11.49, 6);
    expect(frameAt({ clipStartSec: 0.458 }, 0, { playing: true })).toBeCloseTo(11.05, 6);
    expect(frameAt({}, 0, { playing: true })).toBe(0);
  });

  it('stays on the last frame of a take that has run out, or that the shot starts past', () => {
    expect(Math.floor(frameAt({ clipStartSec: 1 }, 3.5, { durationSec: 3 }))).toBe(71);
    expect(Math.floor(frameAt({ clipStartSec: 9 }, 0, { durationSec: 3 }))).toBe(71);
  });
});
