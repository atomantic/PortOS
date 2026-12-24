import { useEffect, useMemo, useRef, useState } from 'react';

const FALLBACK_ORIGIN = 'https://portos.invalid';
const VTT_RESOURCE_RE = /[^/]+\.vtt$/i;
const WHITESPACE_RE = /\s/;

function hasControlOrBackslash(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

function formatVttTimestampMs(totalMs) {
  const safeMs = Number.isSafeInteger(totalMs) && totalMs > 0 ? totalMs : 0;
  const ms = safeMs % 1000;
  const totalSec = Math.floor(safeMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${String(hrs).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/** Format seconds into WebVTT timestamp `HH:MM:SS.mmm`. */
export function formatVttTimestamp(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  return formatVttTimestampMs(Math.round(safe * 1000));
}

function hasPathTraversalOrBadEncoding(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (hasControlOrBackslash(decoded)) return true;
  return rawPath.split('/').some((part) => part === '..' || part === '.')
    || decoded.split('/').some((part) => part === '..' || part === '.');
}

function getCurrentHttpOrigin() {
  if (typeof window === 'undefined' || !window.location?.origin) return null;
  try {
    const parsed = new URL(window.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Restrict external `captionSrc` values at their admission boundary to
 * supported, same-origin WebVTT media URLs:
 * - Root-relative paths (`/captions/clip.vtt`, `/data/videos/clip.vtt`) or
 *   same-origin `http(s):` URLs ending in `.vtt`
 * - Same-origin `/api/...` media endpoints whose `path` or `file` query
 *   parameter points to a `.vtt` file without path traversal
 *
 * Rejects cross-origin URLs, protocol-relative URLs (`//...`), non-HTTP(S)
 * schemes (`javascript:`, `data:`, `blob:`, `file:`), path traversal, non-VTT
 * media URLs, and arbitrary strings.
 */
export function normalizeCaptionSrc(src) {
  if (typeof src !== 'string') return null;
  const trimmed = src.trim();
  if (!trimmed || WHITESPACE_RE.test(trimmed) || hasControlOrBackslash(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;

  const currentOrigin = getCurrentHttpOrigin();
  const isRootRelative = trimmed.startsWith('/');
  if (!isRootRelative && !/^https?:\/\//i.test(trimmed)) return null;
  if (!isRootRelative && !currentOrigin) return null;

  const baseOrigin = currentOrigin || FALLBACK_ORIGIN;
  let parsed;
  try {
    parsed = new URL(trimmed, baseOrigin);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin !== baseOrigin) return null;

  const rawPath = isRootRelative
    ? trimmed.split(/[?#]/, 1)[0]
    : trimmed.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0];
  if (hasPathTraversalOrBadEncoding(rawPath) || hasPathTraversalOrBadEncoding(parsed.pathname)) {
    return null;
  }

  const hasVttPath = VTT_RESOURCE_RE.test(parsed.pathname);
  let hasVttQueryMedia = false;
  if (!hasVttPath && parsed.pathname.startsWith('/api/')) {
    const queryMedia = parsed.searchParams.get('path') || parsed.searchParams.get('file');
    if (queryMedia && !hasPathTraversalOrBadEncoding(queryMedia) && VTT_RESOURCE_RE.test(queryMedia)) {
      hasVttQueryMedia = true;
    }
  }

  if (!hasVttPath && !hasVttQueryMedia) return null;
  return `${parsed.pathname}${parsed.search}`;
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
 * `end > start`, strictly increasing rounded milliseconds `endMs > startMs`,
 * non-empty `text`). Untimed scripts/prompts must be shown as a separate text
 * alternative rather than fabricated into a caption track.
 * Returns `null` when no valid timed cues are provided.
 */
export function buildWebVtt({ cues } = {}) {
  if (!Array.isArray(cues) || cues.length === 0) return null;
  const blocks = [];
  for (const cue of cues) {
    if (!Number.isFinite(cue?.start) || cue.start < 0) continue;
    if (!Number.isFinite(cue?.end) || cue.end <= cue.start) continue;
    const startMs = Math.round(cue.start * 1000);
    const endMs = Math.round(cue.end * 1000);
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs) {
      continue;
    }
    const clean = sanitizeCueText(cue?.text);
    if (!clean) continue;
    blocks.push(`${formatVttTimestampMs(startMs)} --> ${formatVttTimestampMs(endMs)}\n${clean}`);
  }
  if (blocks.length === 0) return null;
  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

/**
 * Resolve a `<track kind="captions" src={...} />` URL from a validated
 * same-origin `.vtt` file URL or an array of validated timed cues.
 *
 * Revokes generated `blob:` URLs only after replacing them or on unmount so
 * Safari does not drop active cues mid-playback.
 */
export function useWebVttTrack({ src, cues } = {}) {
  const externalSrc = normalizeCaptionSrc(src);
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
