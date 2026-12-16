/** Client requests for the DAW-to-Suno loop: audio ingredients, linked Suno songs and private Suno sends. */
import { request } from './apiCore.js';

const sessionPath = (id) => `/daw/sessions/${encodeURIComponent(id)}`;

export const prepareDawIngredient = (id, body, options) => request(`${sessionPath(id)}/ingredients/prepare`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
export const listDawSunoSources = (id, options) => request(`${sessionPath(id)}/suno/sources`, options);
export const submitDawSuno = (id, body, options) => request(`${sessionPath(id)}/suno/submit`, {
  ...options, method: 'POST', body: JSON.stringify(body),
});
