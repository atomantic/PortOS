/**
 * Take repair pin API (#25126) for Film and Music Video shots: read the pins, set or clear one, record a check.
 *
 * Server: server/services/musicVideo/shots/takeRepairPins.js, routed by server/routes/musicVideoScenes.js
 * and server/routes/film/filmWork.js. The editors diff a pin client-side with the same shared library the
 * server's read-only `.../take-repair-pin/compare` route uses, so no wrapper calls that route.
 */

import { request } from './apiCore.js';

const enc = encodeURIComponent;
const json = (method, body, options) => ({ ...options, method, body: JSON.stringify(body) });

const musicVideo = (id) => ({
  read: (options = {}) => request(`/music-video/${enc(id)}/take-repair-pins`, options),
  write: (shotId, body, options = {}) => request(`/music-video/${enc(id)}/scenes/${enc(shotId)}/take-repair-pin`, json('PUT', body, options)),
  check: (shotId, body, options = {}) => request(`/music-video/${enc(id)}/scenes/${enc(shotId)}/take-repair-pin/checks`, json('POST', body, options)),
});

const film = (id) => ({
  read: (options = {}) => request(`/writers-room/works/${enc(id)}/film/take-repair-pins`, options),
  write: (shotId, body, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/take-repair-pin`, json('PUT', body, options)),
  check: (shotId, body, options = {}) => request(`/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/take-repair-pin/checks`, json('POST', body, options)),
});

/**
 * `domain` is `musicVideo` or `film`; `ownerId` the project or work ID. `write` takes { baseRevision, pin }
 * (pin null clears) and a stale baseRevision answers 409 TAKE_REPAIR_PIN_CONFLICT; `check` takes { baseRevision, check }.
 */
export const takeRepairPinApi = (domain, ownerId) => (domain === 'film' ? film(ownerId) : musicVideo(ownerId));
