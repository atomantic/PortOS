// Manage the local Voice Call avatar and receive timestamped frames for assistant audio and continuous presence.
import { request, rawFetch, readNdjsonStream } from './apiCore';

export const fetchVoiceAvatar = options => request('/voice/avatar/status', { signal: options?.signal, silent: true, hostControlOptional: true });
export const changeVoiceAvatar = (action) => request('/voice/avatar/runtime', {
  method: 'POST', body: JSON.stringify({ action }), silent: true,
});

const MAX_PENDING_AVATAR_FRAME_LENGTH = 256_000;

export async function streamVoiceAvatar(wav, { signal, onFrame }) {
  const response = await rawFetch('/voice/avatar/frames', {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav, signal,
  });
  await readNdjsonStream(response, onFrame, { maxPendingLength: MAX_PENDING_AVATAR_FRAME_LENGTH });
}

export async function streamVoiceAvatarIdle({ stage = 'idle', signal, onFrame }) {
  const response = await rawFetch('/voice/avatar/idle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stage }),
    signal,
  });
  await readNdjsonStream(response, onFrame, { maxPendingLength: MAX_PENDING_AVATAR_FRAME_LENGTH });
}

// The shared Avatars collection plus this install's transceiver channel assignments.
export const fetchAvatarLibrary = options => request('/voice/avatar/library', { signal: options?.signal, silent: true });
export const addAvatarToLibrary = (filename, options = {}) => request('/voice/avatar/library', {
  method: 'POST', body: JSON.stringify({ filename }), ...options,
});
export const removeAvatarFromLibrary = (filename, options = {}) => request(`/voice/avatar/library/${encodeURIComponent(filename)}`, {
  method: 'DELETE', ...options,
});
export const saveAvatarChannels = (patch, options = {}) => request('/voice/avatar/channels', {
  method: 'PUT', body: JSON.stringify(patch), ...options,
});
// One channel's label, avatar or agent overrides; the server merges it into the stored channels.
export const patchAvatarChannel = (index, patch, options = {}) => request(`/voice/avatar/channels/${encodeURIComponent(index)}`, {
  method: 'PATCH', body: JSON.stringify(patch), ...options,
});

// Explicit installation and removal of the local, optional mouth-motion runtime.
export const fetchCallableRuntime = options => request('/voice/avatar/callable/status', { signal: options?.signal, silent: true, hostControlOptional: true });
export const installCallableRuntime = (options = {}) => request('/voice/avatar/callable/install', { method: 'POST', silent: true, ...options });
export const removeCallableRuntime = (options = {}) => request('/voice/avatar/callable', { method: 'DELETE', silent: true, ...options });
