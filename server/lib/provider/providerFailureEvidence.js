/**
 * `providerFailureEvidence(err)` — what the media queue needs to decide whether
 * it may resend a failed provider request.
 *
 * `notRendered: true` when the adapter knows the provider took (and billed)
 * nothing, and the provider's own HTTP status as `upstreamStatus`. Absent facts stay absent.
 *
 * `markUnbilledSubmitRejection(err, status)` stamps a submit rejection: a 429
 * on submit is a refusal before any render, so it is known unbilled. Any other
 * status keeps only its `upstreamStatus` (a 5xx may still have created work).
 *
 * `submitWasRefused(payload)` reads a failed payload back: true only when the
 * provider certainly turned the request away, so sending it again cannot pay twice.
 */

export function providerFailureEvidence(err) {
  const status = Number(err?.upstreamStatus);
  return {
    ...(err?.notRendered === true ? { notRendered: true } : {}),
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { upstreamStatus: status } : {}),
  };
}

export function markUnbilledSubmitRejection(err, status) {
  err.upstreamStatus = status;
  if (status === 429) err.notRendered = true;
  return err;
}

// 408 and 5xx leave open whether the provider started the work; so does a 2xx whose body was unreadable.
export function submitWasRefused(payload) {
  if (payload?.remoteSubmittedAt) return false;
  if (payload?.notRendered === true) return true;
  const status = payload?.upstreamStatus;
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408;
}
