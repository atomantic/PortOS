import { useEffect, useMemo, useRef, useState } from 'react';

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

/**
 * Sanitize cue text for WebVTT: normalize line endings, prevent embedded
 * timestamp separators (`-->`), and remove blank lines (which terminate a
 * WebVTT cue block).
 */
function sanitizeCueText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/-->/g, '->')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * Build a valid `WEBVTT` string from validated timed `cues` (`start >= 0`,
 * `end > start`, non-empty `text`). Untimed scripts/prompts must be shown as a
 * separate text alternative rather than fabricated into a caption track.
 * Returns `null` when no valid timed cues are provided.
 */
export function buildWebVtt({ cues } = {}) {
  if (!Array.isArray(cues) || cues.length === 0) return null;
  const blocks = [];
  for (const cue of cues) {
    if (!Number.isFinite(cue?.start) || cue.start < 0) continue;
    if (!Number.isFinite(cue?.end) || cue.end <= cue.start) continue;
    const clean = sanitizeCueText(cue?.text);
    if (!clean) continue;
    blocks.push(`${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}\n${clean}`);
  }
  if (blocks.length === 0) return null;
  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

/**
 * Resolve a `<track kind="captions" src={...} />` URL from an explicit `.vtt`
 * file URL or an array of validated timed cues.
 *
 * Revokes generated `blob:` URLs only after replacing them or on unmount so
 * Safari does not drop active cues mid-playback.
 */
export function useWebVttTrack({ src, cues } = {}) {
  const externalSrc = typeof src === 'string' && src.trim() ? src.trim() : null;
  const vttText = useMemo(
    () => (externalSrc ? null : buildWebVtt({ cues })),
    [externalSrc, cues],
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
