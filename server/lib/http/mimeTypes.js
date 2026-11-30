/**
 * Extension to Content-Type lookup and default charsets for the HTTP framework, from a mime-db snapshot.
 *
 * `mimeTypes.json` was generated once from mime-types 3.0.2 over mime-db
 * 1.54.0 (both MIT, see LICENSE.upstream) while Express still shipped them:
 * `extensions` is `mime.types` (the extension each type wins after mime-types'
 * source scoring) and `charsets` every mime-db type with an explicit charset.
 * `parity.test.js` digests every extension and type through these functions
 * against what mime-types answered. The lookups use own properties only, so an
 * extension such as `constructor` is unknown instead of resolving to
 * `Object.prototype` (which made mime-types throw).
 */

import { extname } from 'node:path';
import table from './mimeTypes.json' with { type: 'json' };

/** Extension (lower case, no dot) to Content-Type. */
export const EXTENSION_TYPES = Object.freeze(Object.assign(Object.create(null), table.extensions));

/** Content-Type to its mime-db charset, for the types that declare one. */
export const TYPE_CHARSETS = Object.freeze(Object.assign(Object.create(null), table.charsets));

const EXTRACT_TYPE_REGEXP = /^\s*([^;\s]*)(?:;|\s|$)/;
const TEXT_TYPE_REGEXP = /^text\//i;

/** The default charset for a Content-Type (`UTF-8` for any `text/*`), or false. */
export function charset(type) {
  if (!type || typeof type !== 'string') return false;
  const match = EXTRACT_TYPE_REGEXP.exec(type);
  const known = match && TYPE_CHARSETS[match[1].toLowerCase()];
  if (known) return known;
  if (match && TEXT_TYPE_REGEXP.test(match[1])) return 'UTF-8';
  return false;
}

/** The Content-Type for a file name, path or bare extension, or false when unknown. */
export function lookup(path) {
  if (!path || typeof path !== 'string') return false;
  const extension = extname(`x.${path}`).toLowerCase().slice(1);
  if (!extension) return false;
  return EXTENSION_TYPES[extension] || false;
}

/** A full Content-Type for a type or extension, with the default charset added when none is present; false when unknown. */
export function contentType(str) {
  if (!str || typeof str !== 'string') return false;
  let mime = str.indexOf('/') === -1 ? lookup(str) : str;
  if (!mime) return false;
  if (mime.indexOf('charset') === -1) {
    const cs = charset(mime);
    if (cs) mime += `; charset=${cs.toLowerCase()}`;
  }
  return mime;
}
