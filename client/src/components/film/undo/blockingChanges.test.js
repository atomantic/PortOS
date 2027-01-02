import { describe, expect, it } from 'vitest';
import { blockingChanges, canRestoreBlocking, restoreBlocking } from './blockingChanges.js';
import { retimeFilmPreviz } from '../../../../../server/lib/film/filmPreviz.js';
import { blockingRetimes } from '../../../../../server/lib/film/retime/rolledCutPatch.js';
import { filmScript } from '../../../lib/filmScript.js';

describe('Undo of a 3D blocking change after a cut moved (#28671)', () => {
  const scenesOf = (pier, cabin) => filmScript(`[[SHOT pier ${pier}s]]\nOne.\n\n[[SHOT cabin ${cabin}s]]\nTwo.`).scenes;
  const key = (at, x) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'stand' });
  const film = (...keys) => ({ cast: [{ id: 'ana', name: 'Ana' }], shots: { pier: { set: { kind: 'builtin', id: 'floor' }, blocking: [{ instanceId: 'ana', keys }] } } });
  // A mark that was added at `at` of a shot of 4 s, which then got `pier` seconds.
  const addedAt = (at, pier) => {
    const [then, now] = [scenesOf(4, 6), scenesOf(pier, 10 - pier)];
    const before = film(key(0, 0), key(0.25, 1));
    const after = film(...[key(0, 0), key(0.25, 1), key(at, 5)].sort((a, b) => a.at - b.at));
    const retimed = (previz) => retimeFilmPreviz(previz, blockingRetimes(then, now));
    return { change: { ...blockingChanges(before, after), scenes: then }, now, left: retimed(after), wanted: retimed(before) };
  };

  it('takes out a mark that is still in the shot', () => {
    const { change, now, left, wanted } = addedAt(0.5, 3);
    expect(canRestoreBlocking(left, change, 'undo', now)).toBe(true);
    expect(restoreBlocking(left, change, 'undo', now).shots).toEqual(wanted.shots);
  });

  it('steps over a mark that the cut took out of the shot', () => {
    const { change, now, left } = addedAt(0.9, 1);
    expect(restoreBlocking(left, change, 'undo', now)).toBe(left);
    expect(canRestoreBlocking(left, change, 'undo', now)).toBe(false);
  });
});
