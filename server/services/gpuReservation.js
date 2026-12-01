/** Live machine-local GPU reservation state and its single transition timer. */

import { EventEmitter } from 'node:events';
import { systemTimeZone } from '../lib/systemTimeZone.js';
import { getGpuReservationState, isGpuReserved, nextGpuReservationChange } from '../lib/gpuReservation.js';

// PM2 keeps server timestamps in UTC and captures the host zone separately.
function resolveQuietHoursTimeZone() {
  try {
    const timeZone = systemTimeZone() || process.env.PORTOS_HOST_TIMEZONE;
    return Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}
export const gpuQuietHoursTimeZone = resolveQuietHoursTimeZone();
export const gpuReservationEvents = new EventEmitter();
let configuration;
let transitionTimer;

function publish() {
  clearTimeout(transitionTimer);
  const now = Date.now();
  const state = getGpuReservationState(configuration, now, gpuQuietHoursTimeZone);
  const next = nextGpuReservationChange(configuration, now, state, gpuQuietHoursTimeZone);
  if (next !== null) {
    transitionTimer = setTimeout(publish, Math.min(next - now, 2_147_483_647));
    transitionTimer.unref();
  }
  gpuReservationEvents.emit('changed');
}

export function syncGpuQuietHours(config) {
  if (JSON.stringify(config) === JSON.stringify(configuration)) return;
  configuration = config;
  publish();
}

export const gpuReservationState = () => getGpuReservationState(configuration, Date.now(), gpuQuietHoursTimeZone);
export const gpuReservationActive = () => isGpuReserved(configuration, Date.now(), gpuQuietHoursTimeZone);
