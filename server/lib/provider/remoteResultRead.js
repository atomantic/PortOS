/** Which failed reads from a hosted media provider are worth repeating: `isTransientReadStatus`, `isPermanentReadRefusal`. */

/** An HTTP answer that says "not now": timeout, too early, rate limited or a server fault. */
export const isTransientReadStatus = (status) => status === 408 || status === 425 || status === 429
  || (status >= 500 && status <= 599);

/** The provider answered and refused this read for good (`err.upstreamStatus`: a revoked key, an unknown request). */
export const isPermanentReadRefusal = (err) => {
  const status = err?.upstreamStatus;
  return status >= 400 && status < 500 && !isTransientReadStatus(status);
};
