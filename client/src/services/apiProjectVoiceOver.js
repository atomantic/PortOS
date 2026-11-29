// Render shared local dialogue and audition saved project mixes.
import { request } from './apiCore.js';

export const renderVoiceOverLines = (lines, { regenerateId, inspect, ...options } = {}) => request('/pipeline/tts/voice-over', {
  ...options, method: 'POST', body: JSON.stringify({ lines, regenerateId, inspect }),
});
export function previewVoiceOverMix(tool, id, startSec, options = {}) {
  const body = JSON.stringify({ startSec });
  if (tool === 'music-video') {
    return request(`/music-video/${encodeURIComponent(id)}/voice-over/preview`, { ...options, method: 'POST', responseType: 'blob', body });
  }
  return request(`/creative-director/${encodeURIComponent(id)}/voice-over/preview`, { ...options, method: 'POST', responseType: 'blob', body });
}
