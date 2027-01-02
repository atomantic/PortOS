// Subscribe to Voice Studio runtime readiness (AuK and Zonos) via socket invalidation.
import { getVoiceStudioStatus } from '../services/apiVoice.js';
import { useSocketResource } from './useSocketResource.js';

const EVENTS = ['voice-studio:changed'];

export function useVoiceStudioStatus({ enabled = true, onFetch } = {}) {
  return useSocketResource(async ({ reconcile, events, signal }) => {
    if (onFetch) await onFetch({ reconcile, events, signal });
    return getVoiceStudioStatus({ signal, silent: true });
  }, { events: EVENTS, enabled });
}

export default useVoiceStudioStatus;
