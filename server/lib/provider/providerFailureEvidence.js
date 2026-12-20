/**
 * `providerFailureEvidence(err)` — the facts about a provider failure the media
 * queue needs to decide whether it may resend: `notRendered: true` when the
 * adapter knows the provider took nothing (and billed nothing), and the
 * provider's own HTTP status as `upstreamStatus`. Absent facts stay absent.
 *
 * `markUnbilledSubmitRejection(err, status)` stamps a submit rejection: a 429
 * on submit is a refusal before any render, so it is known unbilled. Any other
 * status keeps only its `upstreamStatus` (a 5xx may still have created work).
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
