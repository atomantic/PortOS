/**
 * Pure helpers over a quota card's windows: expiry pruning, read-age stamping and telemetry-timestamp parsing shared by every quota adapter.
 */
import { limitWindowExpired } from '../../../lib/quota/quotaReset.js';
import { isLimitStale } from '../../../lib/quota/quotaWindows.js';
import { parseTsMs } from '../../../lib/lwwTimestamp.js';

/** An ISO string for a telemetry timestamp, or null when it isn't a usable date. */
export function telemetryIso(timestamp) {
  const ms = parseTsMs(timestamp);
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Pure: the meters in a card that have NOT rolled over as of `now`.
 *
 * A retained reading ages meter-by-meter, not all at once — a card holding a
 * spent 5h window beside a live weekly one is half stale, and serving it whole
 * shows an exhausted meter whose reset time has already passed. Same rule
 * `codexWindowExpired` applies to a rolled-over log entry, applied at serve
 * time because the card outlives the read that produced it. A window whose
 * reset can't be resolved hasn't been shown to have passed, so it counts live.
 */
export const unexpiredLimits = (card, now) =>
  (card?.limits || []).filter((limit) => !limitWindowExpired(limit, { now }));

/**
 * Every card, with the windows that have already reset dropped.
 *
 * Applied to EVERY family rather than only the retained Codex card, because
 * every adapter can serve a reading older than the window it describes: the
 * claude cache serves stale for 60s, the TUI scrapes for 5 minutes, and the
 * federated store keeps the last card until a newer one is read. A spent
 * meter's percentage is a reading of an allowance that has since come back, so
 * it must not reach the page, the burn gate, or a peer.
 *
 * A card emptied by the pruning says WHY. Otherwise it renders through the
 * empty branch as "No rate-limit data reported", which is a verdict about the
 * provider rather than a statement about a reading that simply aged out.
 */
const EXPIRED_ONLY_MESSAGE = 'Every window in this reading has since reset — refresh for a current one.';

export const pruneExpiredWindows = (card, now) => {
  const limits = unexpiredLimits(card, now);
  if (limits.length === (card?.limits?.length ?? 0)) return card;
  return {
    ...card,
    limits,
    ...(limits.length ? {} : { error: card.error || EXPIRED_ONLY_MESSAGE,
      ...(!card.error ? { quotaStatus: 'expired' } : {}) }),
  };
};

/**
 * Stamp every limit with WHEN it was read and whether that reading has aged
 * past its own window's staleness threshold (`lib/quota/quotaWindows.js`).
 *
 * Applied to EVERY card here — not only the ones a federated merge later
 * touches — so a purely local install (or a multi-instance one whose card
 * never gets a second contributor) still ages a cached TUI/log-tail reading by
 * the same rule a peer's reading is judged by. `mergeQuotaCard`'s
 * `unifyLimits` recomputes both fields for a MERGED limit, since the winning
 * reading can come from a peer whose own `fetchedAt` differs from this card's.
 */
export const stampReadAt = (card, now) => {
  if (!card?.limits?.length) return card;
  const readAt = card.fetchedAt || null;
  const readAtMs = parseTsMs(readAt);
  const ageMs = readAtMs === null ? null : now - readAtMs;
  return {
    ...card,
    limits: card.limits.map((limit) => ({ ...limit, readAt, stale: isLimitStale(limit, ageMs) })),
  };
};
