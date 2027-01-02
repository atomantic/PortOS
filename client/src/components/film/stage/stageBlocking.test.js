import { describe, expect, it } from 'vitest';
import { cameraFromView, keepView, keepViewState, markNote, markPosition, moveRefusal } from './stageBlocking.js';

const keys = (count, value) => Array.from({ length: count }, (_, i) => ({ at: i / (count - 1 || 1), ...value }));
const mark = { position: [0, 0, 0], facingDegrees: 0, pose: 'stand' };
const camera = { position: [0, 2, 6], target: [0, 1, 0], focalLengthMm: 35 };
const shot = (extra = {}) => ({ holderId: null, aimId: null, camera: [], blocking: [{ instanceId: 'ann', keys: keys(1, mark) }], ...extra });
const ready = { available: true, playing: false, names: { ann: 'Ann', bob: 'Bob' } };

describe('moving a person', () => {
  it('is refused with the reason while there is nothing to save to, while the film plays and when no mark fits any more', () => {
    expect(moveRefusal(shot(), 'ann', 0.3, ready)).toBeNull();
    expect(moveRefusal(shot(), 'ann', 0.3, { ...ready, available: false })).toBe('Save the screenplay to move people.');
    expect(moveRefusal(shot(), 'ann', 0.3, { ...ready, playing: true })).toBe('Pause to move people.');
    const crowded = shot({ blocking: [{ instanceId: 'ann', keys: keys(120, mark) }] });
    expect(moveRefusal(crowded, 'ann', 0.3, ready)).toBe('This shot has the most marks a person can have (120). Remove one first.');
    expect(moveRefusal(crowded, 'ann', 1, ready)).toBeNull();
  });

  it('keeps a place to the millimeter and inside the space of a shot', () => {
    expect(markPosition([1.23456, 0, -2000])).toEqual([1.235, 0, -1000]);
  });

  it('says what the mark at the playhead means for the rest of the shot', () => {
    expect(markNote(shot(), 'ann', 0, 'Ann')).toBe('Ann stands here for the whole shot.');
    const walking = shot({ blocking: [{ instanceId: 'ann', keys: keys(3, mark) }] });
    expect(markNote(walking, 'ann', 0.5, 'Ann')).toBe('Ann has a mark here now and moves between 3 marks.');
    expect(markNote(walking, 'ann', 0.4, 'Ann')).toBeNull();
    expect(markNote(walking, 'bob', 0.5, 'Bob')).toBeNull();
  });
});

describe('keeping the orbit view as the camera', () => {
  it.each([
    ['Block this shot first.', undefined, {}],
    ['Save the screenplay to keep this view.', shot(), { available: false }],
    ['Pause to keep this view.', shot(), { playing: true }],
    ['Ann holds the camera in this shot. Set Point of view to None to keep a view of your own.', shot({ holderId: 'ann' }), {}],
    ['This shot has the most camera keys it can have (60). Remove one first.', shot({ camera: keys(60, camera) }), {}],
    [null, shot(), {}],
  ])('blocked: %s', (blocked, entry, now) => {
    expect(keepViewState(entry, 0.3, { ...ready, ...now }).blocked).toBe(blocked);
  });

  it('tells in its tip what happens to the rest of the shot', () => {
    expect(keepViewState(shot(), 0.3, ready)).toMatchObject({ affects: false, tip: 'The whole shot is then seen from here.' });
    expect(keepViewState(shot({ camera: keys(1, camera) }), 0, ready)).toMatchObject({ affects: false, tip: 'The whole shot is then seen from here.' });
    expect(keepViewState(shot({ camera: keys(1, camera) }), 0.3, ready)).toMatchObject({ affects: true, tip: 'Adds a camera key at the playhead. The camera then moves between its 2 keys.' });
    expect(keepViewState(shot({ camera: keys(3, camera) }), 0.5, ready).tip).toBe('Changes the camera key at the playhead. The camera then moves between its 3 keys.');
    expect(keepViewState(shot({ aimId: 'bob' }), 0, ready)).toMatchObject({ affects: true, tip: 'The whole shot is then seen from here. The camera no longer turns to keep Bob in frame.' });
  });

  it('keys position, aim and lens at the playhead and lets go of a person kept in frame', () => {
    const kept = keepView(shot({ aimId: 'bob' }), 0.25, cameraFromView({ position: [3, 1.5, 4], target: [0, 1, 0] }, 50));
    expect(kept).toMatchObject({ aimId: null, camera: [{ at: 0.25, position: [3, 1.5, 4], target: [0, 1, 0], focalLengthMm: 50 }] });
    const crowded = shot({ aimId: 'bob', camera: keys(60, camera) });
    expect(keepView(crowded, 0.3, camera)).toBe(crowded);
  });

  it('keeps the direction of a view that turns around something very near, and refuses one outside the space of a shot', () => {
    const near = cameraFromView({ position: [1, 2, 3], target: [1.06, 2, 2.92] }, 35);
    near.target.forEach((n, i) => expect(n).toBeCloseTo([1.6, 2, 2.2][i], 9));
    expect(cameraFromView({ position: [0, 1200, 0], target: [0, 0, 0] }, 35)).toBeNull();
  });
});
