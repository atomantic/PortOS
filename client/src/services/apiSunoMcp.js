/** Music Designer connection, per-song generation, and read-only Suno library access. */
import { request } from './apiCore.js';

export const getSunoStatus = (options) => request('/music/suno/status', options);
export const connectSuno = (data, options) => request('/music/suno/connect', { method: 'POST', ...options, body: JSON.stringify(data) });
export const completeSunoConnection = (data, options) => request('/music/suno/callback', { method: 'POST', ...options, body: JSON.stringify(data) });
export const disconnectSuno = (options) => request('/music/suno/disconnect', { method: 'POST', ...options });
export const getSunoCapabilities = (options) => request('/music/suno/capabilities', { method: 'POST', ...options });
export const listSunoLibrary = (data, options) => request('/music/suno/library', { method: 'POST', ...options, body: JSON.stringify(data) });
export const lookupSunoSong = (id, options) => request('/music/suno/song', { method: 'POST', ...options, body: JSON.stringify({ id }) });
export const generateSunoSong = (data, options) => request('/music/suno/generate', { method: 'POST', ...options, body: JSON.stringify(data) });
