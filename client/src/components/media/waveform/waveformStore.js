/**
 * The peaks lane waveforms share: one request per asset window, cancelled when nothing still wants it.
 *
 * Loaded windows stay while any waveform is mounted, so zoom, scroll, selection
 * and edits reuse them. Leaving the timeline drops them all, so a file replaced
 * under the same name is asked for again on the next visit.
 */

import { getMediaWaveform } from '../../../services/apiWaveform.js';
import { createConcurrencyGate } from '../../../../../server/lib/concurrencyGate.js';

// Past this, loaded windows no waveform is showing are dropped, oldest first.
const MAX_ENTRIES = 256;
// Waveforms must not take every connection the browser has for saves and media.
const requests = createConcurrencyGate(2);
const entries = new Map(); // key -> { result, listeners, controller }
let mounted = 0;

export const waveformKey = (kind, ref, window) => `${kind}\n${ref}\n${window}`;

/** The reply for a window, or undefined while it is loading. */
export const readPeaks = (key) => entries.get(key)?.result;

function load(key, { kind, ref, window }) {
  const controller = new AbortController();
  const entry = { result: undefined, listeners: new Set(), controller };
  const settle = (result) => {
    // A dropped entry's late reply must not land under the key's newer request.
    if (entries.get(key) !== entry) return;
    entry.result = result;
    for (const listener of entry.listeners) listener();
  };
  requests.run(() => (controller.signal.aborted
    ? null
    : getMediaWaveform({ kind, ref, window }, { signal: controller.signal, silent: true })))
    .then(
      (reply) => settle(reply?.status ? reply : { status: 'failed' }),
      () => settle({ status: 'failed' }),
    );
  return entry;
}

/** Want a window's peaks; `listener` runs when they arrive. Returns the release. */
export function subscribePeaks(request, listener) {
  const key = waveformKey(request.kind, request.ref, request.window);
  let entry = entries.get(key);
  if (!entry) {
    entry = load(key, request);
    entries.set(key, entry);
    let excess = entries.size - MAX_ENTRIES;
    for (const [other, held] of entries) {
      if (excess <= 0) break;
      if (other !== key && !held.listeners.size && held.result) { entries.delete(other); excess -= 1; }
    }
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    // Deferred: a block that scrolls another window into view releases and re-takes the ones it keeps.
    queueMicrotask(() => {
      if (entry.listeners.size || entries.get(key) !== entry) return;
      // Unwanted while loading: stop it. A failure or a missing file is retried next time.
      if (entry.result?.status === 'ready' || entry.result?.status === 'no-audio') return;
      entry.controller.abort();
      entries.delete(key);
    });
  };
}

/** Count a mounted waveform; returns the unmount. */
export function holdWaveformCache() {
  mounted += 1;
  return () => {
    mounted -= 1;
    // Deferred so a remount in the same commit keeps what is loaded.
    queueMicrotask(() => {
      if (mounted) return;
      for (const entry of entries.values()) entry.controller.abort();
      entries.clear();
    });
  };
}
