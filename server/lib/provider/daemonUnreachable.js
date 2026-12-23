/** Wraps a request that a local model daemon never answered, so routes reply 504 or 502. */

// The message stays the transport's, which callers match and record. No `status`
// is set: errorHandler derives it and swaps in its readable message. A caller's
// cancel gets neither.
export const unreachableError = (err) => Object.assign(new Error(err.message, { cause: err }), {
  unreachable: true,
  ...(err.name === 'TimeoutError' ? { name: 'TimeoutError' }
    : err.name === 'AbortError' ? {} : { upstreamUnreachable: true }),
});
