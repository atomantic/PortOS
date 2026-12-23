// Dependency-free leaf: an Error carrying a machine-readable `code`.
//
// `codedError(message, code, status?)` — dependency-free `Error` carrying a machine-readable `code`. The one
// shared form of the per-service `makeErr`: a service owns an `ERR_*` vocabulary and throws
// `codedError(msg, ERR_X)`. A leaf so a service can raise one without pulling `errorHandler.js` (and
// its Socket.IO/express closure, see `importScoping.test.js`) into its import closure. A caller
// branches on the code, never on `err.message`.
//
// A service that other areas call must give its errors a `status`, which `normalizeError` honours:
// otherwise any route without its own `createServiceErrorMapper` table answers 500. Build that
// thrower once with `codedErrorFor({ [ERR_X]: 404 })`. A service used only by its own router may
// leave the status out and map codes there. Use `ServerError` (errorHandler.js) for a one-off throw
// that already knows its HTTP status.
//
// `nullIfMissing(code)` — `.catch` handler for an optional linked record: the given not-found code
// resolves to null, every other error (a database outage included) still rejects.
export const codedError = (message, code, status) =>
  Object.assign(new Error(message), status ? { code, status } : { code });

export const codedErrorFor = (statusByCode) => (message, code) => codedError(message, code, statusByCode[code]);

export const nullIfMissing = (notFoundCode) => (error) => {
  // The truthiness check keeps an undefined code from matching every uncoded error.
  if (notFoundCode && error?.code === notFoundCode) return null;
  throw error;
};
