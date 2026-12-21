/**
 * Film camera setups across cuts (#25113): each shot's effective camera, the fields that change at each cut and the timeline markers.
 *
 * A change of setup at a cut is a planned cut: the director declared it, so it is shown, never warned about.
 * Only a shot with no setup (when the draft has setups) or one naming a setup that no longer exists is flagged.
 */

import { cameraFieldLabel, effectiveShotCamera, FILM_CAMERA_FIELD_KEYS, FILM_CAMERA_FIELDS } from './filmCameraSetups.js';

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The field keys whose effective values differ between two effective cameras. */
export const changedCameraFields = (a, b) => FILM_CAMERA_FIELD_KEYS.filter((key) => !same(a?.fields?.[key], b?.fields?.[key]));

/** True when the draft has setups or any shot names one, so the camera row and checks apply. */
const filmCamerasInUse = (cameras, shots) => Boolean(cameras?.setups?.length)
  || Object.values(shots ?? {}).some((entry) => entry?.camera);

/**
 * One row per shot in play order: `{ sceneId, startSec, endSec, camera, changed, cut, status }`.
 * `cut` is 'open' (first shot), 'change' (a different setup or field values than the shot before) or 'same';
 * `status` is 'ok', 'missing' (names a setup that no longer exists) or 'unassigned'. Empty when cameras are unused.
 */
export function filmCameraRows(scenes, cameras, shots) {
  if (!filmCamerasInUse(cameras, shots)) return [];
  let previous = null;
  return (scenes ?? []).map((scene) => {
    const camera = effectiveShotCamera(cameras, shots?.[scene.sceneId]?.camera);
    const changed = previous ? changedCameraFields(previous.camera, camera) : [];
    const cut = !previous ? 'open' : (camera.setupId !== previous.camera.setupId || changed.length ? 'change' : 'same');
    const status = camera.missing ? 'missing' : camera.setupId ? 'ok' : 'unassigned';
    previous = { sceneId: scene.sceneId, startSec: scene.startSec, endSec: scene.endSec, camera, changed, cut, status };
    return previous;
  });
}

const fieldNames = (keys) => keys.map((key) => FILM_CAMERA_FIELDS.find((field) => field.key === key).label.toLowerCase()).join(', ');

/**
 * Timeline markers (`{ id, sceneId, startSec, endSec, text, label, tone }`) for the shots that open on a setup,
 * cut to a different one, or have none. `text` is the short marker text and `label` the full accessible sentence.
 */
export function filmCameraMarkers(rows) {
  const markers = [];
  rows.forEach((row, index) => {
    const { sceneId, startSec, endSec, camera } = row;
    const base = { id: `camera-${sceneId}`, sceneId, startSec, endSec };
    if (row.status === 'missing') {
      markers.push({ ...base, tone: 'warning', text: 'Missing setup', label: `Shot ${sceneId} names a camera setup that no longer exists` });
      return;
    }
    if (row.status === 'unassigned') {
      markers.push({ ...base, tone: 'warning', text: 'No setup', label: `Shot ${sceneId} has no camera setup` });
      return;
    }
    if (row.cut === 'same') return;
    const name = camera.setup.name;
    const why = camera.reason ? `: ${camera.reason}` : '';
    if (row.cut === 'open') {
      markers.push({ ...base, tone: 'cut', text: name, label: `Shot ${sceneId} opens on ${name}${why}` });
      return;
    }
    const newSetup = camera.setupId !== rows[index - 1].camera.setupId;
    markers.push({
      ...base, tone: 'cut',
      text: newSetup ? name : `${name} (changed)`,
      label: newSetup ? `Cut to ${name} at shot ${sceneId}${why}` : `${name} changes ${fieldNames(row.changed)} at shot ${sceneId}${why}`,
    });
  });
  return markers;
}

/** The shots (in play order) whose camera follows `setupId`, explicitly or through the default. */
export function shotsUsingCameraSetup(scenes, cameras, shots, setupId) {
  return (scenes ?? []).filter((scene) => effectiveShotCamera(cameras, shots?.[scene.sceneId]?.camera).setupId === setupId)
    .map((scene) => scene.sceneId);
}

/** Each field definition with its `value` in plain words and its `source`, for the panel's comparison. */
export function cameraFieldRows(camera) {
  return FILM_CAMERA_FIELDS.map((field) => ({
    ...field, value: cameraFieldLabel(field.key, camera?.fields?.[field.key]), source: camera?.sources?.[field.key] ?? null,
  }));
}
