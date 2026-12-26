/** Client API helpers for creating, customizing, importing MetaHumans, listing, and Cast-linking rigged humanoid avatars. */
import { request } from './apiCore.js';

const enc = encodeURIComponent;

export const getHumanoidAvatarPresets = (options) =>
  request('/humanoid-avatars/presets', options);

export const listHumanoidAvatars = ({ castIngredientId } = {}, options) => {
  const qs = castIngredientId ? `?castIngredientId=${enc(castIngredientId)}` : '';
  return request(`/humanoid-avatars${qs}`, options);
};

export const createHumanoidAvatar = (payload, options) =>
  request('/humanoid-avatars', { method: 'POST', body: JSON.stringify(payload), ...options });

export const importMetaHumanAvatar = (payload, options) =>
  request('/humanoid-avatars/import-metahuman', { method: 'POST', body: JSON.stringify(payload), ...options });

export const updateHumanoidAvatar = (id, payload, options) =>
  request(`/humanoid-avatars/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(payload), ...options });

export const instructHumanoidAvatar = (id, payload, options) =>
  request(`/humanoid-avatars/${enc(id)}/instruct`, { method: 'POST', body: JSON.stringify(payload), ...options });

export const attachHumanoidAvatarToCast = (id, payload = {}, options) =>
  request(`/humanoid-avatars/${enc(id)}/attach-cast`, { method: 'POST', body: JSON.stringify(payload), ...options });

export const deleteHumanoidAvatar = (id, options) =>
  request(`/humanoid-avatars/${enc(id)}`, { method: 'DELETE', ...options });

export const getMpfb2Status = (options) =>
  request('/humanoid-avatars/mpfb2/status', options);

export const installMpfb2 = (payload = {}, options) =>
  request('/humanoid-avatars/mpfb2/install', { method: 'POST', body: JSON.stringify(payload), ...options });
