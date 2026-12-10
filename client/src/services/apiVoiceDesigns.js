/** API client for the local Creative Catalog voice design library. */
import { request } from './apiCore.js';

export const listVoiceDesigns = ({ q, cursor }, options) =>
  request(`/catalog/voice-designs?${new URLSearchParams({ q, offset: cursor ?? 0 })}`, options);
export const getVoiceDesign = (id, options) => request(`/catalog/voice-designs/${encodeURIComponent(id)}`, options);
export const saveVoiceDesign = (id, payload, options) => id
  ? request(`/catalog/voice-designs/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload), ...options })
  : request('/catalog/voice-designs', { method: 'POST', body: JSON.stringify(payload), ...options });
export const draftVoiceDesign = (payload, options) =>
  request('/catalog/voice-designs/draft', { method: 'POST', body: JSON.stringify(payload), ...options });
export const deleteVoiceDesign = (id, options) =>
  request(`/catalog/voice-designs/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
