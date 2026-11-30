/**
 * Build a Content-Disposition header (`attachment; filename=...`) with an RFC 8187 `filename*` for non-ASCII names.
 *
 * Ported from content-disposition 2.0.1 `create()` (MIT, see
 * LICENSE.upstream). A printable-ASCII name is sent as a token or quoted
 * string; any other name gets a `filename` fallback with each non-ASCII code
 * unit replaced by `?`, plus `filename*=UTF-8''<percent-encoded>`. A name that
 * looks percent-encoded (`%41`) also gets the extended form, so a client never
 * decodes it by mistake.
 */

const ENCODE_URL_ATTR_CHAR_REGEXP = /[\x00-\x20"'()*,/:;<=>?@[\\\]{}\x7f]/g;
const NON_ASCII_REGEXP = /[^\x20-\x7e]/g;
const QUOTE_REGEXP = /[\\"]/g;
const INVALID_FILENAME_REGEXP = /%[0-9A-Fa-f]{2}/;
const TEXT_REGEXP = /^[\x20-\x7e\x80-\xff]*$/;
const ASCII_TEXT_REGEXP = /^[\x20-\x7e]*$/;
const TOKEN_REGEXP = /^[!#$%&'*+.0-9A-Z^_`a-z|~-]+$/;

const pencode = (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
const encodeExtended = (str) => `UTF-8''${encodeURIComponent(str).replace(ENCODE_URL_ATTR_CHAR_REGEXP, pencode)}`;
const qstring = (str) => `"${str.replace(QUOTE_REGEXP, '\\$&')}"`;

function createParameters(filename, fallback = true) {
  if (filename === undefined) return undefined;
  if (typeof fallback === 'string') {
    if (!ASCII_TEXT_REGEXP.test(fallback)) throw new TypeError(`Fallback must be valid US-ASCII: ${fallback}`);
    if (fallback === filename) return { filename };
    return { filename: fallback, 'filename*': encodeExtended(filename) };
  }
  if (ASCII_TEXT_REGEXP.test(filename) && !INVALID_FILENAME_REGEXP.test(filename)) return { filename };
  if (fallback === false) return { 'filename*': encodeExtended(filename) };
  return { filename: filename.replace(NON_ASCII_REGEXP, '?'), 'filename*': encodeExtended(filename) };
}

/** `attachment` (or `options.type`) with the filename parameters; throws on an invalid type or a non-text value. */
export function createContentDisposition(filename, options) {
  const type = options?.type || 'attachment';
  if (!type || !TOKEN_REGEXP.test(type)) throw new TypeError(`Invalid type: ${type}`);
  let result = type;
  const parameters = createParameters(filename, options?.fallback);
  for (const param of Object.keys(parameters || {})) {
    const value = parameters[param];
    if (!TOKEN_REGEXP.test(param)) throw new TypeError(`Invalid parameter name: ${param}`);
    if (TOKEN_REGEXP.test(value)) result += `; ${param}=${value}`;
    else if (TEXT_REGEXP.test(value)) result += `; ${param}=${qstring(value)}`;
    else throw new TypeError(`Invalid parameter value: ${value}`);
  }
  return result;
}
