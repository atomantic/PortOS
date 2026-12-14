// Reconcile quota requests in start order while retaining independently completed local, peer and image observations.
import { mergeRefreshedFamily, reconcileLocalQuota } from './quotaCards.js';

const resolvesQuotaRefresh = (card) => card?.supported === false || Boolean(!card?.pending && (card?.limits?.length || card?.metrics?.length || card?.activity?.length));
const refreshDiagnostic = (card, requestOrder, now) => ({ ...card, requestOrder,
  ...(card.refreshUnavailable ? { error: 'Live quota refresh was unavailable; displayed readings may be out of date.', quotaStatus: undefined, quotaScope: undefined } : {}),
  refreshAttemptAt: new Date(now).toISOString() });

function retainedEligiblePeers(cards, result) {
  if (!Array.isArray(result.excludedInstanceIds)) return [];
  const excluded = new Set(result.excludedInstanceIds);
  return cards.filter((card) => card.origin?.self === false && !excluded.has(card.origin.instanceId));
}

const local = (card) => card.origin?.self !== false;
const peer = (card) => !local(card);
const failed = (card) => card?.error || card?.refreshUnavailable;
const definitive = (family, result) => family !== 'imagegen' || result.imageQuotaComplete === true;

export function initialQuotaState() {
  return {
    quotas: null, loading: true, localLoaded: false, cacheOnly: false, error: false,
    refreshAllError: false, coverage: null, imageQuotaComplete: null, imageReadError: null,
    refreshErrors: {}, passiveErrors: {}, refreshingFamilies: new Set(),
    peerBillingError: false, peerBillingLoading: false,
    clock: 0, billingEpoch: 0, coverageOrder: 0, imageOrder: 0, fullOrder: 0, explicitOrder: 0,
    localApplied: 0, fleetApplied: 0, families: new Map(),
  };
}

export function invalidatePeers(state) {
  return {
    ...state, billingEpoch: state.billingEpoch + 1, peerBillingLoading: true, peerBillingError: false,
    quotas: state.quotas?.filter(local) ?? null,
  };
}

// Starts and completions share one logical clock. A completion stamp later
// than a request's start means that resource changed during the read.
export function startQuotaRead(previous, { scope, family, refresh }) {
  const order = previous.clock + 1;
  const state = { ...previous, clock: order, coverageOrder: order };
  if (scope === 'peers') {
    Object.assign(state, invalidatePeers(state));
  } else if (family) {
    state.families = new Map(state.families).set(family, { ...state.families.get(family), order });
    state.refreshingFamilies = new Set(state.refreshingFamilies).add(family);
  } else {
    state.fullOrder = order;
    state.loading = true;
    state.error = false;
    if (refresh) {
      state.explicitOrder = order;
      state.refreshAllError = false;
    }
  }
  return { state, request: { order, family, refresh, scope, billingEpoch: state.billingEpoch } };
}

function applyImage(state, { family, order }, result) {
  if ((family && family !== 'imagegen') || order <= state.imageOrder || result?.imageQuotaComplete == null) return;
  state.imageOrder = order;
  state.imageQuotaComplete = result.imageQuotaComplete;
  const image = result.providers?.find((card) => card.family === 'imagegen' && local(card));
  if (result.imageQuotaComplete) state.imageReadError = null;
  else if (image?.error) state.imageReadError = image;
}

function applyPeers(state, { order }, result) {
  state.peerBillingLoading = false;
  if (state.fleetApplied > order) return;
  if (!result?.providers || result.federationUnavailable) {
    state.peerBillingError = true;
    return;
  }
  const changed = (card) => state.families.get(card.family)?.peerApplied > order;
  const previous = state.quotas ?? [];
  state.quotas = [
    ...previous.filter(local),
    ...result.providers.filter((card) => !changed(card)),
    ...previous.filter((card) => peer(card) && changed(card)),
  ];
  if (order === state.coverageOrder) state.coverage = result;
}

// Cached successes cannot resolve a failed forced scrape. A definitive
// removal retires both diagnostics, even if a peer still has a reading.
function fullDiagnostics(state, { order, refresh }, result, locals, now) {
  const explicit = { ...state.refreshErrors };
  const passive = { ...state.passiveErrors };
  const families = new Set([...Object.keys(explicit), ...Object.keys(passive), ...locals.keys()]);
  for (const family of families) {
    const info = state.families.get(family);
    if (info?.order > order) continue;
    const card = locals.get(family);
    if (!card) {
      if (!definitive(family, result)) continue;
      delete explicit[family];
      if (!(passive[family]?.requestOrder > order)) delete passive[family];
      continue;
    }
    if (!refresh && card.supported === false && definitive(family, result)) delete explicit[family];
    if (refresh && card.error && !card.refreshUnavailable && Date.parse(card.fetchedAt) < info?.observedAt) continue;
    if (failed(card)) {
      const target = refresh ? explicit : passive;
      target[family] = refreshDiagnostic(card, order, now);
    } else if (resolvesQuotaRefresh(card)) {
      if (refresh) delete explicit[family];
      if (!(passive[family]?.requestOrder > order)) delete passive[family];
    }
  }
  state.refreshErrors = explicit;
  state.passiveErrors = passive;
}

