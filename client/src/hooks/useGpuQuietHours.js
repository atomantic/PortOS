/** Read and reconcile the local GPU reservation on socket changes and reconnects. */

import { getGpuQuietHours } from '../services/apiSystem.js';
import { useSocketResource } from './useSocketResource.js';

const EVENTS = ['media:gpu-reservation:changed'];

export function useGpuQuietHours() {
  return useSocketResource(({ signal }) => getGpuQuietHours({ silent: true, signal }), { events: EVENTS });
}
