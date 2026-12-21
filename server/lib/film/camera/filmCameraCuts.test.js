import { describe, expect, it } from 'vitest';
import { filmScript, reorderFilmShot } from '../filmScript.js';
import { FILM_CAMERA_STARTERS } from './filmCameraSetups.js';
import { filmCameraMarkers, filmCameraRows, shotsUsingCameraSetup } from './filmCameraCuts.js';
import { addCameraStarters, assignCameraSetup, removeCameraSetup, setDefaultCameraSetup, setShotCameraField } from './filmCameraEdits.js';

const body = '[[SHOT a 4s]]\nThe rider leaps.\n\n[[SHOT b 3s]]\nShe lands.\n\n[[SHOT c 5s]]\nShe rides on.';
const scenes = filmScript(body).scenes;
// Default A (low POV), observer B on the middle shot, back to A.
const abA = () => {
  const start = setDefaultCameraSetup(addCameraStarters({ shots: {} }, FILM_CAMERA_STARTERS), 'cam-low-pov');
  return assignCameraSetup(start, ['b'], 'cam-observer', 'show where the rider lands');
};

describe('film camera setups across cuts', () => {
  it('shows both planned cuts of A, B, back to A with the reason and no warning', () => {
    const state = abA();
    const rows = filmCameraRows(scenes, state.cameras, state.shots);
    expect(rows.map((row) => [row.sceneId, row.camera.setup.name, row.cut, row.status])).toEqual([
      ['a', 'Low handheld POV', 'open', 'ok'], ['b', 'Observer', 'change', 'ok'], ['c', 'Low handheld POV', 'change', 'ok'],
    ]);
    expect(rows[1].changed).toEqual(expect.arrayContaining(['viewpoint', 'height', 'angle', 'shotSize']));
    expect(rows[2].camera.explicit).toBe(false);
    const markers = filmCameraMarkers(rows);
    expect(markers.map((marker) => [marker.sceneId, marker.tone, marker.label])).toEqual([
      ['a', 'cut', 'Shot a opens on Low handheld POV'],
      ['b', 'cut', 'Cut to Observer at shot b: show where the rider lands'],
      ['c', 'cut', 'Cut to Low handheld POV at shot c'],
    ]);
    expect(markers.some((marker) => marker.tone === 'warning')).toBe(false);
  });

  it('marks a field change inside one setup, a shot with no setup and one naming a deleted setup', () => {
    const tweaked = setShotCameraField(assignCameraSetup(abA(), ['b'], null), 'b', 'height', 'ground');
    expect(filmCameraMarkers(filmCameraRows(scenes, tweaked.cameras, tweaked.shots))[1].label).toBe('Low handheld POV changes height at shot b');

    const noDefault = setDefaultCameraSetup(abA(), null);
    expect(filmCameraMarkers(filmCameraRows(scenes, noDefault.cameras, noDefault.shots)).map((marker) => [marker.sceneId, marker.tone, marker.text]))
      .toEqual([['a', 'warning', 'No setup'], ['b', 'cut', 'Observer'], ['c', 'warning', 'No setup']]);
    const dangling = { ...abA().shots, c: { camera: { setupId: 'cam-deleted' } } };
    const missing = filmCameraRows(scenes, abA().cameras, dangling)[2];
    expect(missing).toMatchObject({ status: 'missing', camera: { setup: null, fields: {} } });
    expect(filmCameraMarkers([missing])[0].label).toBe('Shot c names a camera setup that no longer exists');
  });

  it('applies and clears a range, removes a setup without leaving shots pointing at it, and follows shot IDs through a reorder', () => {
    const ranged = assignCameraSetup(abA(), ['b', 'c'], 'cam-detail');
    expect(ranged.shots.b.camera).toEqual({ setupId: 'cam-detail', reason: 'show where the rider lands' });
    expect(shotsUsingCameraSetup(scenes, ranged.cameras, ranged.shots, 'cam-detail')).toEqual(['b', 'c']);
    expect(assignCameraSetup(ranged, ['b', 'c'], null).shots).toEqual({});

    const kept = { ...abA(), shots: { ...abA().shots, b: { ...abA().shots.b, clipVolume: 0.5 } } };
    const removed = removeCameraSetup(kept, 'cam-observer');
    expect(removed.shots).toEqual({ b: { clipVolume: 0.5 } });
    expect(removed.cameras.setups.map((setup) => setup.id)).toEqual(['cam-low-pov', 'cam-detail']);
    expect(removeCameraSetup(removed, 'cam-low-pov').cameras.defaultId).toBeUndefined();

    const reordered = filmScript(reorderFilmShot(body, 1, 2)).scenes;
    expect(filmCameraRows(reordered, abA().cameras, abA().shots).map((row) => [row.sceneId, row.camera.setupId]))
      .toEqual([['a', 'cam-low-pov'], ['c', 'cam-low-pov'], ['b', 'cam-observer']]);
  });

  it('adds nothing for a film without camera setups', () => {
    expect(filmCameraRows(scenes, null, {})).toEqual([]);
  });
});
