/**
 * Groups shared provider quota observations without summing allowances and reconciles per-family
 * refreshes with federated snapshots.
 */

import { limitWindowExpired, normalizeResetAt } from '../../../server/lib/quota/quotaReset.js';

// Quota snapshots do not identify accounts. Grouping by family therefore uses
// the shared-account assumption stated on the page, never a sum of readings.
const hasReading = (card) => card.supported !== false && !card.error
  && Boolean(card.limits?.length || card.metrics?.length || card.activity?.length);

const readingRank = (card) => hasReading(card) ? 3 : card.pending ? 2 : card.error ? 1 : 0;
const readTime = (card) => {
  const value = Date.parse(card.fetchedAt);
  return Number.isFinite(value) ? value : -Infinity;
};

// A local card can outlive one of its windows while a refresh is running.
// Prune each window before retaining the observation in the browser.
function unexpiredReading(card, now) {
  if (!card || !hasReading(card)) return null;
  const retained = { ...card, limits: (card.limits || []).filter((limit) => !limitWindowExpired(limit, { now })) };
  return hasReading(retained) ? retained : null;
}

/** Find the next known reset without treating an unknown reset as expired. */
export function nextQuotaReset(cards, now = Date.now()) {
  let next = null;
  for (const card of cards || []) for (const limit of card.limits || []) {
    const { epochMs } = normalizeResetAt(limit, { now });
    if (epochMs !== null && (next === null || epochMs < next)) next = epochMs;
  }
  return next;
}

/** Drop only windows that have reset and explain a card that lost its meters. */
export function expireQuotaWindows(cards, now = Date.now()) {
  let changed = false;
  const expired = cards.map((card) => {
    const limits = (card.limits || []).filter((limit) => !limitWindowExpired(limit, { now }));
    if (limits.length === (card.limits?.length || 0)) return card;
    changed = true;
    return { ...card, limits, ...(!limits.length && !card.error
      ? { error: 'Every window in this reading has since reset — refresh for a current one.', quotaStatus: 'expired' } : {}) };
  });
  return changed ? expired : cards;
}

/** Keep a usable local observation when a later response has no newer reading. */
export function reconcileLocalQuota(previous, incoming, { preferNewer = false, now = Date.now() } = {}) {
  if (!incoming || incoming.supported === false) return incoming;
  const retained = unexpiredReading(previous, now);
  if (!retained) return incoming;
  const incomingTime = readTime(incoming);
  const retainedTime = readTime(retained);
  const incomingIsOlder = Number.isFinite(incomingTime) && Number.isFinite(retainedTime) && incomingTime < retainedTime;
  // A fresh server-side expiry must not revive a meter whose reset was unknown
  // to this client. Older expiry telemetry cannot retire a newer observation.
  if (incoming.quotaStatus === 'expired') {
    if (incomingIsOlder && retained.limits?.length) return retained;
    const confirmedLive = retained.limits?.filter((limit) => normalizeResetAt(limit, { now }).epochMs !== null) || [];
    return confirmedLive.length ? { ...retained, limits: confirmedLive } : incoming;
  }
  if (incoming.error || (incoming.refreshUnavailable && !hasReading(incoming))) return retained;
  if ((preferNewer || incoming.refreshUnavailable) && hasReading(incoming) && incomingIsOlder) return retained;
  return incoming;
}

function chooseReading(cards) {
  return cards.reduce((best, card) => {
    const rank = readingRank(card) - readingRank(best);
    return rank > 0 || (rank === 0 && readTime(card) > readTime(best)) ? card : best;
  });
}

// Different snapshots can expose different windows. Keep the newest valid
// observation of each window and its age; source identity is not displayed.
function combineLimits(cards) {
  const windows = new Map();
  for (const card of cards.filter(hasReading)) {
    for (const limit of card.limits || []) {
      const current = windows.get(limit.key);
      if (current && readTime(card) <= readTime(current.card)) continue;
      windows.set(limit.key, { card, limit: {
        ...limit,
        readAt: limit.readAt || card.fetchedAt || null,
        readBy: limit.readBy ?? (card.origin?.self === false ? card.origin.instanceId : null),
        readByName: limit.readByName ?? (card.origin?.self === false ? card.origin.name : null),
      } });
    }
  }
  return [...windows.values()];
}

