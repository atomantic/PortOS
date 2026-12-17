/**
 * Render user-supplied URLs for logs without their query string, fragment or
 * userinfo — signed media links carry tokens there, and PM2 logs are shared.
 */

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** `scheme://host/path` of `raw`, or a placeholder when it doesn't parse. */
export function logSafeUrl(raw) {
  if (!URL.canParse(raw)) return '[unparseable URL]';
  const url = new URL(raw);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Apply `logSafeUrl` to every URL embedded in free text (e.g. a tool's error output). */
export function scrubUrlsForLog(text) {
  return String(text ?? '').replace(URL_IN_TEXT, (match) => logSafeUrl(match));
}
