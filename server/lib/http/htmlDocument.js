/**
 * HTML escaping and the minimal error/redirect page the HTTP framework sends (finalhandler, static redirects).
 *
 * Ported from escape-html 1.0.3 and the `createHtmlDocument` shared by
 * finalhandler 2.1.1, send 1.2.1 and serve-static 2.2.1 (MIT, see
 * LICENSE.upstream).
 */

const HTML_ESCAPES = { '"': '&quot;', '&': '&amp;', "'": '&#39;', '<': '&lt;', '>': '&gt;' };

/** Escape `"`, `&`, `'`, `<` and `>` for HTML text and attribute values. */
export const escapeHtml = (value) => `${value}`.replace(/["&'<>]/g, (ch) => HTML_ESCAPES[ch]);

/** The `<!DOCTYPE html>` page with a `<pre>` body; `body` must already be escaped. */
export const createHtmlDocument = (title, body) => '<!DOCTYPE html>\n'
  + '<html lang="en">\n'
  + '<head>\n'
  + '<meta charset="utf-8">\n'
  + `<title>${title}</title>\n`
  + '</head>\n'
  + '<body>\n'
  + `<pre>${body}</pre>\n`
  + '</body>\n'
  + '</html>\n';
