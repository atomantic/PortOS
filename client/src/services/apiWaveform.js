// API client for timeline lane waveform peaks.

import { request } from './apiCore.js';

/** Peaks of one source window (server/services/mediaWaveform.js): `{ kind, ref, window }`. */
export const getMediaWaveform = ({ kind, ref, window }, options = {}) => request(
  `/video-timeline/waveform?${new URLSearchParams({ kind, ref, window: String(window) })}`,
  options,
);
