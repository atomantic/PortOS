/** Vivix live avatar studio requests: player setup, sessions, voices, performance audio and recording saves. */

import { request } from './apiCore.js';

export const prepareVivixLivePlayer = (options = {}) => request('/video-gen/vivix-live/player', { method: 'POST', ...options });
export const VIVIX_LIVE_PLAYER_URL = '/api/video-gen/vivix-live/player.js';
export const listVivixLiveVoices = (options = {}) => request('/video-gen/vivix-live/voices', options);
export const startVivixLiveSession = (body, options = {}) => request('/video-gen/vivix-live/sessions', { method: 'POST', body: JSON.stringify(body), ...options });
export const closeVivixLiveSession = (sessionId, options = {}) => request(`/video-gen/vivix-live/sessions/${encodeURIComponent(sessionId)}/close`, { method: 'POST', body: '{}', ...options });

/** Upload WAV/MP3/M4A audio and get back the URL a scripted line plays from. */
export function uploadVivixLiveAudio(file, options = {}) {
  const form = new FormData();
  form.append('file', file);
  return request('/video-gen/vivix-live/audio', { method: 'POST', body: form, ...options });
}

/** Save a recorded take into video history; `fields` are the session's persona, script and picks. */
export function saveVivixLiveRecording(blob, fields, options = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) if (value) form.append(key, value);
  form.append('file', blob, blob.type.includes('mp4') ? 'live-avatar.mp4' : 'live-avatar.webm');
  return request('/video-gen/vivix-live/recordings', { method: 'POST', body: form, ...options });
}
