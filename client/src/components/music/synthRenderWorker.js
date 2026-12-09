/**
 * Web Worker that renders a validated PortOS Synth score offline, so saving a
 * take or drawing lane waveforms never blocks the page. No audio hardware is
 * involved: the same engine that plays live fills plain arrays here.
 *
 * Request  { id, kind: 'wav', score, seconds, sampleRate, intensity, levels, fadeOut }
 *          { id, kind: 'peaks', score, sampleRate, buckets }
 * Reply    { id, progress }                       seconds rendered so far
 *          { id, wav }                            a transferred ArrayBuffer
 *          { id, peaks }                          one Float32Array of min/max pairs per track
 *          { id, error }
 */

import { encodeSongSynthWav, renderSongSynth } from '../../../../server/lib/songSynth/songSynthEngine.js';

self.onmessage = (event) => {
  const { id, kind, score, seconds, sampleRate, intensity, levels, buckets, fadeOut } = event.data || {};
  try {
    if (kind === 'peaks') {
      const { peaks } = renderSongSynth(score, { sampleRate, peakBuckets: buckets });
      self.postMessage({ id, peaks }, peaks.map((lane) => lane.buffer));
      return;
    }
    const rendered = renderSongSynth(score, {
      sampleRate, seconds, intensity, levels, fadeOut, onProgress: (progress) => self.postMessage({ id, progress }),
    });
    const wav = encodeSongSynthWav(rendered.left, rendered.right, rendered.sampleRate);
    self.postMessage({ id, wav }, [wav]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err || 'The render failed') });
  }
};