function fullCards(state, order, result, locals, billingChanged, now) {
  if (!state.quotas) return billingChanged ? result.providers.filter(local) : result.providers;
  const peers = billingChanged ? state.quotas.filter(peer)
    : result.federationUnavailable ? retainedEligiblePeers(state.quotas, result) : result.providers.filter(peer);
  const previous = new Map(state.quotas.filter(local).map((card) => [card.family, card]));
  const retained = [];
  for (const [family, card] of previous) {
    const info = state.families.get(family);
    const active = state.refreshingFamilies.has(family);
    if (!active && !(info?.completed > order) && !(family === 'imagegen' && result.imageQuotaComplete === false)) continue;
    const incoming = locals.get(family);
    if (!(info?.order > order) && definitive(family, result) && (!incoming || incoming.supported === false)) {
      if (incoming) retained.push(incoming);
    } else {
      retained.push(active && incoming && incoming.supported !== false
        ? reconcileLocalQuota(card, incoming, { preferNewer: true, now }) : card);
    }
    locals.delete(family);
  }
  return [...peers, ...Array.from(locals, ([family, card]) => reconcileLocalQuota(previous.get(family), card, { now })), ...retained];
}

function applyFull(state, request, result, now) {
  const { order, refresh, billingEpoch } = request;
  const latest = order === state.fullOrder;
  // Socket reads may overtake Refresh all without owning its failure.
  const explicit = refresh && order === state.explicitOrder;
  if (explicit) state.refreshAllError = !result?.providers;
  if (latest) {
    state.loading = false;
    state.error = !result?.providers;
  }
  if (!result?.providers || (!latest && !explicit)) return;
  const locals = new Map(result.providers.filter(local).map((card) => [card.family, card]));
  fullDiagnostics(state, request, result, locals, now);
  if (!latest) return;
  const billingChanged = billingEpoch !== state.billingEpoch;
  state.localLoaded = true;
  state.cacheOnly = result.cacheOnly === true;
  state.localApplied = state.clock;
  if (!result.federationUnavailable && !billingChanged) {
    state.fleetApplied = state.clock;
    state.peerBillingError = false;
  }
  state.families = new Map(state.families);
  for (const [family, info] of state.families) {
    if (definitive(family, result)) state.families.set(family, { ...info, presenceOrder: order, card: locals.get(family) });
  }
  state.quotas = fullCards(state, order, result, locals, billingChanged, now);
  if (!billingChanged && order === state.coverageOrder) state.coverage = result;
}

function applyFamily(state, { family, order, billingEpoch }, result, now) {
  const info = { ...state.families.get(family), completed: state.clock };
  state.families = new Map(state.families).set(family, info);
  state.refreshingFamilies = new Set(state.refreshingFamilies);
  state.refreshingFamilies.delete(family);
  if (!result?.providers) return;

  const billingChanged = billingEpoch !== state.billingEpoch;
  const card = result.providers.find((item) => item.family === family && local(item));
  const removed = info.presenceOrder > order && (!info.card || info.card.supported === false);
  const localUnavailable = !removed && family === 'imagegen'
    && (result.imageQuotaComplete === false || (!card && result.imageQuotaComplete !== true));
  const resolved = removed || (!card && !localUnavailable) || (!failed(card) && resolvesQuotaRefresh(card));
  const cutoff = removed ? info.presenceOrder : order;
  if (!(state.refreshErrors[family]?.requestOrder > cutoff)) {
    state.refreshErrors = { ...state.refreshErrors };
    if (resolved) delete state.refreshErrors[family];
    else if (failed(card)) state.refreshErrors[family] = refreshDiagnostic(card, order, now);
  }
  if (resolved && !(state.passiveErrors[family]?.requestOrder > cutoff)) {
    state.passiveErrors = { ...state.passiveErrors };
    delete state.passiveErrors[family];
  }
  if (!removed && resolved && card && card.supported !== false) info.observedAt = Date.parse(card.fetchedAt);
  if (!billingChanged && !result.federationUnavailable) info.peerApplied = state.clock;
  const providers = removed ? [...result.providers.filter(peer), ...(info.card ? [info.card] : [])] : result.providers;
  const previous = state.quotas ?? [];
  const safe = !billingChanged && result.federationUnavailable
    ? [...previous.filter(local), ...retainedEligiblePeers(previous, result)] : previous;
  state.quotas = mergeRefreshedFamily(safe, billingChanged ? providers.filter(local) : providers, family, {
    fullReadApplied: billingChanged || state.fleetApplied > order, localFullReadApplied: state.localApplied > order,
    federationUnavailable: result.federationUnavailable, localUnavailable, now,
  });
  if (!billingChanged && order === state.coverageOrder) state.coverage = result;
}

// Only mutate the new snapshot. A failed family read or a still-pending
// full read needs one cached reconciliation, issued by the caller.
export function finishQuotaRead(previous, request, result, now) {
  const { scope, family, order, billingEpoch } = request;
  const state = { ...previous, clock: previous.clock + 1 };
  if (scope === 'peers') {
    if (billingEpoch === state.billingEpoch) applyPeers(state, request, result);
  } else if (family) {
    if (state.families.get(family)?.order !== order) return { state: previous };
    applyImage(state, request, result);
    applyFamily(state, request, result, now);
    return { state, reload: !result?.providers || state.loading };
  } else {
    applyImage(state, request, result);
    applyFull(state, request, result, now);
  }
  return { state };
}
