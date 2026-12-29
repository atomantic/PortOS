/**
 * `useVideoFileSrc(jobId, { enabled })` resolves the file URL and any stored playback timing from the same history entry.
 */

import { useCallback, useEffect, useState } from 'react';
import { getVideoHistoryItem } from '../services/apiImageVideo.js';

/**
 * Resolve a video-history id to the URL of the file it actually points at. A history entry's id and filename are NOT the same value: `videoGen/local.js` names a clip `<jobId>.mp4` (so `/data/videos/<id>.mp4` works for per-scene renders),
 * but the video-TIMELINE renderer (a Creative Director project's stitched final cut) mints `timeline-<project>-<ts>.mp4` alongside a `randomUUID()` id (`videoTimeline/local.js`), so a CD `finalVideoId` is a history id and the
 * reconstructed path 404s. The thumbnail is keyed the other way (`<jobId>.jpg`), so the poster renders while the mp4 behind it does not exist.
 *
 * So resolve through the stored `filename`, as the server (`stitchRunner.js`) and media UI (`components/media/normalize.js`) do, via a single-entry read (`GET /api/video-gen/history/:id`, #4165).
 *
 * Pass the resolved `src` to `<ScenePreview src=…>`, which falls back to its `<jobId>.mp4` reconstruction when this returns null. Gate on `resolving` before AUTOPLAYING, or the player races the lookup and
 * autoplays a nonexistent path; an idle `preload="none"` player can ignore it. `geometry: true` asks the read to measure missing source geometry; `fps` is null until a finite cadence is known.
 * `enabled` keeps this lazy: the list grid must not fetch history for N cards, so a card resolves only once the user presses play.
 */
const MAX_BUSY_RETRIES = 3;
const DEFAULT_BUSY_RETRY_DELAY_MS = 250;
const MAX_BUSY_RETRY_DELAY_MS = 2_000;

const isGeometryBusyError = (err) => err?.status === 429 || err?.code === 'VIDEO_GEOMETRY_BUSY';

const resolveEntryState = (jobId, attempt, geometry, entry) => {
  const filename = typeof entry?.filename === 'string' ? entry.filename.trim() : '';
  return {
    jobId, attempt, geometry, src: filename ? `/data/videos/${filename}` : null, fps: entry?.fps,
    modelId: entry?.modelId, ltxVideoDecoder: entry?.ltxVideoDecoder,
    songStartSec: entry?.songStartSec, songDurationSec: entry?.songDurationSec,
  };
};

export function useVideoFileSrc(jobId, { enabled = true, geometry = false } = {}) {
  // Keyed by the id + attempt it was resolved FOR, so `resolving` is derived synchronously: an effect-set flag would still be false for the first render after `enabled` flips true, long enough for an
  // autoplay-gating caller to mount a player against the unresolved fallback path and flash "media missing".
  const [attempt, setAttempt] = useState(0);
  const [resolved, setResolved] = useState({ jobId: null, attempt: -1, src: null });
  const active = Boolean(enabled && jobId);
  const settled = resolved.jobId === jobId && resolved.attempt === attempt && resolved.geometry === geometry;
  const resolving = active && !settled;

  useEffect(() => {
    if (!active || settled) return undefined;
    let cancelled = false;
    let retryTimer = null;

    const settle = (entry) => {
      if (!cancelled) setResolved(resolveEntryState(jobId, attempt, geometry, entry));
    };
    const settleFailure = () => {
      if (!cancelled) setResolved({ jobId, attempt, geometry, src: null });
    };

    const load = (busyRetries) => {
      // Silent: a 404 or transient failure is covered by ScenePreview's reconstruction fallback and its own missing-media UI, so a toast would be noise. Both paths settle on THIS jobId+attempt so `resolving` can't latch on.
      getVideoHistoryItem(jobId, { silent: true, ...(geometry ? { geometry: true } : {}) })
        .then(settle)
        .catch((err) => {
          if (cancelled) return;
          if (geometry && isGeometryBusyError(err)) {
            const rawDelay = Number(err?.context?.retryAfterMs);
            const hasLongWindowDelay = Number.isFinite(rawDelay) && rawDelay > MAX_BUSY_RETRY_DELAY_MS;
            if (busyRetries < MAX_BUSY_RETRIES && !hasLongWindowDelay) {
              // Local-only bounded backoff for concurrent cold-probe admission (max 3 retries, never polling).
              const delayMs = Number.isFinite(rawDelay) && rawDelay > 0
                ? Math.min(MAX_BUSY_RETRY_DELAY_MS, rawDelay)
                : DEFAULT_BUSY_RETRY_DELAY_MS;
              retryTimer = setTimeout(() => {
                retryTimer = null;
                if (!cancelled) load(busyRetries + 1);
              }, delayMs);
              return;
            }
            // Bounded retries exhausted or admission window saturated: fall back to the plain record
            // (0 ffprobe spawns) so playback uses the real filename with unknown geometry (`fps: null`).
            getVideoHistoryItem(jobId, { silent: true }).then(settle).catch(settleFailure);
            return;
          }
          settleFailure();
        });
    };

    load(0);
    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [jobId, active, settled, attempt, geometry]);

  // Redo a settled lookup: a transient 5xx would otherwise strand a timeline final (`src` null, fallback to a `<jobId>.mp4` that cannot exist, ScenePreview's Retry re-requesting that same URL). Wire it to
  // `<ScenePreview onRetry={retry}>` so one button recovers both layers.
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  return {
    src: settled ? resolved.src : null,
    modelId: settled ? resolved.modelId ?? null : null,
    ltxVideoDecoder: settled ? resolved.ltxVideoDecoder ?? null : null,
    fps: settled && Number.isFinite(resolved.fps) && resolved.fps > 0 ? resolved.fps : null,
    songStartSec: settled && Number.isFinite(resolved.songStartSec) && resolved.songStartSec >= 0 ? resolved.songStartSec : null,
    songDurationSec: settled && Number.isFinite(resolved.songDurationSec) && resolved.songDurationSec > 0 ? resolved.songDurationSec : null,
    resolving, retry,
  };
}
