/**
 * Film previz limits and vocabulary (`FILM_PREVIZ_LIMITS`, `FILM_PREVIZ_SETS`, `FILM_PREVIZ_POSES`),
 * a leaf shared by the Writers Room validation and the browser-safe adapter in filmPreviz.js.
 */

export const FILM_PREVIZ_LIMITS = Object.freeze({
  shots: 500,
  cast: 48,
  blocking: 48,
  keys: 120,
  cameraKeys: 60,
  // Across the whole document, so one draft version stays a small manifest row.
  totalKeys: 20_000,
  coordinate: 1000,
  scale: Object.freeze({ min: 0.2, max: 2.5 }),
  focalLengthMm: Object.freeze({ min: 8, max: 300 }),
  head: Object.freeze({ yaw: 170, pitch: 80, roll: 60 }),
});

// The film shot ID grammar of `[[SHOT id …]]` notes (client/src/lib/filmScript.js).
export const FILM_SHOT_ID_PATTERN = /^[\w-]{1,128}$/;
// A cast instance; several instances may stand in for one Catalog character (background extras).
export const FILM_PREVIZ_INSTANCE_ID_PATTERN = /^[A-Za-z][\w-]{0,63}$/;

// Built-in sets for blocking before any Catalog place has a greybox: a neutral floor plus two simple starters.
export const FILM_PREVIZ_SETS = Object.freeze(['floor', 'room', 'plaza']);
export const FILM_PREVIZ_DEFAULT_SET = 'floor';

// No 'ride': Film shots have no vehicle catalog of their own yet.
export const FILM_PREVIZ_POSES = Object.freeze(['stand', 'walk', 'run', 'crouch', 'sit']);
