/**
 * Bounded API request timeout middleware.
 *
 * Returns HTTP 408 JSON when a standard API route hangs without sending
 * headers within `timeoutMs`, while exempting long-lived SSE/NDJSON streams,
 * downloads, and multipart/binary uploads (which are bounded by `watchBodyIdle`).
 */

export const DEFAULT_API_REQUEST_TIMEOUT_MS = 30_000;

const STREAM_ACCEPT_PATTERN = /text\/event-stream|application\/x-ndjson/i;
const UPLOAD_CONTENT_TYPE_PATTERN = /^(?:multipart\/form-data|application\/octet-stream)\b/i;
const EXEMPT_PATH_PATTERNS = [
  /(?:^|\/)(?:stream|events|logs|download|sharing-download|film-bundle|film-bundle-stream|bundle-stream|import-bundle|import-film-bundle|upload|uploads)(?:\/|$)/i,
  /\/export\//i,
  /\.(?:pdf|epub|md|zip|tar|gz)$/i,
  /\/voice\/avatar\/(?:frames|idle)$/i,
  /^\/api\/(?:ask|agent-context|image-clean)(?:\/|$)/i,
  /\/harnesses\/action$/i,
];

/** True when a request belongs to a long-lived stream, download, or upload route. */
export function isTimeoutExemptRequest(req) {
  if (String(req.headers?.upgrade || '').toLowerCase() === 'websocket') return true;

  const contentType = String(req.headers?.['content-type'] || '');
  if (UPLOAD_CONTENT_TYPE_PATTERN.test(contentType)) return true;

  const accept = String(req.headers?.accept || '');
  if (STREAM_ACCEPT_PATTERN.test(accept)) return true;

  const rawPath = String(req.originalUrl || req.url || req.path || '').split('?')[0];
  return EXEMPT_PATH_PATTERNS.some((pattern) => pattern.test(rawPath));
}

export function createRequestTimeoutMiddleware({ timeoutMs = DEFAULT_API_REQUEST_TIMEOUT_MS } = {}) {
  return (req, res, next) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || isTimeoutExemptRequest(req)) {
      return next();
    }

    let timer = setTimeout(() => {
      timer = null;
      if (res.headersSent || res.writableEnded) return;
      req.timedOut = true;
      res.status(408).json({
        error: 'Request timed out',
        code: 'REQUEST_TIMEOUT',
      });
    }, timeoutMs);
    timer.unref?.();

    const clear = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      res.off('finish', clear);
      res.off('close', clear);
    };

    res.once('finish', clear);
    res.once('close', clear);
    next();
  };
}
