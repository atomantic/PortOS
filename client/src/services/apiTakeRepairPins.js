/**
 * Take repair pin API (#25126) for Film and Music Video shots: read, set or clear, record a check, compare.
 *
 * Server: server/services/musicVideo/shots/takeRepairPins.js, routed by server/routes/musicVideoScenes.js
 * and server/routes/film/filmWork.js.
 */

import { request } from './apiCore.js';

const enc = encodeURIComponent;
const URLS = {
  musicVideo: {
    pins: (id) => `/music-video/${enc(id)}/take-repair-pins`,
    pin: (id, shotId) => `/music-video/${enc(id)}/scenes/${enc(shotId)}/take-repair-pin`,
  },
  film: {
    pins: (id) => `/writers-room/works/${enc(id)}/film/take-repair-pins`,
    pin: (id, shotId) => `/writers-room/works/${enc(id)}/film/shots/${enc(shotId)}/take-repair-pin`,
  },
};

/** `domain` is `musicVideo` or `film`; `ownerId` the project or work ID. */
export function takeRepairPinApi(domain, ownerId) {
  const urls = URLS[domain];
  const send = (url, method, body, options) => request(url, { ...options, method, body: JSON.stringify(body) });
  return {
    read: (options = {}) => request(urls.pins(ownerId), options),
    // `body` is { baseRevision, pin } (pin null clears); a stale baseRevision answers 409 TAKE_REPAIR_PIN_CONFLICT.
    write: (shotId, body, options = {}) => send(urls.pin(ownerId, shotId), 'PUT', body, options),
    check: (shotId, body, options = {}) => send(`${urls.pin(ownerId, shotId)}/checks`, 'POST', body, options),
    compare: (shotId, body, options = {}) => send(`${urls.pin(ownerId, shotId)}/compare`, 'POST', body, options),
  };
}
