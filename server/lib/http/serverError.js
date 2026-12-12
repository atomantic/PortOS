/** Typed HTTP errors and the default machine-readable code for each status. */

/**
 * The machine-readable error vocabulary PortOS speaks, keyed by HTTP status.
 *
 * Exported because it is a published contract, not just an internal lookup:
 * the semantic tool resource (`apiToolResource.js`) advertises these codes to
 * agent callers. Both read this object so the documented vocabulary and the
 * codes routes actually emit cannot drift.
 */
export const ERROR_CODES_BY_STATUS = Object.freeze({
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  416: 'RANGE_NOT_SATISFIABLE',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
});

/**
 * Get appropriate error code from HTTP status
 */
export function getErrorCode(status) {
  return ERROR_CODES_BY_STATUS[status] || 'INTERNAL_ERROR';
}

/**
 * Enhanced error object with metadata
 */
export class ServerError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'ServerError';
    this.status = options.status || 500;
    // Derive the machine-readable code from the HTTP status when the caller
    // didn't pass one explicitly — so `new ServerError(msg, { status: 404 })`
    // emits `NOT_FOUND`, not `INTERNAL_ERROR`. An explicit `code` always wins.
    this.code = options.code || getErrorCode(this.status);
    this.timestamp = Date.now();
    this.context = options.context || {};
    // Most errors use one message everywhere. A federation boundary may need a
    // locally-actionable message (for logs/socket toasts) while returning a
    // less identifying message to the HTTP caller; keep that distinction on
    // the shared envelope instead of hand-rolling a route response.
    this.responseMessage = typeof options.responseMessage === 'string' && options.responseMessage
      ? options.responseMessage
      : null;
    this.severity = options.severity || 'error'; // error, critical, warning
    this.canAutoFix = options.canAutoFix || false;
  }
}
