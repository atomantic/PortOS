/**
 * Fixed source windows that lane waveforms are decoded in, shared by the peaks route and the browser.
 */

import { MAX_AUDIO_TRACK_SEC } from './videoTimelineConstraints.js';

// One decode covers at most this much of a file. A longer source is read window by window.
export const WAVEFORM_WINDOW_SEC = 60;
export const WAVEFORM_MAX_WINDOW = Math.ceil(MAX_AUDIO_TRACK_SEC / WAVEFORM_WINDOW_SEC) - 1;
// Peaks are integers in [-WAVEFORM_PEAK_SCALE, WAVEFORM_PEAK_SCALE].
export const WAVEFORM_PEAK_SCALE = 100;
// `audio` and `music` name a library file; `video` names a video-history clip.
export const WAVEFORM_ASSET_KINDS = ['audio', 'music', 'video'];