export function groupQuotaCards(quotas) {
  const families = new Map();
  for (const card of quotas) {
    const key = card.family;
    if (!families.has(key)) families.set(key, []);
    families.get(key).push(card);
  }

  return [...families.entries()].map(([groupKey, cards]) => {
    const selected = chooseReading(cards);
    const hasLocal = cards.some((card) => card.origin?.self !== false);
    const localPending = cards.some((card) => card.origin?.self !== false && card.pending);
    const windows = selected.family === 'imagegen' ? [] : combineLimits(cards);
    const oldestWindow = windows.reduce((oldest, entry) => Math.min(oldest, readTime(entry.card)), Infinity);
    const issues = cards.filter((card) => {
      if (!card.error || card.quotaStatus === 'expired') return false;
      const matching = card.quotaScope && windows.find(({ limit }) => limit.key === card.quotaScope);
      if (card.quotaStatus === 'limit_reached' && !matching) return true;
      const reference = matching ? readTime(matching.card) : oldestWindow;
      return !windows.length || readTime(card) > reference || readTime(card) === -Infinity;
    });
    const issue = issues.length ? chooseReading(issues) : null;
    const expired = !windows.length && cards.some((card) => card.quotaStatus === 'expired');
    const unavailable = issue?.error || (expired ? 'The last available quota reading has expired. Refresh for a current reading.' : undefined);
    const refusals = new Map();
    if (selected.family === 'imagegen') {
      for (const card of cards) for (const limit of card.limits || []) {
        const previous = refusals.get(limit.key);
        if (!previous || readTime(card) > readTime(previous)) refusals.set(limit.key, { label: limit.label, fetchedAt: card.fetchedAt });
      }
    }
    const plans = cards.filter((card) => typeof card.plan === 'string' && card.plan.trim() && card.plan !== 'unknown');
    const plan = plans.reduce((best, card) => !best || readTime(card) > readTime(best) ? card : best, null)?.plan;
    return {
      ...selected,
      groupKey,
      ...(plan ? { plan } : {}),
      ...(windows.length ? { limits: windows.map(({ limit }) => limit) } : {}),
      ...(selected.family !== 'imagegen' ? { error: !windows.length && !localPending ? unavailable : undefined } : {}),
      canRefresh: hasLocal,
      pending: selected.pending || localPending,
      providerIssue: issue,
      routingOverridden: cards.some((card) => card.origin?.self !== false && card.routingOverridden),
      // Image backends expose observations, not queryable quota. Never sum
      // render counts or let a later empty ledger erase an observed refusal.
      ...(selected.family === 'imagegen' ? {
        imageRefusals: [...refusals.entries()],
        imageObservations: cards.filter((card) => card.metrics?.length),
      } : {}),
    };
  });
}

// A family refresh also returns peer snapshots. Accept newer peer slots without
// letting a delayed response roll back a full sync that already arrived.
export function mergeRefreshedFamily(previous, refreshed, family, { fullReadApplied = false, localFullReadApplied = fullReadApplied, federationUnavailable = false, localUnavailable = false, now = Date.now() } = {}) {
  const local = refreshed.find((card) => card.family === family && card.origin?.self !== false);
  let localSeen = false;
  const peers = new Map(refreshed.filter((card) => card.family === family && card.origin?.self === false)
    .map((card) => [card.origin.instanceId, card]));
  const result = previous.flatMap((card) => {
    if (card.family !== family) return [card];
    if (card.origin?.self !== false) {
      localSeen = true;
      return localUnavailable ? [card] : local ? [reconcileLocalQuota(card, local, { preferNewer: localFullReadApplied, now })] : [];
    }
    const incoming = peers.get(card.origin.instanceId);
    if (!incoming) return fullReadApplied || federationUnavailable ? [card] : [];
    peers.delete(card.origin.instanceId);
    const incomingCapture = Date.parse(incoming.origin.capturedAt);
    const currentCapture = Date.parse(card.origin.capturedAt);
    const hasCaptures = Number.isFinite(incomingCapture) && Number.isFinite(currentCapture);
    const incomingVersion = hasCaptures ? incomingCapture : readTime(incoming);
    const currentVersion = hasCaptures ? currentCapture : readTime(card);
    const newer = incomingVersion > currentVersion || (!fullReadApplied && incomingVersion === currentVersion);
    if (!newer && fullReadApplied && incomingVersion === currentVersion) {
      // A slot's reset windows can expire without changing its capture stamp.
      // Intersecting prevents either response from reviving an expired window.
      const incomingWindows = new Map((incoming.limits || []).map((limit) => [limit.key, limit]));
      let changed = false;
      const limits = (card.limits || []).flatMap((limit) => {
        const next = incomingWindows.get(limit.key);
        if (!next) { changed = true; return []; }
        if (next.stale && !limit.stale) { changed = true; return [{ ...limit, stale: true }]; }
        return [limit];
      });
      if (changed) {
        return [{ ...card, limits, ...(!limits.length && incoming.error ? { error: incoming.error, quotaStatus: incoming.quotaStatus } : {}) }];
      }
    }
    return [newer ? incoming : card];
  });
  return [...result, ...(!localSeen && local ? [local] : []), ...(!fullReadApplied ? peers.values() : [])];
}
