/**
 * HTTP error objects in the http-errors shape: a named constructor per status, `status`/`statusCode`/`expose`, and extra fields.
 *
 * Ported from http-errors 2.0.1 (MIT, see LICENSE.upstream). PortOS's error
 * middleware reads `status`, `code`, `constructor.name` and `message`, and the
 * body parsers attach `type`, `limit` and friends, so the shape is kept field
 * for field. Each status gets one shared prototype (`NotFoundError`,
 * `PayloadTooLargeError`, ...) carrying `status`, `statusCode` and `expose`,
 * exactly where http-errors puts them; `message` is an own enumerable field and
 * `name` an own hidden one.
 */

import { STATUS_CODES } from 'node:http';

/** The reason phrase for a status code (`statuses` and Node agree on every registered code). */
export const statusMessage = (code) => STATUS_CODES[code];

const toIdentifier = (str) => str
  .split(' ')
  .map((token) => token.slice(0, 1).toUpperCase() + token.slice(1))
  .join('')
  .replace(/[^ _0-9a-z]/gi, '');

const toClassName = (name) => (name.slice(-5) === 'Error' ? name : `${name}Error`);

const prototypes = new Map();

// A named function only to carry the class name http-errors gives each status
// (`err.constructor.name` reaches PortOS's error context); it is never called.
function namedPrototype(status) {
  if (prototypes.has(status)) return prototypes.get(status);
  const message = STATUS_CODES[status];
  const codeClass = Math.floor(status / 100);
  let proto = null;
  if (message && (codeClass === 4 || codeClass === 5)) {
    const className = toClassName(toIdentifier(message));
    const ctor = { [className]: function () {} }[className];
    proto = Object.create(Error.prototype);
    Object.defineProperty(proto, 'constructor', { value: ctor, writable: true, configurable: true });
    proto.status = status;
    proto.statusCode = status;
    proto.expose = codeClass === 4;
    ctor.prototype = proto;
  }
  prototypes.set(status, { proto, className: proto?.constructor.name });
  return prototypes.get(status);
}

function namedError(status, msg) {
  const { proto, className } = namedPrototype(status);
  const text = msg != null ? msg : STATUS_CODES[status];
  const err = new Error(text);
  Error.captureStackTrace(err, createHttpError);
  Object.setPrototypeOf(err, proto);
  Object.defineProperty(err, 'message', { enumerable: true, configurable: true, value: text, writable: true });
  Object.defineProperty(err, 'name', { enumerable: false, configurable: true, value: className, writable: true });
  return err;
}

/**
 * `createError([status], [error], [message], [props])` with http-errors' argument rules: an existing Error keeps its
 * identity and gains `status`/`statusCode`/`expose`; otherwise a named error for the status (or its 4xx/5xx class) is made.
 */
export function createHttpError(...args) {
  let err;
  let msg;
  let status = 500;
  let props = {};
  args.forEach((arg, i) => {
    const type = typeof arg;
    if (type === 'object' && arg instanceof Error) {
      err = arg;
      status = err.status || err.statusCode || status;
    } else if (type === 'number' && i === 0) {
      status = arg;
    } else if (type === 'string') {
      msg = arg;
    } else if (type === 'object') {
      props = arg;
    } else {
      throw new TypeError(`argument #${i + 1} unsupported type ${type}`);
    }
  });

  if (typeof status !== 'number' || (!STATUS_CODES[status] && (status < 400 || status >= 600))) {
    status = 500;
  }

  const exact = namedPrototype(status).proto;
  const classStatus = Number(`${String(status).charAt(0)}00`);
  const fallbackStatus = exact ? status : (namedPrototype(classStatus).proto ? classStatus : null);
  if (!err) {
    err = fallbackStatus === null ? new Error(msg || STATUS_CODES[status]) : namedError(fallbackStatus, msg);
    if (fallbackStatus === null) Error.captureStackTrace(err, createHttpError);
  }
  const proto = fallbackStatus === null ? null : namedPrototype(fallbackStatus).proto;
  if (!proto || !Object.prototype.isPrototypeOf.call(proto, err) || err.status !== status) {
    err.expose = status < 500;
    err.status = status;
    err.statusCode = status;
  }
  for (const key in props) {
    if (key !== 'status' && key !== 'statusCode') err[key] = props[key];
  }
  return err;
}
