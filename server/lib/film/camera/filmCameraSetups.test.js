import { describe, expect, it } from 'vitest';
import {
  cameraPromptAdditions, cleanCameraSetups, cleanShotCamera, effectiveShotCamera, filmShotCamera, FILM_CAMERA_FIELDS, FILM_CAMERA_STARTERS,
} from './filmCameraSetups.js';
import { filmCamerasSchema, shotCameraSchema } from './filmCameraValidation.js';

const [pov, observer] = FILM_CAMERA_STARTERS;
const cameras = { setups: [pov, observer], defaultId: pov.id };

describe('film camera setups', () => {
  it('names every option in plain words and validates the starter examples', () => {
    for (const field of FILM_CAMERA_FIELDS.filter((item) => item.options)) {
      for (const option of field.options) expect(option.text).not.toBe(option.value);
    }
    expect(filmCamerasSchema.parse({ setups: FILM_CAMERA_STARTERS, defaultId: pov.id }).setups).toHaveLength(3);
    expect(() => filmCamerasSchema.parse({ setups: [pov, pov] })).toThrow(/unique/);
    expect(() => shotCameraSchema.parse({ setupId: 'Observer' })).toThrow();
    expect(() => shotCameraSchema.parse({ overrides: { height: 'rooftop' } })).toThrow();
  });

  it('drops invalid setups and a default that names none, and keeps an unknown shot setup id so it can be flagged', () => {
    expect(cleanCameraSetups({ setups: [] })).toBeNull();
    const { height: _height, ...withoutHeight } = observer;
    expect(cleanCameraSetups({ setups: [{ id: 'bad id', name: 'X' }, { ...observer, height: 'rooftop' }], defaultId: 'cam-gone' }))
      .toEqual({ setups: [withoutHeight] });
    expect(cleanShotCamera({ setupId: 'cam-gone', reason: '  ', overrides: { angle: 'sideways' } })).toEqual({ setupId: 'cam-gone' });
    expect(cleanShotCamera({})).toBeNull();
  });

  it('resolves a shot from its overrides, then its chosen setup, then the default, and substitutes nothing for a missing setup', () => {
    const inherited = effectiveShotCamera(cameras, undefined);
    expect(inherited).toMatchObject({ setupId: pov.id, explicit: false, missing: false });
    expect(inherited.sources.height).toBe('default');
    const chosen = effectiveShotCamera(cameras, { setupId: observer.id, reason: 'show where the rider lands', overrides: { angle: 'high' } });
    expect(chosen.fields).toMatchObject({ height: 'eye', angle: 'high' });
    expect(chosen.sources).toMatchObject({ height: 'setup', angle: 'shot' });
    const missing = effectiveShotCamera(cameras, { setupId: 'cam-deleted' });
    expect(missing).toMatchObject({ setupId: 'cam-deleted', setup: null, missing: true, fields: {} });
    expect(cameraPromptAdditions(missing)).toEqual([]);
    expect(filmShotCamera({ shots: {} }, 'a')).toBeNull();
  });

  it('writes the opening composition and the move as separate additions, keeping a tilt from a fixed height apart from a rising camera', () => {
    const tilt = cameraPromptAdditions(effectiveShotCamera({ setups: [{ ...observer, motion: { move: 'tilt-up' } }], defaultId: observer.id }));
    expect(tilt.map((addition) => addition.id)).toEqual(['camera-setup', 'camera-move']);
    expect(tilt[0].text).toBe('Camera: seen from a bystander watching from the side; a wide shot; far from the subject; the camera at standing eye height; pointed level at the subject; a normal lens with natural perspective; locked on a tripod.');
    expect(tilt[1].text).toContain('pivots upward from a fixed position');
    const rise = cameraPromptAdditions(effectiveShotCamera({ setups: [{ ...observer, motion: { move: 'pedestal-up', endFraming: 'wide' } }], defaultId: observer.id }));
    expect(rise[1].text).toContain('rises straight up without changing its angle');
    expect(rise[1].text).toContain('Ends on a wide shot');
    expect(cameraPromptAdditions(effectiveShotCamera({ setups: [] }, null))).toEqual([]);
  });
});
