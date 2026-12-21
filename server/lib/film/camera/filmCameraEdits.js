/**
 * Pure edits to a Film draft's camera setups and shot assignments (#25113), on finishing state `{ cameras, shots }`.
 *
 * Shared by the client editor so every change is one finishing save. Assignments are keyed by shot ID, so
 * reordering or renumbering shots never moves them. Removing a setup clears the assignments that named it
 * (the panel lists those shots first), so no shot is left pointing at nothing.
 */

import { cleanCameraFields, cleanCameraSetups, cleanShotCamera, FILM_CAMERA_ID_PATTERN, FILM_CAMERA_SETUP_LIMIT } from './filmCameraSetups.js';

function withShotCamera(shots, shotId, camera) {
  const { camera: _previous, ...rest } = shots?.[shotId] ?? {};
  const cleaned = cleanShotCamera(camera);
  const entry = cleaned ? { ...rest, camera: cleaned } : rest;
  const next = { ...shots };
  if (Object.keys(entry).length) next[shotId] = entry;
  else delete next[shotId];
  return next;
}

const setupsOf = (state) => state.cameras?.setups ?? [];
const withCameras = (state, cameras) => ({ ...state, cameras: cleanCameraSetups(cameras) });

/** A setup id not used by `setups`, derived from its name. */
export function newCameraSetupId(name, setups = []) {
  const stem = `cam-${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'setup'}`;
  let id = stem;
  for (let n = 2; setups.some((setup) => setup.id === id); n += 1) id = `${stem}-${n}`;
  return id;
}

/** Adds or replaces a setup (matched by id); a new one beyond the limit is refused (state unchanged). */
export function saveCameraSetup(state, setup) {
  const setups = setupsOf(state);
  const exists = setups.some((item) => item.id === setup.id);
  if (!FILM_CAMERA_ID_PATTERN.test(setup.id ?? '') || (!exists && setups.length >= FILM_CAMERA_SETUP_LIMIT)) return state;
  const next = exists ? setups.map((item) => (item.id === setup.id ? setup : item)) : [...setups, setup];
  return withCameras(state, { ...state.cameras, setups: next });
}

/** Adds the starter setups whose ids are not taken, leaving existing setups as they are. */
export function addCameraStarters(state, starters) {
  const setups = setupsOf(state);
  const fresh = starters.filter((starter) => !setups.some((setup) => setup.id === starter.id));
  return withCameras(state, { ...state.cameras, setups: [...setups, ...fresh] });
}

/** Removes a setup, its default role and every explicit assignment to it; overrides and reasons on those shots go too. */
export function removeCameraSetup(state, setupId) {
  const shots = Object.entries(state.shots ?? {}).reduce((acc, [id, entry]) => (
    entry?.camera?.setupId === setupId ? withShotCamera(acc, id, null) : acc), state.shots ?? {});
  const cameras = state.cameras ?? {};
  return withCameras({ ...state, shots }, {
    ...cameras, setups: setupsOf(state).filter((setup) => setup.id !== setupId), defaultId: cameras.defaultId === setupId ? null : cameras.defaultId,
  });
}

/** Makes `setupId` the film's default (null for none). */
export const setDefaultCameraSetup = (state, setupId) => withCameras(state, { ...state.cameras, setups: setupsOf(state), defaultId: setupId });

/**
 * Assigns `setupId` to every shot in `shotIds` with an optional reason, keeping their field overrides;
 * `setupId` null resets those shots to inherited (assignment, reason and overrides cleared).
 */
export function assignCameraSetup(state, shotIds, setupId, reason) {
  const shots = shotIds.reduce((acc, id) => {
    if (setupId === null) return withShotCamera(acc, id, null);
    const current = acc[id]?.camera ?? {};
    return withShotCamera(acc, id, { ...current, setupId, reason: reason === undefined ? current.reason : reason });
  }, state.shots ?? {});
  return { ...state, shots };
}

/** Sets (or, with undefined, resets to inherited) one field override on a shot. */
export function setShotCameraField(state, shotId, key, value) {
  const current = state.shots?.[shotId]?.camera ?? {};
  const { [key]: _old, ...others } = current.overrides ?? {};
  const overrides = value === undefined ? others : { ...others, ...cleanCameraFields({ [key]: value }) };
  return { ...state, shots: withShotCamera(state.shots ?? {}, shotId, { ...current, overrides }) };
}

/** Sets a shot's short reason for its camera. */
export function setShotCameraReason(state, shotId, reason) {
  const current = state.shots?.[shotId]?.camera ?? {};
  return { ...state, shots: withShotCamera(state.shots ?? {}, shotId, { ...current, reason }) };
}
