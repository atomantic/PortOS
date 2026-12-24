import { useEffect, useMemo, useRef, useState } from 'react';

// Fallback span used before `loadedmetadata` reports a finite duration so
// single-block captions remain visible across playback.
const DEFAULT_CUE_DURATION_SEC = 3600;

/** Format seconds into WebVTT timestamp `HH:MM:SS.mmm`. */
export function formatVttTimestamp(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${String(hrs).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function sanitizeCueText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/-->/g, '->')
    .trim();
}

/**
 * Build a valid `WEBVTT` string from timed `cues` or plain script/dialogue `text`.
 * Returns `null` when no non-empty caption content is available.
 */
export function buildWebVtt({ cues, text, duration } = {}) {
  if (Array.isArray(cues) && cues.length > 0) {
    const blocks = [];
    for (const cue of cues) {
      const clean = sanitizeCueText(cue?.text);
      if (!clean) continue;
      const start = Number.isFinite(cue?.start) && cue.start > 0 ? cue.start : 0;
      const rawEnd = Number.isFinite(cue?.end) ? cue.end : start + 5;
      const end = Math.max(start + 0.001, rawEnd);
      blocks.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}\n${clean}`);
    }
    if (blocks.length === 0) return null;
    return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
  }

  const cleanText = sanitizeCueText(text);
  if (!cleanText) return null;
  const endSec = Number.isFinite(duration) && duration > 0 ? duration : DEFAULT_CUE_DURATION_SEC;
  return `WEBVTT\n\n00:00:00.000 --> ${formatVttTimestamp(endSec)}\n${cleanText}\n`;
}

/**
 * Resolve a `<track kind="captions" src={...} />` URL from an explicit `.vtt`
 * URL, a cue array, or plain caption text + media duration.
 *
 * Revokes generated `blob:` URLs only after replacing them or on unmount so
 * Safari does not drop active cues mid-playback.
 */
export function useWebVttTrack({ src, cues, text, duration } = {}) {
  const externalSrc = typeof src === 'string' && src.trim() ? src.trim() : null;
  const vttText = useMemo(
    () => (externalSrc ? null : buildWebVtt({ cues, text, duration })),
    [externalSrc, cues, text, duration],
  );
  const [blobUrl, setBlobUrl] = useState(null);
  const activeBlobRef = useRef(null);

  useEffect(() => {
    const previous = activeBlobRef.current;
    if (externalSrc || !vttText || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      activeBlobRef.current = null;
      setBlobUrl(null);
      if (previous && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(previous);
      }
      return undefined;
    }

    const next = URL.createObjectURL(new Blob([vttText], { type: 'text/vtt;charset=utf-8' }));
    activeBlobRef.current = next;
    setBlobUrl(next);
    if (previous && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(previous);
    }
    return undefined;
  }, [externalSrc, vttText]);

  useEffect(() => () => {
    if (activeBlobRef.current && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(activeBlobRef.current);
      activeBlobRef.current = null;
    }
  }, []);

  const trackSrc = externalSrc || blobUrl;
  return { trackSrc, hasCaptions: Boolean(trackSrc), vttText };
}
